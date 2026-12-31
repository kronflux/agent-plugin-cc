import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import { makeTempDir } from "./helpers.mjs";
import { redactSecrets } from "../plugins/agent/scripts/lib/redact.mjs";
import { readClaudeSession } from "../plugins/agent/scripts/lib/transfer/sources/claude-code.mjs";
import { buildManifest } from "../plugins/agent/scripts/lib/transfer/manifest.mjs";
import { renderHandoff } from "../plugins/agent/scripts/lib/transfer/handoff.mjs";
import { writeConversationExport } from "../plugins/agent/scripts/lib/transfer/conversation-export.mjs";

const FIXED_NOW = () => new Date("2026-11-02T08:00:00.000Z");
const SESSION_ID = "5b0c6f0e-0000-4000-8000-000000000005";
// Built at run time so the source holds no token-shaped literal.
const TOKEN = `ghp_${"A1b2C3d4E5".repeat(3)}`;
const TARGET = Object.freeze({
  agent: "codex",
  agentDisplayName: "Codex",
  agentVersion: "0.169.0",
  threadId: "thr_9",
  home: null,
  sessionFile: null,
  method: "native-import",
  resumeCommand: "codex resume thr_9",
  importId: null,
  staged: true,
  stagedCopyRemoved: true,
  pointerInjected: false,
  jobId: null,
  imported: [],
  dropped: [],
  warnings: []
});

function snapshotOf(file) {
  const content = fs.readFileSync(file);
  return { path: file, bytes: content.length, sha256: crypto.createHash("sha256").update(content).digest("hex"), takenAt: "2026-11-02T07:59:00.000Z" };
}

