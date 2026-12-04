import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";

import { makeTempDir } from "./helpers.mjs";
import { readClaudeSession } from "../plugins/agent/scripts/lib/transfer/sources/claude-code.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = path.join(ROOT, "tests", "fixtures", "claude-session");
const SESSION_ID = "1b0c6f0e-0000-4000-8000-000000000001";
const FIXTURE_TRANSCRIPT = path.join(FIXTURE, "projects", "-repo", `${SESSION_ID}.jsonl`);
const SOURCE_FILE = path.join(ROOT, "plugins", "agent", "scripts", "lib", "transfer", "sources", "claude-code.mjs");
const FIXED_NOW = () => new Date("2026-11-02T08:00:00.000Z");

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

// A snapshot record for a transcript file used in place.
function snapshotOf(file) {
  const content = fs.readFileSync(file);
  return { path: file, bytes: content.length, sha256: sha256(content), takenAt: "2026-11-02T07:59:00.000Z" };
}

function readFixture(options = {}) {
  return readClaudeSession(FIXTURE_TRANSCRIPT, {
    snapshot: snapshotOf(FIXTURE_TRANSCRIPT),
    profileDir: FIXTURE,
    now: FIXED_NOW,
    ...options
  });
}

test("the reader summarises the fixture session", async () => {
  const summary = await readFixture();
  const snapshot = snapshotOf(FIXTURE_TRANSCRIPT);

  assert.equal(summary.agent, "claude-code");
  assert.equal(summary.agentDisplayName, "Claude Code");
  assert.equal(summary.sessionId, SESSION_ID);
  assert.equal(summary.title, "Fixture session");
  assert.equal(summary.cwd, "/work/repo");
  assert.equal(summary.gitBranch, "main");
  assert.equal(summary.gitCommit, "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678");
  assert.equal(summary.agentVersion, "2.1.0");
  assert.equal(summary.model, "fixture-model-1");
  assert.equal(summary.effort, "high");
  assert.equal(summary.permissionMode, "default");
  assert.equal(summary.startedAt, "2026-11-01T10:00:00.000Z");
  assert.equal(summary.transcriptPath, FIXTURE_TRANSCRIPT);
  assert.equal(summary.snapshotSha256, snapshot.sha256);
  assert.equal(summary.snapshotBytes, snapshot.bytes);
  assert.equal(summary.snapshotAt, snapshot.takenAt);
  assert.equal(summary.recordCount, 26);
  assert.equal(summary.unparseableLines, 1);
  assert.deepEqual(summary.counts, {
    userTurns: 3,
    assistantMessages: 4,
    toolCalls: { Bash: 2, Edit: 1, TodoWrite: 2, Task: 1 },
    toolErrors: 1,
    thinkingBlocks: 1,
    compactions: 1,
    attachments: 1,
    images: 1
  });
  assert.deepEqual(summary.lastRequest, { text: "Thanks, continue with the docs.", line: 25 });
  assert.deepEqual(summary.commands, [
    { text: "npm test -- parse", line: 4 },
    { text: "npm test", line: 21 }
  ]);
  assert.deepEqual(summary.filesTouched, [{ path: "/work/repo/src/parse.js", changes: 1, hasHistory: true }]);
  assert.deepEqual(summary.todoState, { line: 11, completed: 1, open: 2 });
  assert.deepEqual(summary.openItems, [
    { kind: "todo", text: "Add a regression test" },
    { kind: "todo", text: "Update the parser docs" }
  ]);
  const agentBase = path.join(FIXTURE, "projects", "-repo", SESSION_ID, "subagents", "agent-explorer-0123456789abcdef");
  assert.deepEqual(summary.subagents, [
    {
      id: "explorer-0123456789abcdef",
      name: "explorer",
      type: "Explore",
      description: "Explore the parser",
      status: "returned",
      transcriptPath: `${agentBase}.jsonl`
    }
  ]);
  const transcript = summary.resources.find((resource) => resource.kind === "transcript");
  assert.equal(transcript.path, FIXTURE_TRANSCRIPT);
  assert.equal(transcript.sha256, snapshot.sha256);
  assert.equal(transcript.bytes, snapshot.bytes);
  assert.deepEqual(
    [...new Set(summary.resources.map((resource) => resource.kind))],
    ["transcript", "subagent-transcript", "subagent-meta", "tool-result", "file-history", "session-env", "prompt-history", "paste"]
  );
  const subagentTranscript = summary.resources.find((resource) => resource.kind === "subagent-transcript");
  assert.equal(subagentTranscript.sha256, sha256(fs.readFileSync(`${agentBase}.jsonl`)));
  assert.equal(subagentTranscript.relatesTo, "explorer-0123456789abcdef");
  for (const resource of summary.resources) {
    assert.ok(typeof resource.readHint === "string" && resource.readHint.length > 20, resource.kind);
  }
  assert.equal(summary.resourcesObservedAt, "2026-11-02T08:00:00.000Z");
  assert.deepEqual(
    summary.profileNotes.map((note) => note.name),
    ["state", "sessions"]
  );
  assert.ok(summary.warnings.some((warning) => warning.includes("1 line")), summary.warnings.join("\n"));
});

