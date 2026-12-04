import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { installFakeAgy, readFakeAgyState } from "./fake-agy-fixture.mjs";
import { initGitRepo, makeTempDir, run, stopOwnedProcesses } from "./helpers.mjs";
import { rawAll } from "./store-fixtures.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGY = path.join(ROOT, "plugins", "agent", "scripts", "agy-companion.mjs");
const SESSION_ID = "5d3f2a1b-7c4e-4f00-9a11-0123456789ab";
const SEED_START = "You are taking over a Claude Code session";
const HANDOFF_HEADINGS = [
  "## What this is",
  "## Continue from here",
  "## Last user request",
  "## Current state",
  "## Open items",
  "## Compaction summaries",
  "## Recent activity",
  "## Files, commands and sub-agents",
  "## How to read the previous session",
  "## Where the full record is",
  "## Fidelity"
];

// The single state folder of the test's plugin data folder.
function stateDirOf(ctx) {
  const root = path.join(ctx.pluginData, "state");
  const [name] = fs.readdirSync(root);
  return path.join(root, name);
}

// Stops, each only by its proved identity, the worker and agy process of every job in the store
// and every fake agy process that recorded its identity.
async function stopJobProcesses(ctx) {
  const root = path.join(ctx.pluginData, "state");
  if (!fs.existsSync(root) || fs.readdirSync(root).length === 0) {
    return;
  }
  const stateDir = stateDirOf(ctx);
  const targets = [];
  if (fs.existsSync(path.join(stateDir, "store"))) {
    for (const row of rawAll(stateDir, "SELECT * FROM jobs")) {
      if (row.worker_pid && row.worker_start_token) {
        targets.push({ pid: row.worker_pid, startToken: row.worker_start_token });
      }
      if (row.provider_pid && row.provider_start_token) {
        targets.push({ pid: row.provider_pid, startToken: row.provider_start_token });
      }
    }
  }
  targets.push(...(readFakeAgyState(ctx.binDir).identities ?? []));
  await stopOwnedProcesses(targets, { tree: true });
}

// A home folder with a git repository and a Claude Code session of that repository with two
// compactions, tool calls and an open to-do; the fake agy on PATH. os.homedir() reads USERPROFILE
// on Windows and HOME elsewhere, so both name the test home.
function setup(t, behavior = "ok", { conversationFiles = true } = {}) {
  const home = makeTempDir(t);
  const binDir = makeTempDir(t);
  const ctx = { home, binDir, pluginData: path.join(home, "plugin-data") };
  t.after(() => stopJobProcesses(ctx));
  const repo = path.join(home, "repo");
  fs.mkdirSync(repo, { recursive: true });
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  installFakeAgy(binDir, behavior, { conversationFiles });
  const projectDir = path.join(home, ".claude", "projects", "-repo");
  fs.mkdirSync(projectDir, { recursive: true });
  const transcript = path.join(projectDir, `${SESSION_ID}.jsonl`);
  writeSession(transcript, repo);
  const sep = process.platform === "win32" ? ";" : ":";
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CLAUDE_PLUGIN_DATA: ctx.pluginData,
    PATH: `${binDir}${sep}${process.env.PATH}`,
    AGENT_PLUGIN_TEST_AGY_ENTRY: path.join(binDir, "agy"),
    AGENT_PLUGIN_TRANSCRIPT_PATH: transcript
  };
  delete env.CLAUDE_CONFIG_DIR;
  return Object.assign(ctx, { repo, projectDir, transcript, env });
}