function writeSession(t, records, { projectName = "-repo" } = {}) {
  const profile = makeTempDir(t);
  const projectDir = path.join(profile, "projects", projectName);
  fs.mkdirSync(projectDir, { recursive: true });
  const transcript = path.join(projectDir, `${SESSION_ID}.jsonl`);
  fs.writeFileSync(transcript, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
  return { profile, transcript };
}

async function read(session) {
  return readClaudeSession(session.transcript, { snapshot: snapshotOf(session.transcript), profileDir: session.profile, now: FIXED_NOW });
}

const user = (content, extra = {}) => ({ type: "user", timestamp: "2026-11-01T10:00:00.000Z", ...extra, message: { role: "user", content } });
const assistant = (content) => ({ type: "assistant", timestamp: "2026-11-01T10:00:01.000Z", message: { role: "assistant", content } });

test("a quoted credential cut before its closing quote is redacted to the end of the text", () => {
  const value = "x".repeat(25000);
  const cut = `DB_PASSWORD="${value}"`.slice(0, 20256);
  assert.equal(redactSecrets(cut), 'DB_PASSWORD="[redacted]');
  assert.equal(redactSecrets(`{"api_key": "${value}`.slice(0, 300)), '{"api_key": "[redacted]');
  // A closed value keeps both quotes.
  assert.equal(redactSecrets('DB_PASSWORD="abc" rest'), 'DB_PASSWORD="[redacted]" rest');
});

test("the handoff and the export cut a long quoted credential without leaving its prefix", async (t) => {
  const secret = "s3cr3tVALUE".repeat(2500);
  const session = writeSession(t, [user(`Use DB_PASSWORD="${secret}" for the deploy.`), assistant([{ type: "text", text: "Noted." }])]);
  const summary = await read(session);
  const handoff = renderHandoff(buildManifest(summary, TARGET, { toolVersion: "2.0.0", now: FIXED_NOW }), summary.excerpts);
  assert.equal(handoff.includes("s3cr3tVALUE"), false);
  const folder = path.join(makeTempDir(t), "conversation");
  const result = await writeConversationExport(session.transcript, folder, { resultChars: 2000 });
  for (const part of result.parts) {
    assert.equal(fs.readFileSync(part.file ?? part, "utf8").includes("s3cr3tVALUE"), false);
  }
});

test("file paths and the transcript path are redacted in the handoff and the export index", async (t) => {
  const session = writeSession(
    t,
    [
      user("Edit the file."),
      assistant([{ type: "tool_use", id: "toolu_e1", name: "Edit", input: { file_path: `/work/${TOKEN}.txt`, old_string: "a", new_string: "b" } }]),
      user([{ type: "tool_result", tool_use_id: "toolu_e1", content: "ok" }]),
      assistant([{ type: "text", text: "Done." }])
    ],
    { projectName: `-repo-${TOKEN}` }
  );
  const summary = await read(session);
  const handoff = renderHandoff(buildManifest(summary, TARGET, { toolVersion: "2.0.0", now: FIXED_NOW }), summary.excerpts);
  assert.equal(handoff.includes(TOKEN), false);
  assert.ok(handoff.includes("/work/[redacted].txt"), "the edited file is listed, redacted");
  const folder = path.join(makeTempDir(t), "conversation");
  await writeConversationExport(session.transcript, folder, {});
  assert.equal(fs.readFileSync(path.join(folder, "INDEX.md"), "utf8").includes(TOKEN), false);
});

test("PowerShell commands are listed with the shell commands", async (t) => {
  const session = writeSession(t, [
    user("List the folder."),
    assistant([{ type: "tool_use", id: "toolu_p1", name: "PowerShell", input: { command: "Get-ChildItem -Force" } }]),
    user([{ type: "tool_result", tool_use_id: "toolu_p1", content: "a.txt" }]),
    assistant([{ type: "text", text: "One file." }])
  ]);
  const summary = await read(session);
  assert.deepEqual(summary.commands.map((command) => command.text), ["Get-ChildItem -Force"]);
});

test("a quoted stored-result path with a space is kept whole, and a long run of periods is read in linear time", async (t) => {
  const quoted = 'Output too large. Full output saved to: "C:\\Users\\Jane Doe\\.claude\\projects\\repo\\tool-results\\out.txt"';
  const periods = `tool-results/${".".repeat(200000)}x`;
  const session = writeSession(t, [
    user("Run it."),
    assistant([{ type: "tool_use", id: "toolu_b1", name: "Bash", input: { command: "build" } }]),
    user([{ type: "tool_result", tool_use_id: "toolu_b1", content: quoted }]),
    assistant([{ type: "tool_use", id: "toolu_b2", name: "Bash", input: { command: "build again" } }]),
    user([{ type: "tool_result", tool_use_id: "toolu_b2", content: periods }]),
    assistant([{ type: "text", text: "Built." }])
  ]);
  const started = Date.now();
  const summary = await read(session);
  const elapsed = Date.now() - started;
  const stored = summary.excerpts.recent.filter((event) => event.storedFile).map((event) => event.storedFile);
  assert.equal(stored[0], "C:\\Users\\Jane Doe\\.claude\\projects\\repo\\tool-results\\out.txt");
  assert.ok(elapsed < 5000, `read in ${elapsed} ms`);
});

test("a compaction during a transfer turn clears the recent activity", async (t) => {
  const session = writeSession(t, [
    user("Old request."),
    assistant([{ type: "text", text: "Old answer." }]),
    user("<command-message>agent:agy-transfer</command-message>\n<command-name>/agent:agy-transfer</command-name>"),
    { type: "system", subtype: "compact_boundary", content: "Conversation compacted", timestamp: "2026-11-01T10:01:00.000Z" },
    user("Summary of everything.", { isCompactSummary: true })
  ]);
  const summary = await read(session);
  assert.equal(summary.excerpts.recent.length, 0);
  assert.equal(summary.excerpts.compactions[0].text, "Summary of everything.");
});

test("a session that changed thousands of files lists the newest and keeps where the full record is", async (t) => {
  const records = [user("Edit many files.")];
  for (let index = 0; index < 4000; index += 1) {
    records.push(assistant([{ type: "tool_use", id: `toolu_m${index}`, name: "Write", input: { file_path: `/work/${"deep/".repeat(12)}file-${index}.txt`, content: "x" } }]));
    records.push(user([{ type: "tool_result", tool_use_id: `toolu_m${index}`, content: "ok" }]));
  }
  records.push(assistant([{ type: "text", text: "Wrote them." }]));
  const session = writeSession(t, records);
  const summary = await read(session);
  const handoff = renderHandoff(buildManifest(summary, TARGET, { toolVersion: "2.0.0", now: FIXED_NOW }), summary.excerpts);
  assert.ok(handoff.length <= 120000, `${handoff.length} characters`);
  assert.ok(handoff.includes("\n## Where the full record is\n"), "the record section is kept");
  assert.ok(handoff.includes("\n## Fidelity\n"), "the fidelity section is kept");
  const files = handoff.slice(handoff.indexOf("\n### Files touched\n"), handoff.indexOf("\n### Commands run\n"));
  assert.ok(files.length < 11000, `the file list holds ${files.length} characters`);
  assert.match(files, /\n\d+ older files left out to keep this list short; the manifest lists every one\.\n/);
  assert.ok(files.includes("file-3999.txt"), "the newest file is listed");
  assert.ok(!files.includes("file-0.txt"), "the oldest file is left out");
});

test("a session with hundreds of sub-agent files names a few and keeps its summaries and events", async (t) => {
  const session = writeSession(t, [
    user("Start the work."),
    { type: "system", subtype: "compact_boundary", timestamp: "2026-11-01T10:00:02.000Z", content: "Conversation compacted" },
    user("This session is being continued. Summary: the marker-summary text.", { isCompactSummary: true }),
    user("Carry on."),
    assistant([{ type: "text", text: "The marker-event answer." }])
  ]);
  const subagents = path.join(path.dirname(session.transcript), SESSION_ID, "subagents");
  fs.mkdirSync(subagents, { recursive: true });
  for (let index = 0; index < 400; index += 1) {
    const name = `agent-a${String(index).padStart(16, "0")}`;
    fs.writeFileSync(path.join(subagents, `${name}.jsonl`), `${JSON.stringify({ ...user("Do one thing."), isSidechain: true })}\n`, "utf8");
    fs.writeFileSync(path.join(subagents, `${name}.meta.json`), JSON.stringify({ agentType: "worker", description: `task ${index}` }), "utf8");
  }
  const summary = await read(session);
  const handoff = renderHandoff(buildManifest(summary, TARGET, { toolVersion: "2.0.0", now: FIXED_NOW }), summary.excerpts);
  assert.ok(handoff.length <= 120000, `${handoff.length} characters`);
  const record = handoff.slice(handoff.indexOf("\n## Where the full record is\n"), handoff.indexOf("\n## Fidelity\n"));
  assert.ok(record.length < 20000, `the record section holds ${record.length} characters`);
  assert.ok(record.includes("and 392 more of this kind; the manifest lists every one"));
  assert.ok(handoff.includes("marker-summary text"), "the compaction summary is kept");
  assert.ok(handoff.includes("marker-event answer"), "the recent activity is kept");
  assert.ok(!handoff.includes("left out to keep this document within"), "nothing is left out");
});