const HANDOFF_SESSION_ID = "4b0c6f0e-0000-4000-8000-000000000004";
const PLANTED_KEY = `sk-${"PLANTEDKEY0123456789abcdef"}`;
const FINAL_STATE = "Final state: the loader is refactored; the tests are next.";

// Writes a profile with one session of two compactions, an open to-do list, a sub-agent and 45
// events after the newest compaction: user text, tool call, tool result and assistant text in
// turn, with a meta, a sidechain and a thinking record among them that are not events of the
// recent activity. `padding` characters are added to every user and assistant text.
function writeHandoffSession(t, { padding = 0 } = {}) {
  const profile = makeTempDir(t);
  const projectDir = path.join(profile, "projects", "-handoff");
  const sidecar = path.join(projectDir, HANDOFF_SESSION_ID);
  const storedFile = path.join(sidecar, "tool-results", "toolu_k1.txt");
  fs.mkdirSync(path.dirname(storedFile), { recursive: true });
  fs.writeFileSync(storedFile, "the whole output\n", "utf8");
  fs.mkdirSync(path.join(sidecar, "subagents"), { recursive: true });
  const subagent = path.join(sidecar, "subagents", "agent-helper-0123456789abcdef.jsonl");
  const subagentRecords = [
    { type: "user", isSidechain: true, agentId: "0123456789abcdef", timestamp: "2026-11-01T09:30:00.000Z", message: { role: "user", content: "Find the loader callers." } },
    { type: "assistant", isSidechain: true, agentId: "0123456789abcdef", timestamp: "2026-11-01T09:31:00.000Z", message: { role: "assistant", content: [{ type: "text", text: "The loader has one caller." }] } }
  ];
  fs.writeFileSync(subagent, `${subagentRecords.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");

  const pad = padding > 0 ? ` ${"x".repeat(padding)}` : "";
  let minute = 0;
  const at = () => new Date(Date.UTC(2026, 10, 1, 9, 0) + 60000 * minute++).toISOString();
  const records = [];
  const user = (content, extra = {}) => records.push({ type: "user", cwd: "/work/app", gitBranch: "main", timestamp: at(), ...extra, message: { role: "user", content } });
  const assistant = (content, extra = {}) =>
    records.push({ type: "assistant", cwd: "/work/app", timestamp: at(), ...extra, message: { role: "assistant", model: "fixture-model-2", content } });

  user(`Please refactor the loader.${pad}`);
  assistant([
    { type: "thinking", thinking: "Plan the refactor." },
    { type: "text", text: "Reading the loader." },
    { type: "tool_use", id: "toolu_r0", name: "Read", input: { file_path: "/work/app/loader.js" } }
  ]);
  user([{ type: "tool_result", tool_use_id: "toolu_r0", content: "loader source" }]);
  records.push({ type: "system", subtype: "compact_boundary", content: "Conversation compacted", timestamp: at() });
  user("First summary: the loader was read.", { isCompactSummary: true });
  assistant([
    {
      type: "tool_use",
      id: "toolu_t1",
      name: "TodoWrite",
      input: {
        todos: [
          { content: "Read the loader", status: "completed" },
          { content: "Write the loader tests", status: "pending" },
          { content: "Document the loader", status: "in_progress" }
        ]
      }
    }
  ]);
  user([{ type: "tool_result", tool_use_id: "toolu_t1", content: "Todos updated" }]);
  assistant([{ type: "text", text: `Epoch two work.${pad}` }]);
  records.push({ type: "system", subtype: "compact_boundary", content: "Conversation compacted", timestamp: at() });
  user("Second summary: the tests were planned.", { isCompactSummary: true });

  const eventLines = [];
  for (let k = 0; k < 44; k += 1) {
    switch (k % 4) {
      case 0:
        user(`Request ${k}${pad}`);
        break;
      case 1:
        assistant([{ type: "tool_use", id: `toolu_k${k}`, name: "Bash", input: { command: `echo ${k}` } }]);
        break;
      case 2: {
        const content =
          k === 2 ? `key ${PLANTED_KEY}\nOutput too large. Full output saved to: ${storedFile}` : k === 42 ? `output ${k} ${PLANTED_KEY}${pad}` : `output ${k}${pad}`;
        user([{ type: "tool_result", tool_use_id: `toolu_k${k - 1}`, content, is_error: k === 6 }]);
        break;
      }
      default:
        assistant([{ type: "text", text: `Answer ${k}${pad}` }]);
        break;
    }
    eventLines.push(records.length);
    if (k === 10) {
      user("<local-command-caveat>Meta text.</local-command-caveat>", { isMeta: true });
      assistant([{ type: "text", text: "Sidechain text." }], { isSidechain: true });
      assistant([{ type: "thinking", thinking: "Thinking between events." }]);
    }
  }
  assistant([{ type: "text", text: FINAL_STATE }]);
  eventLines.push(records.length);

  const transcript = path.join(projectDir, `${HANDOFF_SESSION_ID}.jsonl`);
  fs.writeFileSync(transcript, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
  return { profile, transcript, subagent, storedFile, eventLines, records };
}

test("the reader gives the last request, current state, compactions newest first and the last 40 events", async (t) => {
  const session = writeHandoffSession(t);

  const summary = await readClaudeSession(session.transcript, { snapshot: snapshotOf(session.transcript), profileDir: session.profile, now: FIXED_NOW });
  const { excerpts } = summary;

  assert.ok(excerpts, "the summary has excerpts");
  assert.equal(excerpts.currentState.text, FINAL_STATE);
  assert.equal(excerpts.currentState.line, session.eventLines.at(-1));
  assert.equal(excerpts.lastRequest.text, "Request 40");
  assert.equal(excerpts.compactions.length, 2);
  assert.ok(excerpts.compactions[0].line > excerpts.compactions[1].line);
  assert.equal(excerpts.compactions[0].text, "Second summary: the tests were planned.");
  assert.equal(excerpts.compactions[1].text, "First summary: the loader was read.");
  assert.match(excerpts.compactions[0].time, /^2026-11-01T/);
  assert.equal(excerpts.recent.length, 40);
  assert.equal(excerpts.recent[0].line, session.eventLines[5]);
  assert.equal(excerpts.recent[0].kind, "tool-call");
  assert.equal(excerpts.recent[0].tool, "Bash");
  assert.deepEqual(excerpts.recent[0].input, { command: "echo 5" });
  assert.deepEqual(excerpts.recent.at(-1), { kind: "assistant", line: session.eventLines.at(-1), time: excerpts.recent.at(-1).time, text: FINAL_STATE, chars: FINAL_STATE.length });
  for (let index = 1; index < excerpts.recent.length; index += 1) {
    assert.ok(excerpts.recent[index].line >= excerpts.recent[index - 1].line);
  }
  assert.ok(excerpts.recent.every((event) => ["user", "assistant", "tool-call", "tool-result"].includes(event.kind)));
  const failed = excerpts.recent.find((event) => event.kind === "tool-result" && event.isError);
  assert.equal(failed.toolUseId, "toolu_k5");
  assert.deepEqual(excerpts.openItems, [
    { kind: "todo", text: "Write the loader tests" },
    { kind: "todo", text: "Document the loader" }
  ]);

  const { readTranscriptEvents } = await import(pathToFileURL(SOURCE_FILE).href);
  const kinds = [];
  const { skipped } = await readTranscriptEvents(session.transcript, { onEvent: (event) => kinds.push(event) });
  assert.deepEqual(skipped, { meta: 1, system: 2, sidechain: 1 });
  assert.equal(kinds.filter((event) => event.kind === "compaction").length, 2);
  assert.equal(kinds.filter((event) => event.kind === "thinking").length, 2);
  const stored = kinds.find((event) => event.kind === "tool-result" && event.toolUseId === "toolu_k1");
  assert.equal(stored.storedFile, session.storedFile);

  // A result of one long word, such as base64 data, is scanned for the stored file in linear time.
  const wide = path.join(makeTempDir(t), "wide.jsonl");
  const word = `${"A".repeat(400000)}/tool-results/wide.txt`;
  fs.writeFileSync(wide, `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_w", content: word }] } })}\n`, "utf8");
  const started = performance.now();
  const wideEvents = [];
  await readTranscriptEvents(wide, { onEvent: (event) => wideEvents.push(event) });
  assert.ok(performance.now() - started < 2000, `${Math.round(performance.now() - started)} ms`);
  assert.equal(wideEvents[0].storedFile, word);
});