function writeSession(file, cwd) {
  let minute = 0;
  const at = () => new Date(Date.UTC(2026, 10, 1, 9, 0) + 60000 * minute++).toISOString();
  const records = [];
  const user = (content, extra = {}) => records.push({ type: "user", cwd, gitBranch: "main", timestamp: at(), ...extra, message: { role: "user", content } });
  const assistant = (content) => records.push({ type: "assistant", cwd, timestamp: at(), message: { role: "assistant", model: "fixture-model", content } });
  user("Please refactor the loader.");
  assistant([{ type: "tool_use", id: "toolu_r0", name: "Read", input: { file_path: path.join(cwd, "loader.js") } }]);
  user([{ type: "tool_result", tool_use_id: "toolu_r0", content: "loader source" }]);
  records.push({ type: "system", subtype: "compact_boundary", content: "Conversation compacted", timestamp: at() });
  user("First summary: the loader was read.", { isCompactSummary: true });
  assistant([
    {
      type: "tool_use",
      id: "toolu_t1",
      name: "TodoWrite",
      input: { todos: [{ content: "Read the loader", status: "completed" }, { content: "Write the loader tests", status: "pending" }] }
    }
  ]);
  user([{ type: "tool_result", tool_use_id: "toolu_t1", content: "Todos updated" }]);
  records.push({ type: "system", subtype: "compact_boundary", content: "Conversation compacted", timestamp: at() });
  user("Second summary: the tests were planned.", { isCompactSummary: true });
  user("Now write the tests.");
  assistant([{ type: "tool_use", id: "toolu_b1", name: "Bash", input: { command: "npm test" } }]);
  user([{ type: "tool_result", tool_use_id: "toolu_b1", content: "1 passing" }]);
  assistant([{ type: "text", text: "The loader is refactored; the tests are next." }]);
  fs.writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
}

function transfer(ctx, args = []) {
  return run("node", [AGY, "transfer", ...args], { cwd: ctx.repo, env: ctx.env });
}

function agyRecordPath(ctx) {
  return path.join(stateDirOf(ctx), "transfers", "agy", `${SESSION_ID}.json`);
}

function conversationFile(ctx, id) {
  return path.join(ctx.home, ".gemini", "antigravity-cli", "conversations", `${id}.db`);
}

test("agy transfer seeds one read-only Antigravity conversation with the handoff and records it", (t) => {
  const ctx = setup(t);

  const result = transfer(ctx);

  assert.equal(result.status, 0, result.stderr);
  const stateDir = stateDirOf(ctx);
  // Its own folder, not the Codex transfer's, so a Codex thread's handoff is never rewritten.
  const transferDir = path.join(stateDir, "transfers", "agy", SESSION_ID);
  assert.equal(fs.existsSync(path.join(stateDir, "transfers", SESSION_ID)), false);
  const agyHome = path.join(ctx.home, ".gemini", "antigravity-cli");
  const record = JSON.parse(fs.readFileSync(agyRecordPath(ctx), "utf8"));
  const jobId = record.jobId;
  assert.match(jobId, /\S/);
  const lines = result.stdout.split(/\r?\n/);
  assert.deepEqual(lines.slice(0, 7), [
    "Antigravity conversation: conv-1",
    `Antigravity folder: ${agyHome}`,
    `Conversation file: ${conversationFile(ctx, "conv-1")}`,
    `Resume in Antigravity: agy --conversation conv-1 --add-dir "${transferDir}" --add-dir "${fs.realpathSync(ctx.projectDir)}"`,
    "The conversation exists only in this Antigravity data folder, so run the resume command from that same Windows account.",
    `Plugin job: ${jobId} (continue it here with /agent:resume ${jobId})`,
    `Handoff: ${path.join(transferDir, "HANDOFF.md")}`
  ]);
  assert.match(lines[7], /\S/);
  assert.equal(lines[8], "Antigravity's reading:");
  assert.match(lines[9], /^reply: You are taking over a Claude Code session/);

  // One agy process, one turn, with the seed prompt and the whole handoff.
  const state = readFakeAgyState(ctx.binDir);
  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].inputs.length, 1);
  const prompt = state.runs[0].inputs[0];
  assert.ok(prompt.startsWith(SEED_START), prompt.slice(0, 200));
  let at = -1;
  for (const heading of HANDOFF_HEADINGS) {
    const found = prompt.indexOf(`\n${heading}\n`);
    assert.ok(found > at, `${heading} in order`);
    at = found;
  }
  // The handoff file is written again once the conversation exists, so only the sections that do
  // not name the target are compared with the prompt.
  const handoffFile = fs.readFileSync(path.join(transferDir, "HANDOFF.md"), "utf8");
  const sessionPart = handoffFile.slice(handoffFile.indexOf("\n## Last user request\n"), handoffFile.indexOf("\n## Fidelity\n"));
  assert.ok(sessionPart.length > 1000 && prompt.includes(sessionPart), "the prompt holds the handoff");
  assert.match(handoffFile, /conv-1/);
  // Read-only, with the transfer folder and the transcript's folder as read folders, in the repo.
  const args = state.runs[0].args;
  assert.match(args.join(" "), /--sandbox --settings \S+read-only-settings\.json/);
  const addDirs = args.flatMap((arg, index) => (arg === "--add-dir" ? [args[index + 1]] : []));
  assert.deepEqual(addDirs, [transferDir, fs.realpathSync(ctx.projectDir)]);
  const row = rawAll(stateDir, "SELECT * FROM jobs WHERE id = ?", [jobId])[0];
  assert.equal(row.label, `transfer-${SESSION_ID.slice(0, 8)}`);
  assert.equal(fs.realpathSync(row.cwd), fs.realpathSync(ctx.repo));
  assert.equal(JSON.parse(row.request_json).sandbox, "read-only");

  assert.deepEqual(
    { ...record, transferredAt: typeof record.transferredAt },
    {
      schema: 1,
      sessionId: SESSION_ID,
      sourcePath: fs.realpathSync(ctx.transcript),
      sourceSha256: record.sourceSha256,
      conversationId: "conv-1",
      jobId,
      home: agyHome,
      conversationFile: conversationFile(ctx, "conv-1"),
      transferredAt: "string",
      handoffPath: path.join(transferDir, "HANDOFF.md")
    }
  );
  assert.match(record.sourceSha256, /^[0-9a-f]{64}$/);
  assert.ok(fs.existsSync(path.join(transferDir, "manifest.json")));
  assert.ok(fs.existsSync(path.join(transferDir, "conversation", "INDEX.md")));
  // Nothing was written into the project folder.
  assert.equal(run("git", ["status", "--porcelain"], { cwd: ctx.repo }).stdout, "");
});