const EXPORT_FILE = path.join(ROOT, "plugins", "agent", "scripts", "lib", "transfer", "conversation-export.mjs");

test("the export holds every event in order with its line, in parts within the limit, with secrets redacted", async (t) => {
  const session = writeHandoffSession(t);
  const folder = path.join(makeTempDir(t), "conversation");
  const { writeConversationExport } = await import(pathToFileURL(EXPORT_FILE).href);
  const subagents = [{ id: "helper-0123456789abcdef", name: "helper", description: "Find the loader callers", transcriptPath: session.subagent }];

  const result = await writeConversationExport(session.transcript, folder, { subagents, partChars: 2000 });

  assert.ok(result.parts.length > 1, `${result.parts.length} parts`);
  assert.equal(result.indexPath, path.join(folder, "INDEX.md"));
  const parts = result.parts.map((part) => fs.readFileSync(part, "utf8"));
  for (const [index, text] of parts.entries()) {
    assert.ok(text.length <= 2000, `part ${index + 1} has ${text.length} characters`);
  }
  const index = fs.readFileSync(result.indexPath, "utf8");
  for (const part of result.parts) {
    assert.ok(index.includes(path.basename(part)), `the index lists ${path.basename(part)}`);
  }
  assert.equal((index.match(/^- Compaction \d+ at line \d+/gm) ?? []).length, 2, index);
  assert.match(index, /Second summary: the tests were planned\./);
  assert.match(index, /1 meta record/);
  const subagentFile = path.join(folder, "subagents", "helper-0123456789abcdef.md");
  assert.ok(index.includes("subagents/helper-0123456789abcdef.md"), index);
  assert.match(fs.readFileSync(subagentFile, "utf8"), /The loader has one caller\./);

  const joined = parts.join("\n");
  const lines = [...joined.matchAll(/^### .*, line (\d+)$/gm)].map((match) => Number(match[1]));
  assert.equal(lines.length, result.events);
  for (let position = 1; position < lines.length; position += 1) {
    assert.ok(lines[position] >= lines[position - 1], `line ${lines[position]} after ${lines[position - 1]}`);
  }
  const expected = session.records
    .map((record, position) => ({ record, line: position + 1 }))
    .filter(({ record }) => (record.type === "user" || record.type === "assistant") && !record.isMeta && !record.isSidechain)
    .map(({ line }) => line);
  assert.deepEqual([...new Set(lines)], expected);
  assert.match(joined, /Request 40/);
  assert.match(joined, /"command": "echo 5"/);
  assert.match(joined, /Thinking between events\./);
  assert.ok(joined.includes(session.storedFile), "the export names the stored tool-result file");
  assert.equal(joined.includes(PLANTED_KEY), false);
  assert.ok(joined.includes("[redacted]"));

  fs.writeFileSync(path.join(folder, "part-099.md"), "a part of an older export", "utf8");
  const again = await writeConversationExport(session.transcript, folder, { subagents });
  assert.equal(again.parts.length, 1);
  assert.equal(fs.existsSync(path.join(folder, "part-099.md")), false);
});

const LIST_ONLY = ["tool-results", "file-history", "session-env", "paste-cache", "shell-snapshots", "tasks", "teams", "session-data", "state", "sessions"];

function isListOnly(target) {
  if (typeof target !== "string") {
    return false;
  }
  const relative = path.relative(FIXTURE, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return false;
  }
  return relative.split(path.sep).some((part) => LIST_ONLY.includes(part));
}

test("list-only resources are never opened", async (t) => {
  const opened = [];
  for (const method of ["openSync", "readFileSync", "createReadStream"]) {
    const original = fs[method];
    t.mock.method(fs, method, function guarded(target, ...rest) {
      if (isListOnly(target)) {
        opened.push(`${method} ${target}`);
        throw new Error(`a list-only resource was opened: ${target}`);
      }
      return original.call(fs, target, ...rest);
    });
  }

  const summary = await readFixture();

  assert.deepEqual(opened, []);
  for (const kind of ["tool-result", "file-history", "session-env", "paste", "prompt-history"]) {
    const entries = summary.resources.filter((resource) => resource.kind === kind);
    assert.ok(entries.length > 0, kind);
    for (const entry of entries) {
      assert.equal(entry.sha256, null, kind);
    }
  }
  assert.deepEqual(summary.filesTouched, [{ path: "/work/repo/src/parse.js", changes: 1, hasHistory: true }]);
});

test("a 40,000-record transcript is read as a stream in under 20 seconds", async (t) => {
  const profile = makeTempDir(t);
  const projectDir = path.join(profile, "projects", "-big");
  fs.mkdirSync(projectDir, { recursive: true });
  const transcript = path.join(projectDir, "2b0c6f0e-0000-4000-8000-000000000002.jsonl");
  const padding = "p".repeat(1900);
  const fd = fs.openSync(transcript, "w");
  try {
    let batch = "";
    for (let index = 0; index < 40000; index += 1) {
      const record =
        index % 2 === 0
          ? { type: "user", timestamp: "2026-11-01T10:00:00.000Z", message: { role: "user", content: `request ${index} ${padding}` } }
          : { type: "assistant", message: { role: "assistant", model: "m", content: [{ type: "text", text: `answer ${index} ${padding}` }] } };
      batch += `${JSON.stringify(record)}\n`;
      if (batch.length > 4 * 1024 * 1024) {
        fs.writeSync(fd, batch);
        batch = "";
      }
    }
    fs.writeSync(fd, batch);
  } finally {
    fs.closeSync(fd);
  }
  const bytes = fs.statSync(transcript).size;
  const snapshot = { path: transcript, bytes, sha256: "0".repeat(64), takenAt: "2026-11-02T07:59:00.000Z" };

  const started = performance.now();
  const summary = await readClaudeSession(transcript, { snapshot, profileDir: profile, now: FIXED_NOW });
  const elapsed = performance.now() - started;

  t.diagnostic(`read ${bytes} bytes and 40000 records in ${Math.round(elapsed)} ms`);
  assert.equal(summary.recordCount, 40000);
  assert.ok(elapsed < 20000, `${elapsed} ms`);
  const source = fs.readFileSync(SOURCE_FILE, "utf8");
  assert.match(source, /fs\.createReadStream\(/);
  assert.doesNotMatch(source, /readFileSync\((snapshot|transcriptPath|snapshotPath)/);
});

const TARGET = Object.freeze({
  agent: "codex",
  agentDisplayName: "Codex",
  agentVersion: "0.169.0",
  threadId: "thr_1",
  home: "/home/me/.codex",
  sessionFile: "/home/me/.codex/sessions/2026/11/02/rollout-thr_1.jsonl",
  method: "native-import",
  resumeCommand: "codex resume thr_1",
  importId: "import_1",
  staged: true,
  stagedCopyRemoved: true,
  pointerInjected: false,
  imported: ["user text", "assistant text"],
  dropped: ["thinking"],
  warnings: []
});
const KINDS = [
  "transcript",
  "subagent-transcript",
  "subagent-meta",
  "tool-result",
  "file-history",
  "session-env",
  "prompt-history",
  "paste",
  "shell-snapshot",
  "task",
  "team",
  "notes"
];
const SECTIONS = [
  "What this is",
  "Continue from here",
  "Last user request",
  "Current state",
  "Open items",
  "Compaction summaries",
  "Recent activity",
  "Files, commands and sub-agents",
  "How to read the previous session",
  "Where the full record is",
  "Fidelity"
];
const MANIFEST_FILE = path.join(ROOT, "plugins", "agent", "scripts", "lib", "transfer", "manifest.mjs");
const HANDOFF_FILE = path.join(ROOT, "plugins", "agent", "scripts", "lib", "transfer", "handoff.mjs");

async function loadNeutralModules() {
  const { buildManifest } = await import(pathToFileURL(MANIFEST_FILE).href);
  const { renderHandoff } = await import(pathToFileURL(HANDOFF_FILE).href);
  return { buildManifest, renderHandoff };
}

// The document's level-2 sections by heading, in order.
function mapSections(markdown) {
  const sections = new Map();
  const parts = markdown.split(/^## /m).slice(1);
  for (const part of parts) {
    const newline = part.indexOf("\n");
    sections.set(part.slice(0, newline).trim(), part.slice(newline + 1));
  }
  return sections;
}

test("the handoff of the fixture session has the eleven sections with their contents", async () => {
  const { buildManifest, renderHandoff } = await loadNeutralModules();
  const summary = await readFixture();
  const manifest = buildManifest(summary, TARGET, { toolVersion: "2.0.0", now: FIXED_NOW });
  const exportIndex = { indexPath: "/state/transfers/s/conversation/INDEX.md", parts: ["/state/transfers/s/conversation/part-001.md"], events: 20 };
  const markdown = renderHandoff(manifest, summary.excerpts, { exportIndex });
  const sections = mapSections(markdown);

  assert.match(markdown, /^# Session handoff\n/);
  assert.deepEqual([...sections.keys()], SECTIONS);
  const what = sections.get("What this is");
  for (const pattern of [/Claude Code/, /Codex/, /\/work\/repo/, /main/, /a1b2c3d4e5f60718293a4b5c6d7e8f9012345678/, /fixture-model-1/, /native-import/, /thr_1/]) {
    assert.match(what, pattern);
  }
  const resume = sections.get("Continue from here");
  assert.match(resume, /You are continuing this session\. Pick up where it left off: check the current state and the open items below, then keep going\./);
  assert.match(resume, /\/work\/repo/);
  assert.match(sections.get("Last user request"), /line 25/);
  assert.match(sections.get("Last user request"), /Thanks, continue with the docs\./);
  assert.match(sections.get("Current state"), /line 26/);
  assert.match(sections.get("Current state"), /Continuing with the docs\./);
  const openItems = sections.get("Open items");
  assert.match(openItems, /line 11/);
  assert.match(openItems, /1 completed, 2 open/);
  assert.match(openItems, /Add a regression test/);
  assert.match(openItems, /Update the parser docs/);
  assert.match(sections.get("Compaction summaries"), /line 16.*\n[\s\S]*Summary of the conversation so far\./);
  const recent = sections.get("Recent activity");
  assert.match(recent, /Tool call Task/);
  assert.match(recent, /Find every caller\./);
  assert.match(recent, /Tool result for toolu_bash2 \(error\)/);
  assert.match(recent, /2 failing/);
  assert.doesNotMatch(recent, /Fixing the empty-input case/, "events before the newest compaction are not recent");

  const files = sections.get("Files, commands and sub-agents");
  assert.match(files, /\/work\/repo\/src\/parse\.js.*1 change.*pre-edit copy: yes/);
  assert.match(files, /line 4.*npm test -- parse/);
  assert.match(files, /line 21.*npm test/);
  assert.match(files, /explorer/);
  assert.match(files, /Explore the parser/);
  assert.match(files, /returned/);
  assert.ok(files.includes(path.join(FIXTURE, "projects", "-repo", SESSION_ID, "subagents", "agent-explorer-0123456789abcdef.jsonl")));

  const reading = sections.get("How to read the previous session");
  assert.match(reading, /\| Bash \| 2 \|.*\| run a shell command/);
  assert.match(reading, /\| Edit \| 1 \|.*\| edit/);
  assert.match(reading, /\| TodoWrite \| 2 \|/);
  assert.match(reading, /\| Task \| 1 \|.*sub-agent/);
  assert.doesNotMatch(reading, /\| Grep \|/, "only the tools the session used are mapped");
  for (const kind of ["user", "assistant", "tool_use", "tool_result", "isCompactSummary", "isSidechain", "isMeta"]) {
    assert.ok(reading.includes(kind), `the record kinds name ${kind}`);
  }
  assert.match(reading, /tool_use_id/);

  const where = sections.get("Where the full record is");
  assert.ok(where.includes(exportIndex.indexPath));
  const legend = where;
  const present = new Set(manifest.resources.map((resource) => resource.kind));
  const entries = legend.split(/^- /m).slice(1);
  for (const kind of KINDS) {
    const entry = entries.find((candidate) => candidate.startsWith(`**${kind}**`));
    assert.ok(entry, `the legend has no entry for ${kind}`);
    if (present.has(kind)) {
      assert.ok(entry.includes(FIXTURE), `${kind} has no path under the fixture`);
      const hint = manifest.resources.find((resource) => resource.kind === kind).readHint;
      assert.ok(entry.includes(hint), `${kind} has no read instruction`);
      assert.doesNotMatch(entry, /none for this session/);
    } else {
      assert.match(entry, /none for this session/, kind);
    }
  }
  for (const kind of ["shell-snapshot", "task", "team", "notes"]) {
    assert.equal(present.has(kind), false, kind);
  }
  const stateNote = entries.find((candidate) => candidate.startsWith("**state**"));
  const sessionsNote = entries.find((candidate) => candidate.startsWith("**sessions**"));
  assert.match(stateNote, /nothing to read for this work/);
  assert.match(sessionsNote, /do not read it/);
  assert.ok(!stateNote.includes(FIXTURE) && !sessionsNote.includes(FIXTURE));

  const fidelity = sections.get("Fidelity");
  assert.match(fidelity, /2026-11-02T07:59:00\.000Z/);
  assert.match(fidelity, /2026-11-02T08:00:00\.000Z/);
  assert.match(fidelity, /user text/);
  assert.match(fidelity, /thinking/);
  for (const pattern of [/Bash: 2/, /6 tool calls/, /1 thinking block/, /1 attachment/, /1 compaction/, /1 sub-agent/, /1 unparseable line/]) {
    assert.match(fidelity, pattern);
  }
  assert.match(fidelity, /1 line of the transcript could not be parsed/);
});

test("the handoff has the eleven sections in order and stays within its cap", async (t) => {
  const { buildManifest, renderHandoff } = await loadNeutralModules();
  const { writeConversationExport } = await import(pathToFileURL(EXPORT_FILE).href);
  const session = writeHandoffSession(t, { padding: 16000 });
  assert.ok(fs.statSync(session.transcript).size >= 500000, `${fs.statSync(session.transcript).size} bytes`);
  const summary = await readClaudeSession(session.transcript, { snapshot: snapshotOf(session.transcript), profileDir: session.profile, now: FIXED_NOW });
  const manifest = buildManifest(summary, TARGET, { toolVersion: "2.0.0", now: FIXED_NOW });
  manifest.counts.toolCalls = { ...manifest.counts.toolCalls, mcp__github__create_issue: 1, Frobnicate: 2 };
  const exportIndex = await writeConversationExport(session.transcript, path.join(makeTempDir(t), "conversation"), { subagents: summary.subagents });

  const plain = renderHandoff(manifest, summary.excerpts, { exportIndex });
  const plainSections = mapSections(plain);
  assert.deepEqual([...plainSections.keys()], SECTIONS);
  assert.equal((plainSections.get("Recent activity").match(/^### /gm) ?? []).length, 40);
  assert.doesNotMatch(plain, /left out to keep this document within/);

  // Twenty older summaries push the document past its cap.
  const older = Array.from({ length: 20 }, (_, index) => ({ text: `Older summary ${index} ${"s".repeat(5000)}`, line: 2, time: null, chars: 5016 }));
  const excerpts = { ...summary.excerpts, compactions: [...summary.excerpts.compactions, ...older] };
  const markdown = renderHandoff(manifest, excerpts, { exportIndex });
  const sections = mapSections(markdown);

  assert.ok(markdown.length <= 120000, `${markdown.length} characters`);
  assert.deepEqual([...sections.keys()], SECTIONS);
  assert.match(sections.get("Current state"), new RegExp(FINAL_STATE.replace(/[.;]/g, "\\$&")));
  const request = sections.get("Last user request");
  assert.match(request, /Request 40/);
  assert.match(request, /more characters left out/);
  assert.ok(request.length < 4000 + 600, `${request.length} characters`);
  const summaries = sections.get("Compaction summaries");
  assert.ok(summaries.indexOf("Second summary") < summaries.indexOf("First summary"));
  assert.match(summaries, /Older summary 19/);
  assert.match(summaries, /more characters left out/);
  const recent = sections.get("Recent activity");
  assert.match(recent, /older events? left out to keep this document within 120,000 characters/);
  assert.ok(recent.includes(`line ${session.eventLines.at(-1)}`), "the newest event is kept");
  assert.doesNotMatch(recent, /"command": "echo 5"/, "the oldest event is dropped first");
  assert.match(recent, /more characters left out/);
  assert.equal(markdown.includes(PLANTED_KEY), false);
  assert.ok(recent.includes("[redacted]"), "the planted key in a recent tool result is redacted");

  const reading = sections.get("How to read the previous session");
  assert.match(reading, /\| Read \| 1 \|.*\| view a file/);
  assert.match(reading, /\| Bash \| 11 \|.*\| run a shell command/);
  assert.match(reading, /\| mcp__github__create_issue \| 1 \|.*github/);
  assert.match(reading, /\| Frobnicate \| 2 \|.*no mapping/);
  const where = sections.get("Where the full record is");
  assert.ok(where.includes(exportIndex.indexPath));
  assert.ok(where.includes(session.transcript));
});

test("the manifest copies no private text and the handoff redacts secrets", async (t) => {
  const { buildManifest, renderHandoff } = await loadNeutralModules();
  const profile = makeTempDir(t);
  const sessionId = "3b0c6f0e-0000-4000-8000-000000000003";
  const projectDir = path.join(profile, "projects", "-secret");
  const transcript = path.join(projectDir, `${sessionId}.jsonl`);
  fs.mkdirSync(path.join(projectDir, sessionId, "tool-results"), { recursive: true });
  fs.writeFileSync(path.join(projectDir, sessionId, "tool-results", "zzzzzzzzz.txt"), "TOOLFILE-MARKER-PETREL\n", "utf8");
  const records = [
    { type: "user", timestamp: "2026-11-01T10:00:00.000Z", message: { role: "user", content: "First request USERTEXT-MARKER-KESTREL" } },
    {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "THINKING-MARKER-PLOVER" },
          { type: "text", text: "ASSISTANT-MARKER-OSPREY" },
          { type: "tool_use", id: "toolu_e", name: "Edit", input: { file_path: "/work/a.js", old_string: "x", new_string: "TOOLINPUT-MARKER-AVOCET" } },
          { type: "tool_use", id: "toolu_b", name: "Bash", input: { command: "export AWS_SECRET_ACCESS_KEY=abcd1234efgh && deploy" } }
        ]
      }
    },
    {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_e", content: "TOOLOUTPUT-MARKER-BITTERN" },
          { type: "tool_result", tool_use_id: "toolu_b", content: "deployed TOOLOUTPUT-MARKER-BITTERN" }
        ]
      }
    },
    { type: "user", timestamp: "2026-11-01T10:05:00.000Z", message: { role: "user", content: "Last request LASTREQUEST-MARKER-DUNLIN" } },
    // The title is session text: it is redacted and cut like the excerpts.
    { type: "custom-title", customTitle: `Deploy with GITHUB_TOKEN=titlesecret99\nand ${"x".repeat(300)} TITLETAIL-MARKER-SANDERLING` }
  ];
  fs.writeFileSync(transcript, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");

  const summary = await readClaudeSession(transcript, { snapshot: snapshotOf(transcript), profileDir: profile, now: FIXED_NOW });
  const manifest = buildManifest(summary, TARGET, { toolVersion: "2.0.0", now: FIXED_NOW });
  assert.ok(manifest.source.title.startsWith("Deploy with GITHUB_TOKEN=[redacted] and xxx"), manifest.source.title);
  assert.ok(manifest.source.title.length <= 200, `title of ${manifest.source.title.length} characters`);
  const text = JSON.stringify(manifest, null, 2);
  for (const marker of ["USERTEXT-MARKER", "THINKING-MARKER", "ASSISTANT-MARKER", "TOOLINPUT-MARKER", "TOOLOUTPUT-MARKER", "TOOLFILE-MARKER", "TITLETAIL-MARKER"]) {
    assert.equal(text.includes(marker), false, `the manifest contains ${marker}`);
  }
  assert.ok(text.includes("LASTREQUEST-MARKER-DUNLIN"));
  assert.ok(text.includes("GITHUB_TOKEN=[redacted]"));
  assert.ok(text.includes("AWS_SECRET_ACCESS_KEY=[redacted]"));

  // The handoff carries conversation text by design; it holds no secret and never opens a stored
  // tool-results file.
  const handoff = renderHandoff(manifest, summary.excerpts, { exportIndex: null });
  for (const value of [text, handoff]) {
    assert.equal(value.includes("abcd1234efgh"), false);
    assert.equal(value.includes("titlesecret99"), false);
  }
  assert.ok(handoff.includes("AWS_SECRET_ACCESS_KEY=[redacted]"));
  assert.ok(handoff.includes("LASTREQUEST-MARKER-DUNLIN"));
  assert.equal(handoff.includes("TOOLFILE-MARKER"), false);
});

const MANIFEST_KEYS = {
  top: [
    "manifestVersion",
    "createdAt",
    "resourcesObservedAt",
    "createdBy",
    "source",
    "target",
    "counts",
    "commands",
    "resources",
    "subagents",
    "filesTouched",
    "todoState",
    "openItems",
    "fidelity",
    "privacy"
  ],
  createdBy: ["tool", "version"],
  source: [
    "agent",
    "agentDisplayName",
    "agentVersion",
    "sessionId",
    "title",
    "cwd",
    "gitBranch",
    "gitCommit",
    "startedAt",
    "endedAt",
    "model",
    "effort",
    "permissionMode",
    "transcriptPath",
    "snapshotSha256",
    "snapshotBytes",
    "snapshotAt",
    "recordCount",
    "unparseableLines",
    "lastRequest",
    "profileNotes"
  ],
  target: ["agent", "agentDisplayName", "agentVersion", "threadId", "home", "sessionFile", "method", "resumeCommand", "importId", "staged", "stagedCopyRemoved", "pointerInjected", "jobId"],
  counts: ["userTurns", "assistantMessages", "toolCalls", "toolErrors", "thinkingBlocks", "compactions", "attachments", "images"],
  resource: ["kind", "path", "bytes", "sha256", "relatesTo", "readHint"],
  subagent: ["id", "name", "type", "description", "status", "transcriptPath"],
  fidelity: ["imported", "dropped", "warnings"],
  privacy: ["excerpts", "redaction"]
};

test("the manifest has every v1 field", async () => {
  const { buildManifest } = await loadNeutralModules();
  const summary = await readFixture();
  const manifest = buildManifest(summary, TARGET, { toolVersion: "2.0.0", now: FIXED_NOW });
  const keys = (value) => Object.keys(value).sort();

  assert.deepEqual(keys(manifest), [...MANIFEST_KEYS.top].sort());
  assert.equal(manifest.manifestVersion, 1);
  assert.equal(manifest.createdAt, "2026-11-02T08:00:00.000Z");
  assert.equal(manifest.resourcesObservedAt, summary.resourcesObservedAt);
  assert.deepEqual(manifest.createdBy, { tool: "agent-plugin-cc", version: "2.0.0" });
  assert.deepEqual(keys(manifest.source), [...MANIFEST_KEYS.source].sort());
  assert.deepEqual(keys(manifest.target), [...MANIFEST_KEYS.target].sort());
  assert.deepEqual(keys(manifest.counts), [...MANIFEST_KEYS.counts].sort());
  assert.deepEqual(keys(manifest.resources[0]), [...MANIFEST_KEYS.resource].sort());
  assert.deepEqual(keys(manifest.subagents[0]), [...MANIFEST_KEYS.subagent].sort());
  assert.deepEqual(keys(manifest.filesTouched[0]), ["changes", "hasHistory", "path"]);
  assert.deepEqual(keys(manifest.todoState), ["completed", "line", "open"]);
  assert.deepEqual(keys(manifest.openItems[0]), ["kind", "text"]);
  assert.deepEqual(keys(manifest.commands[0]), ["line", "text"]);
  assert.deepEqual(keys(manifest.fidelity), [...MANIFEST_KEYS.fidelity].sort());
  assert.deepEqual(keys(manifest.privacy), [...MANIFEST_KEYS.privacy].sort());
  assert.deepEqual(manifest.privacy, { excerpts: ["last-request", "commands", "subagent-descriptions", "open-items"], redaction: "secret-patterns" });
  assert.deepEqual(manifest.fidelity.warnings, summary.warnings);
  assert.equal(manifest.source.agent, "claude-code");
  assert.equal(manifest.target.agent, "codex");

  const bare = buildManifest(
    { ...summary, lastRequest: null, commands: [], subagents: [], openItems: [], todoState: null, gitCommit: undefined },
    { ...TARGET, importId: undefined, warnings: ["target warning"] },
    { toolVersion: "2.0.0", now: FIXED_NOW }
  );
  assert.deepEqual(bare.privacy.excerpts, []);
  assert.equal(bare.source.gitCommit, null);
  assert.equal(bare.target.importId, null);
  assert.equal(bare.todoState, null);
  assert.deepEqual(bare.fidelity.warnings, [...summary.warnings, "target warning"]);
});

test("the neutral transfer modules name no client", () => {
  for (const file of [MANIFEST_FILE]) {
    const source = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(source, /claude|codex/i, file);
    const specifiers = [...source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])([^"']+)\1/g)].map((match) => match[2]);
    assert.deepEqual(
      specifiers.filter((specifier) => specifier.includes("sources/") || specifier.includes("providers/")),
      [],
      file
    );
  }
});

test("a transfer of the session is left out of its current state and recent activity", async (t) => {
  const session = writeHandoffSession(t);
  const records = [
    ...session.records,
    { type: "user", timestamp: "2026-11-02T09:00:00.000Z", message: { role: "user", content: "<command-message>agent:agy-transfer</command-message>\n<command-name>/agent:agy-transfer</command-name>" } },
    { type: "user", isMeta: true, timestamp: "2026-11-02T09:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "Antigravity conversation: abc" }] } },
    { type: "assistant", timestamp: "2026-11-02T09:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "Session transferred to Antigravity." }] } }
  ];
  fs.writeFileSync(session.transcript, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");

  const { excerpts } = await readClaudeSession(session.transcript, { snapshot: snapshotOf(session.transcript), profileDir: session.profile, now: FIXED_NOW });

  assert.equal(excerpts.currentState.text, FINAL_STATE);
  assert.equal(excerpts.lastRequest.text, "Request 40");
  assert.equal(excerpts.recent.at(-1).text, FINAL_STATE);

  records.push({ type: "user", timestamp: "2026-11-02T10:00:00.000Z", message: { role: "user", content: "Carry on with the tests." } });
  records.push({ type: "assistant", timestamp: "2026-11-02T10:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "Writing the tests." }] } });
  fs.writeFileSync(session.transcript, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
  const after = await readClaudeSession(session.transcript, { snapshot: snapshotOf(session.transcript), profileDir: session.profile, now: FIXED_NOW });
  assert.equal(after.excerpts.lastRequest.text, "Carry on with the tests.");
  assert.equal(after.excerpts.currentState.text, "Writing the tests.");
});