test("an unchanged session reuses its conversation, and a missing conversation file seeds a new one", (t) => {
  const ctx = setup(t);
  const first = transfer(ctx);
  assert.equal(first.status, 0, first.stderr);
  const firstRecord = JSON.parse(fs.readFileSync(agyRecordPath(ctx), "utf8"));

  const again = transfer(ctx);

  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /^Antigravity conversation: conv-1$/m);
  assert.match(again.stdout, /^This session was already transferred; the transcript has not changed\.$/m);
  assert.match(again.stdout, new RegExp(`^Plugin job: ${firstRecord.jobId} `, "m"));
  assert.equal(readFakeAgyState(ctx.binDir).runs.length, 1);

  fs.rmSync(conversationFile(ctx, "conv-1"));
  const reseeded = transfer(ctx, ["--json"]);

  assert.equal(reseeded.status, 0, reseeded.stderr);
  assert.equal(readFakeAgyState(ctx.binDir).runs.length, 2);
  const manifest = JSON.parse(reseeded.stdout);
  const record = JSON.parse(fs.readFileSync(agyRecordPath(ctx), "utf8"));
  assert.notEqual(record.jobId, firstRecord.jobId);
  assert.equal(manifest.target.agent, "agy");
  assert.equal(manifest.target.method, "seeded");
  assert.equal(manifest.target.threadId, "conv-2");
  assert.equal(manifest.target.home, path.join(ctx.home, ".gemini", "antigravity-cli"));
  assert.equal(manifest.target.sessionFile, conversationFile(ctx, "conv-2"));
  assert.equal(manifest.target.jobId, record.jobId);
  assert.equal(record.conversationId, "conv-2");
});

for (const [name, behavior, options, error] of [
  ["a failed turn", "fail-first-turn", {}, /the model request failed/],
  ["a turn without a conversation id", "no-conversation-id", {}, /conversation id/],
  ["a turn whose conversation file is missing", "ok", { conversationFiles: false }, /conv-1\.db/]
]) {
  test(`agy transfer fails on ${name}, naming the job, and writes no record`, (t) => {
    const ctx = setup(t, behavior, options);

    const result = transfer(ctx);

    assert.notEqual(result.status, 0, result.stdout);
    const [row] = rawAll(stateDirOf(ctx), "SELECT id FROM jobs");
    assert.ok(row, result.stderr);
    assert.ok(result.stderr.includes(row.id), result.stderr);
    assert.match(result.stderr, error);
    assert.ok(result.stderr.includes(`/agent:result ${row.id}`), result.stderr);
    assert.equal(fs.existsSync(agyRecordPath(ctx)), false);
    assert.equal(readFakeAgyState(ctx.binDir).runs.length, 1);
  });
}
