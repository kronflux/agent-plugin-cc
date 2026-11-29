import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { fileURLToPath } from "node:url";

import { installFakePi, readFakePiState } from "./fake-pi-fixture.mjs";
import { initGitRepo, makeTempDir, run, stopOwnedProcess, stopOwnedProcesses, waitUntil } from "./helpers.mjs";
import { rawAll } from "./store-fixtures.mjs";
import { isProcessAlive } from "../plugins/agent/scripts/lib/process.mjs";
import { getProvider } from "../plugins/agent/scripts/lib/providers.mjs";
import { writeSandboxFor } from "../plugins/agent/scripts/lib/settings.mjs";
import { getConfig, resolveStateDir, setConfig } from "../plugins/agent/scripts/lib/state.mjs";
import { findWindowsExecutable } from "../plugins/agent/scripts/lib/system-tools.mjs";
import { buildSeatJob } from "../plugins/agent/scripts/providers/pi/commands/task.mjs";
import { createPiDriver } from "../plugins/agent/scripts/providers/pi/driver.mjs";
import { PROVIDER_CHECK_TIMEOUT_MS } from "../plugins/agent/scripts/lib/runs.mjs";
import {
  PI_LIST_MODELS_TIMEOUT_MS,
  PI_RANGE,
  PI_READ_TOOLS,
  PI_THINKING_LEVELS,
  PI_WRITE_TOOLS,
  buildPiArgs,
  createLineSplitter,
  createPiEventAdapter,
  findPi,
  piInstallMessage,
  piModelCatalog,
  piModelReady,
  piSessionDir,
  piVersionWarning,
  redactEnvValues
} from "../plugins/agent/scripts/providers/pi/runtime.mjs";

const LINE_SEPARATOR = String.fromCharCode(0x2028);
const NO_FLAGS = ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp"];

const DEEPSEEK = Object.freeze({
  id: "deepseek",
  label: "DeepSeek",
  family: "deepseek",
  harness: "pi",
  model: "deepseek/deepseek-v4-pro",
  keyVariable: "DEEPSEEK_API_KEY",
  launcher: null,
  configDir: null
});

// Runs one prompt through a Pi script in RPC mode: sends `prompt`, feeds stdout through the line
// splitter and the event adapter, ends stdin at the first settled event, and resolves with the
// exit code, the events and the adapter's outcome. The child is stopped by its own handle after
// 20 s.
function runPrompt(script, args, text, { cwd }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const adapter = createPiEventAdapter();
    const events = [];
    let stderr = "";
    const timer = setTimeout(() => child.kill(), 20000);
    const splitter = createLineSplitter((line) => {
      for (const event of adapter.push(line)) {
        events.push(event);
        if (event.type === "settled" && child.stdin.writable) {
          child.stdin.end();
        }
      }
    });
    child.stdout.on("data", (chunk) => splitter.push(chunk));
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      splitter.end();
      resolve({ code, events, stderr, outcome: adapter.outcome() });
    });
    child.stdin.on("error", () => {});
    child.stdin.write(`${JSON.stringify({ id: "p1", type: "prompt", message: text })}\n`);
  });
}

function piArgs(sessionDir, overrides = {}) {
  return buildPiArgs({ model: DEEPSEEK.model, effort: null, sessionDir, agentDir: null, sessionId: "job-session-1", sessionFile: null, write: false, ...overrides });
}

test("buildPiArgs for a read-only first launch", () => {
  const sessionDir = path.join("data", "pi-sessions");
  assert.deepEqual(
    buildPiArgs({ model: "deepseek/deepseek-v4-pro", effort: "high", sessionDir, agentDir: null, sessionId: "0f1e2d3c", sessionFile: null, write: false }),
    [
      "--mode",
      "rpc",
      "--model",
      "deepseek/deepseek-v4-pro",
      "--thinking",
      "high",
      "--session-dir",
      sessionDir,
      "--session-id",
      "0f1e2d3c",
      "--tools",
      "read,grep,find,ls",
      ...NO_FLAGS
    ]
  );

  const resumed = buildPiArgs({ model: "zai/glm-5.3", effort: null, sessionDir, agentDir: "agent", sessionId: "ignored", sessionFile: "s.jsonl", write: true });
  assert.deepEqual(resumed, [
    "--mode",
    "rpc",
    "--model",
    "zai/glm-5.3",
    "--session-dir",
    sessionDir,
    "--agent-dir",
    "agent",
    "--session",
    "s.jsonl",
    "--tools",
    "read,bash,edit,write,grep,find,ls",
    ...NO_FLAGS
  ]);
  assert.equal(resumed.includes("--session-id"), false);
  assert.throws(() => buildPiArgs({ model: "zai/glm-5.3", sessionDir, write: false }), /session/);
  assert.equal(PI_READ_TOOLS, "read,grep,find,ls");
  assert.equal(PI_WRITE_TOOLS, "read,bash,edit,write,grep,find,ls");
  assert.deepEqual([...PI_THINKING_LEVELS], ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(PI_RANGE, { min: "1.7.0", below: "2.0.0" });
});

test("the adapter fails a turn whose stream holds an error record and exit 0", async (t) => {
  const dir = makeTempDir(t);
  const work = makeTempDir(t);
  const { entry } = installFakePi(dir, "provider-error", { errorMessage: "401 Unauthorized: invalid API key" });
  const result = await runPrompt(entry, piArgs(path.join(dir, "sessions")), "hello", { cwd: work });
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.events.some((event) => event.type === "settled"));
  assert.equal(result.outcome.status, "failed");
  assert.equal(result.outcome.error, "401 Unauthorized: invalid API key");
  assert.deepEqual(readFakePiState(dir).runs[0].commands.map((command) => command.type), ["prompt"]);

  // auto_retry_end with success false fails the turn with its finalError.
  const retryDir = makeTempDir(t);
  const retry = installFakePi(retryDir, "retry-error", { errorMessage: "529 overloaded, retries exhausted" });
  const retried = await runPrompt(retry.entry, piArgs(path.join(retryDir, "sessions")), "hello", { cwd: work });
  assert.equal(retried.outcome.status, "failed");
  assert.equal(retried.outcome.error, "529 overloaded, retries exhausted");
});

test("the adapter decides a turn by its records", () => {
  const usage = (input) => ({ input, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: input + 8 });
  const assistant = (text, stopReason, extra = {}) => ({
    type: "message_end",
    message: { role: "assistant", content: text ? [{ type: "thinking", thinking: "x" }, { type: "text", text }] : [], stopReason, usage: usage(10), ...extra }
  });
  const outcomeOf = (records) => {
    const adapter = createPiEventAdapter();
    const events = records.flatMap((record) => adapter.push(record));
    return { events, outcome: adapter.outcome() };
  };

  const answered = outcomeOf([
    { type: "response", id: "p1", command: "prompt", success: true, data: { disposition: "started" } },
    { type: "message_start", message: { role: "user", content: "hi" } },
    assistant("first", "toolUse"),
    assistant("final answer", "stop"),
    { type: "agent_settled", aborted: false }
  ]);
  assert.deepEqual(
    answered.events.map((event) => event.type),
    ["response", "user-message", "assistant-end", "assistant-end", "settled"]
  );
  assert.equal(answered.events[0].success, true);
  assert.equal(answered.events[0].command, "prompt");
  assert.equal(answered.outcome.status, "answer");
  assert.equal(answered.outcome.text, "final answer");
  assert.equal(answered.outcome.error, null);
  assert.deepEqual(answered.outcome.usage, { input: 20, output: 10, cacheRead: 4, cacheWrite: 2 });

  // A JSON line is parsed; a line that is not JSON is one "other" event.
  const adapter = createPiEventAdapter();
  assert.equal(adapter.push(JSON.stringify({ type: "agent_settled", aborted: false }))[0].type, "settled");
  assert.equal(adapter.push("not json")[0].type, "other");

  const stopError = outcomeOf([assistant("", "error", { errorMessage: "context window exceeded" }), { type: "agent_settled", aborted: false }]);
  assert.equal(stopError.outcome.status, "failed");
  assert.equal(stopError.outcome.error, "context window exceeded");

  const errorRecord = outcomeOf([{ type: "error", error: "provider unreachable" }, assistant("late text", "stop")]);
  assert.equal(errorRecord.events[0].type, "error");
  assert.equal(errorRecord.outcome.status, "failed");
  assert.equal(errorRecord.outcome.error, "provider unreachable");

  // A retried error that later succeeds is an answer: only the last assistant message counts.
  const recovered = outcomeOf([
    assistant("", "error", { errorMessage: "529" }),
    { type: "auto_retry_start", attempt: 1 },
    { type: "auto_retry_end", success: true, attempt: 1 },
    assistant("ok now", "stop")
  ]);
  assert.equal(recovered.outcome.status, "answer");
  assert.equal(recovered.outcome.text, "ok now");

  const aborted = outcomeOf([assistant("partial", "aborted"), { type: "agent_settled", aborted: true }]);
  assert.equal(aborted.outcome.status, "aborted");

  const nothing = outcomeOf([{ type: "agent_settled", aborted: false }]);
  assert.equal(nothing.outcome.status, "failed");
  assert.match(nothing.outcome.error, /without an answer/);
  assert.equal(nothing.outcome.usage, null);
});

test("a line with U+2028 is one record", async (t) => {
  const lines = [];
  const splitter = createLineSplitter((line) => lines.push(line));
  const record = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `a${LINE_SEPARATOR}b é` }], stopReason: "stop" } });
  const bytes = Buffer.from(`${record}\r\n{"type":"agent_settled"}\n{"type":"tail"`, "utf8");
  // Split inside the two-byte é, so a chunk boundary falls within one character.
  const cut = bytes.indexOf(Buffer.from("é", "utf8")) + 1;
  splitter.push(bytes.subarray(0, cut));
  splitter.push(bytes.subarray(cut));
  assert.deepEqual(lines, [record, '{"type":"agent_settled"}']);
  splitter.end();
  assert.deepEqual(lines, [record, '{"type":"agent_settled"}', '{"type":"tail"']);
  assert.equal(JSON.parse(lines[0]).message.content[0].text, `a${LINE_SEPARATOR}b é`);

  const dir = makeTempDir(t);
  const work = makeTempDir(t);
  const { entry } = installFakePi(dir, "u2028");
  const result = await runPrompt(entry, piArgs(path.join(dir, "sessions")), "hello", { cwd: work });
  assert.equal(result.outcome.status, "answer");
  assert.equal(result.outcome.text, `first part${LINE_SEPARATOR}second part`);
  assert.equal(result.events.filter((event) => event.type === "other" && event.raw !== undefined).length, 0);
});

test("findPi resolves the script from a shim folder", (t) => {
  const dir = makeTempDir(t);
  const { entry } = installFakePi(dir, "ok", { version: "1.7.3" });
  const pathEnv = { PATH: dir, Path: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
  const found = findPi({ env: pathEnv, setting: null });
  assert.ok(found);
  assert.equal(fs.realpathSync(found.script), fs.realpathSync(entry));
  assert.equal(found.version, "1.7.3");

  // The piPath setting: the script itself, the shim, or the folder that holds the shim.
  for (const setting of [entry, path.join(dir, process.platform === "win32" ? "pi.cmd" : "pi"), dir]) {
    const viaSetting = findPi({ env: {}, setting });
    assert.ok(viaSetting, setting);
    assert.equal(fs.realpathSync(viaSetting.script), fs.realpathSync(entry), setting);
    assert.equal(viaSetting.version, "1.7.3", setting);
  }

  // The test entry comes first.
  const other = makeTempDir(t);
  const otherPi = installFakePi(other, "ok", { version: "1.8.0" });
  const viaTest = findPi({ env: { ...pathEnv, AGENT_PLUGIN_TEST_PI_ENTRY: otherPi.entry }, setting: dir });
  assert.equal(fs.realpathSync(viaTest.script), fs.realpathSync(otherPi.entry));
  assert.equal(viaTest.version, "1.8.0");

  // A `pi` earlier on PATH that leads to no Pi script is passed over for a later one.
  const standalone = makeTempDir(t);
  fs.writeFileSync(path.join(standalone, process.platform === "win32" ? "pi.exe" : "pi"), "not a script");
  const both = [standalone, dir].join(path.delimiter);
  const passedOver = findPi({ env: { PATH: both, Path: both, PATHEXT: ".COM;.EXE;.BAT;.CMD" }, setting: null });
  assert.ok(passedOver);
  assert.equal(fs.realpathSync(passedOver.script), fs.realpathSync(entry));
  // A setting that leads nowhere is not passed over for PATH.
  assert.equal(findPi({ env: { PATH: both, Path: both, PATHEXT: ".COM;.EXE;.BAT;.CMD" }, setting: standalone }), null);

  const empty = makeTempDir(t);
  assert.equal(findPi({ env: { PATH: empty, Path: empty, PATHEXT: ".CMD" }, setting: null }), null);
  assert.equal(findPi({ env: {}, setting: path.join(empty, "missing.js") }), null);
});

test("piModelReady names the key variable when the model is not listed", async (t) => {
  const dir = makeTempDir(t);
  const work = makeTempDir(t);
  const pi = findPi({ env: { AGENT_PLUGIN_TEST_PI_ENTRY: installFakePi(dir, "no-models").entry }, setting: null });
  const missing = piModelReady(pi, DEEPSEEK, { env: process.env, agentDir: null, cwd: work });
  assert.equal(missing.ok, false);
  assert.match(missing.detail, /DEEPSEEK_API_KEY/);
  assert.match(missing.detail, /pi auth/);
  const run = readFakePiState(dir).runs[0];
  assert.deepEqual(run.args.slice(-2), ["--list-models", "deepseek"]);
  for (const flag of NO_FLAGS) {
    assert.ok(run.args.includes(flag), flag);
  }

  // Another model of the same provider is listed, the entry's is not.
  const otherDir = makeTempDir(t);
  const other = findPi({ env: { AGENT_PLUGIN_TEST_PI_ENTRY: installFakePi(otherDir, "ok", { models: ["deepseek/deepseek-v4-flash"] }).entry }, setting: null });
  assert.equal(piModelReady(other, DEEPSEEK, { env: process.env, agentDir: null, cwd: work }).ok, false);

  const readyDir = makeTempDir(t);
  const ready = findPi({ env: { AGENT_PLUGIN_TEST_PI_ENTRY: installFakePi(readyDir, "ok").entry }, setting: null });
  const agentDir = path.join(readyDir, "agent");
  const result = piModelReady(ready, DEEPSEEK, { env: process.env, agentDir, cwd: work });
  assert.equal(result.ok, true, result.detail);
  assert.match(result.detail, /deepseek\/deepseek-v4-pro/);
  const readyArgs = readFakePiState(readyDir).runs[0].args;
  assert.equal(readyArgs[readyArgs.indexOf("--agent-dir") + 1], agentDir);
});

test("the version warning, install message, catalog and session folder", async () => {
  assert.equal(piVersionWarning("1.7.0"), null);
  assert.equal(piVersionWarning("1.99.4"), null);
  assert.match(piVersionWarning("2.0.0"), /2\.0\.0.*>=1\.7\.0 <2\.0\.0/);
  assert.match(piVersionWarning("1.6.9"), /1\.6\.9/);
  assert.match(piVersionWarning(null), />=1\.7\.0 <2\.0\.0/);
  assert.equal(piVersionWarning("2.1.0").includes("\n"), false);

  assert.equal(getProvider("glm").setupCommand, "/agent:glm-setup");
  const message = piInstallMessage("glm", { setupCommand: getProvider("glm").setupCommand });
  assert.match(message, /npm install -g @earendil-works\/pi-coding-agent/);
  assert.match(message, /then run `\/agent:glm-setup`\.$/);
  // A model without a setup command of its own is asked to try again.
  const generic = piInstallMessage("kimi", { setupCommand: null });
  assert.match(generic, /npm install -g @earendil-works\/pi-coding-agent/);
  assert.match(generic, /then try again\.$/);
  assert.doesNotMatch(generic, /-setup/);
  // A provider check stops its companion after 30 s; Pi's model listing ends before that.
  assert.ok(PI_LIST_MODELS_TIMEOUT_MS < PROVIDER_CHECK_TIMEOUT_MS, `${PI_LIST_MODELS_TIMEOUT_MS}`);

  const catalog = piModelCatalog(DEEPSEEK);
  assert.equal((await catalog.resolveExplicit("deepseek-v4-flash")).model, "deepseek/deepseek-v4-flash");
  assert.equal((await catalog.resolveExplicit("other/model-x")).model, "other/model-x");
  const fallback = await catalog.resolveDefault();
  assert.equal(fallback.model, "deepseek/deepseek-v4-pro");
  assert.equal(await catalog.checkEffort("XHigh"), "xhigh");
  assert.throws(() => catalog.checkEffort("ultra"), /off, minimal, low, medium, high, xhigh, max/);

  assert.equal(piSessionDir(), path.join(process.env.CLAUDE_PLUGIN_DATA, "pi-sessions"));
});

// A job row as the worker passes it to the driver.
function piJob(cwd, request = {}, fields = {}) {
  return { id: "job-1", provider: "deepseek", cwd, thread_id: null, continues: null, allow_questions: 0, request_json: JSON.stringify({ model: DEEPSEEK.model, sandbox: "read-only", ...request }), ...fields };
}

// A stub of the worker's context that records what the driver reports.
function stubContext(job, entry) {
  const seen = { threads: [], started: 0, receipts: [], log: [] };
  const ctx = {
    job,
    cwd: job.cwd,
    env: { ...process.env, AGENT_PLUGIN_TEST_PI_ENTRY: entry },
    log: (line) => seen.log.push(line),
    onThread: (threadId) => seen.threads.push(threadId),
    onTurn: () => {},
    onStarted: () => {
      seen.started += 1;
    },
    onReceipt: (clientId) => seen.receipts.push(clientId)
  };
  return { ctx, seen };
}

function withinMs(promise, ms, what) {
  let timer;
  return Promise.race([promise, new Promise((resolve, reject) => (timer = setTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms`)), ms)))]).finally(() =>
    clearTimeout(timer)
  );
}

// Starts a Pi driver on the fake, runs `body`, then ends Pi's input and waits for its exit; a Pi
// still running after 10 s is stopped through the held child handle.
async function withPiDriver(t, behavior, { request = {}, fields = {}, fakeOptions = {}, env = {} } = {}, body) {
  const dir = makeTempDir(t);
  const work = makeTempDir(t);
  const { entry } = installFakePi(dir, behavior, fakeOptions);
  const job = piJob(work, request, fields);
  const { ctx, seen } = stubContext(job, entry);
  Object.assign(ctx.env, env);
  const driver = createPiDriver(DEEPSEEK, { env: ctx.env });
  const spawned = await driver.spawn(ctx);
  try {
    await body({ driver, ctx, seen, spawned, dir, job });
  } finally {
    driver.endInput(ctx);
    const exited = await Promise.race([spawned.exited, new Promise((resolve) => setTimeout(() => resolve(null), 10000))]);
    if (!exited) {
      await stopOwnedProcess(spawned.child, { tree: true });
      await spawned.exited;
    }
  }
  return { dir };
}

test("a turn answers", async (t) => {
  const { dir } = await withPiDriver(t, "ok", {}, async ({ driver, ctx, seen, spawned }) => {
    assert.ok(Number.isInteger(spawned.pid));
    assert.deepEqual({ ...driver.capabilities }, { steer: true, interrupt: true, history: false, ownExit: true });
    assert.equal(driver.id, "deepseek");
    assert.equal(driver.resumeMethod, "thread");
    const prepared = await withinMs(driver.prepare(ctx), 10000, "prepare");
    assert.equal(prepared.turnInProgress, null);
    assert.equal(prepared.version, "1.7.0");
    assert.match(prepared.threadId, /\.jsonl$/);
    assert.deepEqual(seen.threads, [prepared.threadId]);
    assert.equal(await driver.start(ctx, { text: "say done", clientId: "client-1" }), "written");
    const ended = await withinMs(driver.turnEnded, 10000, "the turn's end");
    assert.deepEqual(ended, { status: "answer", text: "done", json: null, error: null });
    assert.equal(seen.started, 1);
    assert.deepEqual(seen.receipts, ["client-1"]);
    assert.ok(seen.log.includes("Usage: input 1200, output 30, cache read 100, cache write 0"), seen.log.join("\n"));
    assert.deepEqual(driver.additions(ctx), []);
  });
  const run = readFakePiState(dir).runs[0];
  const args = run.args;
  assert.equal(args[args.indexOf("--mode") + 1], "rpc");
  assert.equal(args[args.indexOf("--model") + 1], "deepseek/deepseek-v4-pro");
  assert.equal(args[args.indexOf("--tools") + 1], PI_READ_TOOLS);
  assert.match(args[args.indexOf("--session-id") + 1], /^[0-9a-f-]{36}$/);
  assert.equal(args.includes("--session"), false);
  for (const flag of NO_FLAGS) {
    assert.ok(args.includes(flag), flag);
  }
  assert.deepEqual(run.commands.map((command) => command.type), ["get_state", "prompt"]);
  assert.equal(run.commands[1].message, "say done");
  assert.equal(run.stdinClosed, true);
});

test("steer then interrupt", async (t) => {
  const { dir } = await withPiDriver(t, "open", { request: { sandbox: "workspace-write" } }, async ({ driver, ctx, seen }) => {
    await withinMs(driver.prepare(ctx), 10000, "prepare");
    assert.equal(await driver.start(ctx, { text: "start working", clientId: "client-1" }), "written");
    assert.equal(await withinMs(driver.steer(ctx, { text: "also check the tests", clientId: "client-2" }), 10000, "the steer"), "accepted");
    const ended = await withinMs(driver.turnEnded, 10000, "the turn's end");
    assert.equal(ended.status, "answer");
    assert.equal(ended.text, "steered: also check the tests");
    assert.deepEqual(seen.receipts, ["client-1", "client-2"]);
    // A steer after Pi settled is not written.
    assert.equal(await driver.steer(ctx, { text: "too late", clientId: "client-3" }), "turn-ended");
    await driver.interrupt(ctx);
  });
  const run = readFakePiState(dir).runs[0];
  assert.deepEqual(run.commands.map((command) => command.type), ["get_state", "prompt", "steer", "abort"]);
  assert.equal(run.commands[2].message, "also check the tests");
  assert.equal(run.args[run.args.indexOf("--tools") + 1], PI_WRITE_TOOLS);

  // An interrupt during an open turn aborts it: the turn ends without an answer.
  const { dir: openDir } = await withPiDriver(t, "open", {}, async ({ driver, ctx }) => {
    await withinMs(driver.prepare(ctx), 10000, "prepare");
    assert.equal(await driver.start(ctx, { text: "start working", clientId: "client-1" }), "written");
    await driver.interrupt(ctx);
    const ended = await withinMs(driver.turnEnded, 10000, "the turn's end");
    assert.equal(ended.status, "failed");
    assert.match(ended.error, /abort/i);
  });
  assert.deepEqual(readFakePiState(openDir).runs[0].commands.map((command) => command.type), ["get_state", "prompt", "abort"]);
});

test("a provider error with exit 0 fails the turn with its message", async (t) => {
  await withPiDriver(t, "provider-error", { fakeOptions: { errorMessage: "401 Unauthorized: invalid API key" } }, async ({ driver, ctx, spawned }) => {
    await withinMs(driver.prepare(ctx), 10000, "prepare");
    assert.equal(await driver.start(ctx, { text: "hello", clientId: "client-1" }), "written");
    const ended = await withinMs(driver.turnEnded, 10000, "the turn's end");
    assert.deepEqual(ended, { status: "failed", text: "", json: null, error: "401 Unauthorized: invalid API key" });
    assert.equal((await withinMs(spawned.exited, 10000, "Pi's exit")).code, 0);
  });
});

test("a schema job whose reply is prose fails, and one with an object answers", async (t) => {
  const outputSchema = { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"] };
  await withPiDriver(t, "bad-json", { request: { outputSchema } }, async ({ driver, ctx }) => {
    const additions = driver.additions(ctx);
    assert.equal(additions.length, 1);
    assert.match(additions[0], /only a JSON object/);
    assert.ok(additions[0].endsWith(JSON.stringify(outputSchema)), additions[0]);
    await withinMs(driver.prepare(ctx), 10000, "prepare");
    assert.equal(await driver.start(ctx, { text: "review", clientId: "client-1" }), "written");
    const ended = await withinMs(driver.turnEnded, 10000, "the turn's end");
    assert.equal(ended.status, "failed");
    assert.equal(ended.error, "Pi returned no structured output.");
    assert.equal(ended.json, null);
  });
  await withPiDriver(t, "ok", { request: { outputSchema }, fakeOptions: { reply: 'Here it is: {"verdict":"ok"} done' } }, async ({ driver, ctx }) => {
    await withinMs(driver.prepare(ctx), 10000, "prepare");
    await driver.start(ctx, { text: "review", clientId: "client-1" });
    const ended = await withinMs(driver.turnEnded, 10000, "the turn's end");
    assert.equal(ended.status, "answer");
    assert.deepEqual(ended.json, { verdict: "ok" });
  });
  // A review needs the review shape.
  await withPiDriver(t, "ok", { request: { review: { target: "working-tree" } }, fakeOptions: { reply: '{"verdict":"ok"}' } }, async ({ driver, ctx }) => {
    await withinMs(driver.prepare(ctx), 10000, "prepare");
    await driver.start(ctx, { text: "review", clientId: "client-1" });
    const ended = await withinMs(driver.turnEnded, 10000, "the turn's end");
    assert.equal(ended.status, "failed");
    assert.equal(ended.error, "Pi returned JSON with an unexpected review shape: Missing string `summary`.");
  });
});

test("a job with a thread resumes its session file", async (t) => {
  const sessions = makeTempDir(t);
  const sessionFile = path.join(sessions, "earlier.jsonl");
  fs.writeFileSync(sessionFile, "{}\n");
  const { dir } = await withPiDriver(t, "ok", { fields: { thread_id: sessionFile, continues: "job-0" } }, async ({ driver, ctx, seen }) => {
    const prepared = await withinMs(driver.prepare(ctx), 10000, "prepare");
    assert.equal(prepared.threadId, sessionFile);
    assert.deepEqual(seen.threads, [sessionFile]);
    // A resumed session already holds the conversation, so the body is the message alone.
    assert.equal(driver.formatBody(ctx, { kind: "message", messageText: "next", storedPrompt: "first", predecessor: { resultText: "old" } }), "next");
    const lost = { ...ctx, job: { ...ctx.job, thread_id: null } };
    const body = driver.formatBody(lost, { kind: "message", messageText: "next", storedPrompt: "first", predecessor: { resultText: "old answer" } });
    assert.equal(body, ["first", "", "Last answer recorded before the interruption:", "old answer", "", "next"].join("\n"));
  });
  const args = readFakePiState(dir).runs[0].args;
  assert.equal(args[args.indexOf("--session") + 1], sessionFile);
  assert.equal(args.includes("--session-id"), false);
});

// ---------------------------------------------------------------------------------------------
// The model companion, run as a child process against the fake Pi.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MODEL_COMPANION = path.join(ROOT, "plugins", "agent", "scripts", "model-companion.mjs");
const NEUTRAL = path.join(ROOT, "plugins", "agent", "scripts", "agent-companion.mjs");
const SECRET_MARKER = "marker-6c1f0e-not-a-real-key";
const REVIEW_REPLY = JSON.stringify({ verdict: "approve", summary: "No material issues found by the fake Pi.", target: "changes", findings: [], next_steps: [] });

// Cleanup contracts and a short grace window for the fake Pi on this platform, so that a worker
// that saw Pi exit, or stopped its tree, releases the job (and its session) at once.
const PI_RELEASE_ENV = {
  AGENT_PLUGIN_TEST_CONTRACTS: JSON.stringify(
    ["own-exit", "tree-stop", "owner-death"].map((trigger) => ({ provider: "deepseek", platform: process.platform, trigger, version: "0.0.1", windowMs: 0 }))
  ),
  AGENT_PLUGIN_GRACE_MS: "500"
};

function storeRows(repo) {
  const stateDir = resolveStateDir(repo);
  return fs.existsSync(path.join(stateDir, "store")) ? rawAll(stateDir, "SELECT * FROM jobs ORDER BY created_at, id") : [];
}

function storeRow(repo, jobId) {
  return storeRows(repo).find((row) => row.id === jobId);
}

function requestOf(row) {
  return JSON.parse(row.request_json);
}

// Stops, each only by a proved identity, the worker and Pi process recorded in every job row of
// the repository, and every fake Pi process that recorded its identity.
async function stopPiJobProcesses(repo, binDir) {
  const targets = [];
  for (const row of repo ? storeRows(repo) : []) {
    if (row.worker_pid && row.worker_start_token) {
      targets.push({ pid: row.worker_pid, startToken: row.worker_start_token });
    }
    if (row.provider_pid && row.provider_start_token) {
      targets.push({ pid: row.provider_pid, startToken: row.provider_start_token });
    }
  }
  targets.push(...(binDir ? readFakePiState(binDir).identities ?? [] : []));
  await stopOwnedProcesses(targets, { tree: true });
}

// A committed repository and a fake Pi; the processes of its jobs are stopped before the folders
// are removed, because after hooks run in the order they are registered.
function makePiRepo(t, behavior = "ok", fakeOptions = {}) {
  const ctx = { repo: null, binDir: null };
  t.after(() => stopPiJobProcesses(ctx.repo, ctx.binDir));
  ctx.binDir = makeTempDir(t);
  ctx.repo = makeTempDir(t);
  ctx.entry = installFakePi(ctx.binDir, behavior, fakeOptions).entry;
  initGitRepo(ctx.repo);
  fs.writeFileSync(path.join(ctx.repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: ctx.repo, check: true });
  run("git", ["commit", "-m", "init"], { cwd: ctx.repo, check: true });
  ctx.env = { ...process.env, ...PI_RELEASE_ENV, AGENT_PLUGIN_TEST_PI_ENTRY: ctx.entry, AGENT_PLUGIN_SESSION_ID: "session-pi", DEEPSEEK_API_KEY: SECRET_MARKER };
  return ctx;
}

// An environment in which no Pi can be found: no test entry, and a PATH of only Node's and git's
// folders.
function envWithoutPi(ctx) {
  const env = { ...ctx.env };
  delete env.AGENT_PLUGIN_TEST_PI_ENTRY;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "PATH") {
      delete env[key];
    }
  }
  const git = process.platform === "win32" ? findWindowsExecutable("git", process.env, { acceptBatch: false }) : null;
  env.PATH = [path.dirname(process.execPath), git ? path.dirname(git) : "/usr/bin"].join(path.delimiter);
  return env;
}

function companion(ctx, args, { env = ctx.env } = {}) {
  return run(process.execPath, [MODEL_COMPANION, "--as", "deepseek", ...args], { cwd: ctx.repo, env, timeout: 120000 });
}

function argValue(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? null : args[index + 1];
}

// The runs of the fake in RPC mode, leaving out its --list-models runs.
function rpcRuns(binDir) {
  return readFakePiState(binDir).runs.filter((entry) => argValue(entry.args, "--mode") === "rpc");
}

test("AC-1 a task runs through Pi", { timeout: 120000 }, async (t) => {
  const ctx = makePiRepo(t);
  const result = companion(ctx, ["task", "--write", "--json", "say", "done"]);
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.status, "completed");
  assert.equal(payload.rawOutput, "done");
  const row = storeRow(ctx.repo, payload.jobId);
  assert.equal(row.provider, "deepseek");
  assert.equal(row.title, "DeepSeek Task");
  assert.equal(requestOf(row).sandbox, "danger-full-access");
  const [piRun] = rpcRuns(ctx.binDir);
  assert.equal(argValue(piRun.args, "--model"), "deepseek/deepseek-v4-pro");
  assert.equal(argValue(piRun.args, "--tools"), "read,bash,edit,write,grep,find,ls");
  const prompt = piRun.commands.find((command) => command.type === "prompt");
  assert.match(prompt.message, /say done/);
  assert.equal(piRun.args.some((arg) => arg.includes("say done")), false, piRun.args.join(" "));
  assert.equal(result.stdout.includes(SECRET_MARKER) || result.stderr.includes(SECRET_MARKER), false);

  // The text form prints the stored result.
  const text = companion(ctx, ["task", "say", "done"]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /done/);
});

test("AC-2 read-only work gets read tools", { timeout: 120000 }, async (t) => {
  const ctx = makePiRepo(t);
  const task = companion(ctx, ["task", "--json", "look", "around"]);
  assert.equal(task.status, 0, task.stderr);
  assert.equal(requestOf(storeRow(ctx.repo, JSON.parse(task.stdout).jobId)).sandbox, "read-only");
  assert.equal(argValue(rpcRuns(ctx.binDir)[0].args, "--tools"), "read,grep,find,ls");

  const reviewed = makePiRepo(t, "ok", { reply: REVIEW_REPLY });
  fs.writeFileSync(path.join(reviewed.repo, "README.md"), "changed\n");
  const review = companion(reviewed, ["review"]);
  assert.equal(review.status, 0, review.stderr);
  assert.match(review.stdout, /^# DeepSeek Review/m);
  assert.match(review.stdout, /No material issues found by the fake Pi\./);
  const [reviewRun] = rpcRuns(reviewed.binDir);
  assert.equal(argValue(reviewRun.args, "--tools"), "read,grep,find,ls");
  const [row] = storeRows(reviewed.repo);
  assert.equal(row.kind, "review");
  assert.equal(row.title, "DeepSeek Review");
  assert.equal(requestOf(row).sandbox, "read-only");
});

test("AC-3 send steers and cancel aborts", { timeout: 120000 }, async (t) => {
  const ctx = makePiRepo(t, "open", { steerEnds: false });
  const started = companion(ctx, ["task", "--background", "--json", "start", "working"]);
  assert.equal(started.status, 0, started.stderr);
  const { jobId } = JSON.parse(started.stdout);
  await waitUntil(() => rpcRuns(ctx.binDir)[0]?.commands.some((command) => command.type === "prompt"), { timeoutMs: 30000, describe: "the prompt reaching Pi" });

  const sent = run(process.execPath, [NEUTRAL, "send", "--json", jobId, "also check the tests"], { cwd: ctx.repo, env: ctx.env, timeout: 90000 });
  assert.equal(sent.status, 0, `${sent.stdout}\n${sent.stderr}`);
  await waitUntil(() => rpcRuns(ctx.binDir)[0].commands.some((command) => command.type === "steer"), { timeoutMs: 30000, describe: "the steer reaching Pi" });

  const cancelled = run(process.execPath, [NEUTRAL, "cancel", jobId, "--json"], { cwd: ctx.repo, env: ctx.env, timeout: 90000 });
  assert.equal(cancelled.status, 0, `${cancelled.stdout}\n${cancelled.stderr}`);
  const ended = await waitUntil(
    () => {
      const row = storeRow(ctx.repo, jobId);
      return row?.end_state ? row : null;
    },
    { timeoutMs: 30000, describe: "the job ending" }
  );
  assert.equal(ended.end_state, "cancelled", JSON.stringify(ended));

  const piRun = rpcRuns(ctx.binDir)[0];
  const types = piRun.commands.map((command) => command.type);
  assert.ok(types.indexOf("steer") !== -1 && types.indexOf("abort") > types.indexOf("steer"), types.join(", "));
  assert.match(piRun.commands.find((command) => command.type === "steer").message, /also check the tests/);
  // The fake's own process, checked by its recorded id only.
  await waitUntil(() => !isProcessAlive(piRun.pid), { timeoutMs: 15000, describe: `Pi process ${piRun.pid} to exit` });
});

test("AC-4 resume continues the session", { timeout: 120000 }, async (t) => {
  const ctx = makePiRepo(t);
  const first = companion(ctx, ["task", "--json", "first"]);
  assert.equal(first.status, 0, first.stderr);
  const firstRow = storeRow(ctx.repo, JSON.parse(first.stdout).jobId);
  assert.match(firstRow.thread_id, /\.jsonl$/);

  const resumed = companion(ctx, ["task", "--json", "--resume-last", "follow", "up"]);
  assert.equal(resumed.status, 0, resumed.stderr);
  const payload = JSON.parse(resumed.stdout);
  assert.equal(payload.status, "completed");
  const successor = storeRow(ctx.repo, payload.jobId);
  assert.equal(successor.continues, firstRow.id);
  const runs = rpcRuns(ctx.binDir);
  assert.equal(runs.length, 2);
  assert.equal(argValue(runs[1].args, "--session"), firstRow.thread_id);
  assert.equal(runs[1].args.includes("--session-id"), false);

  const candidate = companion(ctx, ["task-resume-candidate", "--json"]);
  assert.equal(candidate.status, 0, candidate.stderr);
  const reply = JSON.parse(candidate.stdout);
  assert.equal(reply.available, true);
  assert.equal(reply.jobId, payload.jobId);
  assert.equal(reply.provider, "deepseek");
});

test("AC-5 missing pi, missing key, provider error", { timeout: 120000 }, async (t) => {
  const outputs = [];
  const missing = makePiRepo(t);
  const noPi = companion(missing, ["task", "hello"], { env: envWithoutPi(missing) });
  outputs.push(noPi.stdout, noPi.stderr);
  assert.equal(noPi.status, 1, noPi.stderr);
  assert.match(noPi.stderr, /npm install -g @earendil-works\/pi-coding-agent/);
  assert.deepEqual(storeRows(missing.repo), []);

  const noKey = makePiRepo(t, "no-models");
  const keyless = companion(noKey, ["task", "hello"]);
  outputs.push(keyless.stdout, keyless.stderr);
  assert.equal(keyless.status, 1, keyless.stderr);
  assert.match(keyless.stderr, /DEEPSEEK_API_KEY/);
  assert.match(keyless.stderr, /pi auth/);
  assert.deepEqual(storeRows(noKey.repo), []);
  assert.deepEqual(rpcRuns(noKey.binDir), []);

  // A bad effort is refused before any job.
  const effort = companion(noKey, ["task", "--effort", "ultra", "hello"]);
  outputs.push(effort.stdout, effort.stderr);
  assert.equal(effort.status, 1);
  assert.match(effort.stderr, /off, minimal, low, medium, high, xhigh, max/);
  assert.deepEqual(storeRows(noKey.repo), []);

  const failing = makePiRepo(t, "provider-error", { errorMessage: "401 Unauthorized: invalid API key" });
  const failed = companion(failing, ["task", "hello"]);
  outputs.push(failed.stdout, failed.stderr);
  assert.equal(failed.status, 1, failed.stderr);
  const [row] = storeRows(failing.repo);
  assert.equal(row.end_state, "failed", JSON.stringify(row));
  assert.equal(row.error, "401 Unauthorized: invalid API key");
  assert.match(failed.stdout, /401 Unauthorized: invalid API key/);
  const log = path.join(resolveStateDir(failing.repo), "store", "artifacts", `${row.id}.log`);
  outputs.push(fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "", JSON.stringify(row));

  for (const output of outputs) {
    assert.equal(String(output).includes(SECRET_MARKER), false, output);
  }
});

test("a stored writeSandbox of workspace-write still gives a Pi write job full access", { timeout: 120000 }, async (t) => {
  const ctx = makePiRepo(t);
  setConfig(ctx.repo, "writeSandbox", "workspace-write");
  assert.equal(writeSandboxFor(ctx.repo, true), "workspace-write");
  assert.equal(writeSandboxFor(ctx.repo, true, { modes: ["read-only", "danger-full-access"] }), "danger-full-access");
  assert.equal(writeSandboxFor(ctx.repo, false, { modes: ["read-only", "danger-full-access"] }), "read-only");

  const result = companion(ctx, ["task", "--write", "--json", "edit", "it"]);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /two modes/);
  const row = storeRow(ctx.repo, JSON.parse(result.stdout).jobId);
  assert.equal(requestOf(row).sandbox, "danger-full-access");
  assert.equal(argValue(rpcRuns(ctx.binDir)[0].args, "--tools"), "read,bash,edit,write,grep,find,ls");
});

test("setup --json reports ready with the fake and not ready without it", { timeout: 180000 }, async (t) => {
  const ctx = makePiRepo(t);
  const ready = companion(ctx, ["setup", "--json"]);
  assert.equal(ready.status, 0, ready.stderr);
  const report = JSON.parse(ready.stdout);
  assert.equal(report.ready, true, JSON.stringify(report));
  assert.ok(Array.isArray(report.nextSteps));
  assert.equal(fs.realpathSync(report.pi.script), fs.realpathSync(ctx.entry));
  assert.equal(report.pi.version, "1.7.0");
  assert.match(report.readiness.detail, /deepseek\/deepseek-v4-pro/);
  assert.equal(typeof report.gitBash.found, "boolean");
  assert.ok(report.notes.includes("--write on this model means full access; Pi has no sandbox."));
  assert.equal(ready.stdout.includes(SECRET_MARKER), false);

  const text = companion(ctx, ["setup"]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^# DeepSeek Setup/m);
  assert.match(text.stdout, /--write on this model means full access; Pi has no sandbox\./);

  const without = companion(ctx, ["setup", "--json"], { env: envWithoutPi(ctx) });
  assert.equal(without.status, 0, without.stderr);
  const missing = JSON.parse(without.stdout);
  assert.equal(missing.ready, false);
  assert.match(missing.nextSteps[0], /npm install -g @earendil-works\/pi-coding-agent/);

  // piPath and agentDir sit beside model and effort in the model's settings entry, and a later
  // --model keeps them.
  const agentDir = path.join(ctx.binDir, "agent");
  const stored = companion(ctx, ["setup", "--json", "--pi-path", ctx.binDir, "--agent-dir", agentDir, "--effort", "high"]);
  assert.equal(stored.status, 0, stored.stderr);
  assert.deepEqual(getConfig(ctx.repo).models.deepseek, { model: null, effort: "high", piPath: ctx.binDir, agentDir });
  const again = companion(ctx, ["setup", "--json", "--model", "deepseek-v4-flash"]);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(getConfig(ctx.repo).models.deepseek, { model: "deepseek-v4-flash", effort: null, piPath: ctx.binDir, agentDir });
  const task = companion(ctx, ["task", "--json", "hello"]);
  assert.equal(task.status, 0, task.stderr);
  const request = requestOf(storeRow(ctx.repo, JSON.parse(task.stdout).jobId));
  assert.equal(request.agentDir, agentDir);
  assert.equal(request.model, "deepseek/deepseek-v4-flash");
  assert.equal(argValue(rpcRuns(ctx.binDir)[0].args, "--agent-dir"), agentDir);

  // Setup has no write sandbox option; an explicit workspace-write is refused.
  const sandbox = companion(ctx, ["setup", "--write-sandbox", "workspace-write"]);
  assert.equal(sandbox.status, 1);
  assert.match(sandbox.stderr, /Pi has two modes, read-only and full access/);
  assert.equal(getConfig(ctx.repo).writeSandbox, undefined);
});

test("the model companion refuses a missing or unknown id", { timeout: 60000 }, async (t) => {
  const ctx = makePiRepo(t);
  for (const args of [["setup", "--json"], ["--as", "codex", "setup"], ["--as", "nope", "task", "x"], ["setup", "--as", "deepseek"]]) {
    const result = run(process.execPath, [MODEL_COMPANION, ...args], { cwd: ctx.repo, env: ctx.env, timeout: 60000 });
    assert.equal(result.status, 1, `${args.join(" ")}: ${result.stdout}`);
    assert.match(result.stderr, /deepseek/, args.join(" "));
    assert.match(result.stderr, /glm/, args.join(" "));
  }
  const viaTo = run(process.execPath, [MODEL_COMPANION, "--to", "deepseek", "setup", "--json"], { cwd: ctx.repo, env: ctx.env, timeout: 60000 });
  assert.equal(viaTo.status, 0, viaTo.stderr);
  assert.equal(JSON.parse(viaTo.stdout).ready, true);
});

test("buildSeatJob builds a read-only background task with the schema", async (t) => {
  const dir = makeTempDir(t);
  const schemaPath = path.join(dir, "seat.schema.json");
  const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };
  fs.writeFileSync(schemaPath, JSON.stringify(schema));
  const requester = { sessionId: "session-pi", leaderPid: null, leaderStartToken: null };
  const built = await buildSeatJob(getProvider("deepseek"), { model: null, prompt: "  weigh this  ", schemaPath, label: "seat-a", runId: "run-1", cwd: dir, requester });
  assert.equal(built.label, "seat-a");
  assert.ok(Array.isArray(built.warnings));
  assert.equal(built.fields.provider, "deepseek");
  assert.equal(built.fields.kind, "task");
  assert.equal(built.fields.title, "DeepSeek Task");
  assert.equal(built.fields.prompt, "weigh this");
  assert.equal(built.fields.foreground, false);
  assert.equal(built.fields.runId, "run-1");
  assert.equal(built.fields.request.sandbox, "read-only");
  assert.equal(built.fields.request.write, false);
  assert.deepEqual(built.fields.request.outputSchema, schema);
  assert.equal(built.fields.request.model, "deepseek/deepseek-v4-pro");
});

// ---------------------------------------------------------------------------------------------
// A Pi that hangs, exits mid-turn, refuses a steer or prints a credential.

const QUICK_REQUESTS = { PI_COMPANION_REQUEST_TIMEOUT_MS: "1000" };

test("a Pi that answers no command fails prepare, or the turn, within the request time limit", async (t) => {
  await withPiDriver(t, "silent", { env: QUICK_REQUESTS }, async ({ driver, ctx, spawned }) => {
    await assert.rejects(withinMs(driver.prepare(ctx), 10000, "prepare"), { message: "Pi did not report its session: Pi did not answer get_state within 1 s." });
    await stopOwnedProcess(spawned.child, { tree: true });
  });
  await withPiDriver(t, "silent-prompt", { env: QUICK_REQUESTS }, async ({ driver, ctx, spawned }) => {
    await withinMs(driver.prepare(ctx), 10000, "prepare");
    assert.equal(await withinMs(driver.start(ctx, { text: "hello", clientId: "client-1" }), 10000, "start"), "written");
    const ended = await withinMs(driver.turnEnded, 10000, "the turn's end");
    assert.deepEqual(ended, { status: "failed", text: "", json: null, error: "Pi did not answer prompt within 1 s. It was stopped.", stopRoot: true });
    await stopOwnedProcess(spawned.child, { tree: true });
  });
});

test("a job whose Pi answers nothing ends failed and its Pi is stopped", { timeout: 180000 }, async (t) => {
  for (const [behavior, error] of [
    ["silent", /^The job could not start: Pi did not report its session: Pi did not answer get_state within 1 s\.$/],
    ["silent-prompt", /^Pi did not answer prompt within 1 s\. It was stopped\.$/]
  ]) {
    const ctx = makePiRepo(t, behavior);
    const result = companion(ctx, ["task", "--json", "hello"], { env: { ...ctx.env, ...QUICK_REQUESTS } });
    assert.notEqual(result.status, 0, `${behavior}: ${result.stdout}`);
    const [row] = storeRows(ctx.repo);
    assert.equal(row.end_state, "failed", `${behavior}: ${JSON.stringify(row)}`);
    assert.match(row.error, error, behavior);
    const [piRun] = rpcRuns(ctx.binDir);
    await waitUntil(() => !isProcessAlive(piRun.pid), { timeoutMs: 15000, describe: `${behavior}: Pi process ${piRun.pid} to be stopped` });
  }
});

test("a Pi that exits mid-turn fails the turn, and its stderr line is redacted", async (t) => {
  const options = { fakeOptions: { echoVariable: "DEEPSEEK_API_KEY" }, env: { DEEPSEEK_API_KEY: SECRET_MARKER } };
  await withPiDriver(t, "exit-mid-turn", options, async ({ driver, ctx, spawned }) => {
    await withinMs(driver.prepare(ctx), 10000, "prepare");
    assert.equal(await driver.start(ctx, { text: "look around", clientId: "client-1" }), "written");
    const ended = await withinMs(driver.turnEnded, 10000, "the turn's end");
    assert.deepEqual(ended, { status: "failed", text: "", json: null, error: "Pi exited with code 1 before the turn ended: fake pi crashed with key <redacted>" });
    assert.equal((await withinMs(spawned.exited, 10000, "Pi's exit")).code, 1);
  });
});

test("error text from Pi that the driver throws or stores is redacted", async (t) => {
  const env = { DEEPSEEK_API_KEY: SECRET_MARKER };
  await withPiDriver(t, "state-error", { fakeOptions: { echoVariable: "DEEPSEEK_API_KEY" }, env }, async ({ driver, ctx }) => {
    await assert.rejects(withinMs(driver.prepare(ctx), 10000, "prepare"), { message: "Pi did not report its session: cannot open the session with key <redacted>" });
  });
  await withPiDriver(t, "provider-error", { fakeOptions: { errorMessage: `401 Unauthorized: key ${SECRET_MARKER} is invalid` }, env }, async ({ driver, ctx }) => {
    await withinMs(driver.prepare(ctx), 10000, "prepare");
    assert.equal(await driver.start(ctx, { text: "hello", clientId: "client-1" }), "written");
    const ended = await withinMs(driver.turnEnded, 10000, "the turn's end");
    assert.equal(ended.error, "401 Unauthorized: key <redacted> is invalid");
  });
});

test("a refused steer is not confirmed by a later user message", async (t) => {
  await withPiDriver(t, "open", { fakeOptions: { refuseSteers: 1 } }, async ({ driver, ctx, seen }) => {
    await withinMs(driver.prepare(ctx), 10000, "prepare");
    assert.equal(await driver.start(ctx, { text: "start working", clientId: "client-1" }), "written");
    assert.equal(await withinMs(driver.steer(ctx, { text: "check again", clientId: "client-2" }), 10000, "the refused steer"), "rejected");
    assert.equal(await withinMs(driver.steer(ctx, { text: "check again", clientId: "client-3" }), 10000, "the steer"), "accepted");
    const ended = await withinMs(driver.turnEnded, 10000, "the turn's end");
    assert.equal(ended.text, "steered: check again");
    assert.deepEqual(seen.receipts, ["client-1", "client-3"]);
  });
});

test("redactEnvValues hides the long values of credential variables", async (t) => {
  const env = { MY_API_KEY: "k-12345678", gh_token: "t-abcdefgh", Db_Password: "hunter2hunter2", OTHER_SECRET: "short", HOME_FOLDER: "C:/Users/someone" };
  assert.equal(redactEnvValues("k-12345678 t-abcdefgh hunter2hunter2 short C:/Users/someone", env), "<redacted> <redacted> <redacted> short C:/Users/someone");
  assert.equal(redactEnvValues("plain", {}), "plain");

  const dir = makeTempDir(t);
  const work = makeTempDir(t);
  const pi = findPi({ env: { AGENT_PLUGIN_TEST_PI_ENTRY: installFakePi(dir, "list-fails", { echoVariable: "DEEPSEEK_API_KEY" }).entry }, setting: null });
  const failed = piModelReady(pi, DEEPSEEK, { env: { ...process.env, DEEPSEEK_API_KEY: SECRET_MARKER }, agentDir: null, cwd: work });
  assert.equal(failed.ok, false);
  assert.equal(failed.detail, "Pi could not list its models (cannot list models with key <redacted>).");
});

test("resume, send and the task's resume options refuse a job whose Pi session file is gone", { timeout: 180000 }, async (t) => {
  const ctx = makePiRepo(t);
  const first = companion(ctx, ["task", "--json", "first"]);
  assert.equal(first.status, 0, first.stderr);
  const row = storeRow(ctx.repo, JSON.parse(first.stdout).jobId);
  assert.match(row.thread_id, /\.jsonl$/);
  fs.rmSync(row.thread_id);
  const rowsBefore = storeRows(ctx.repo).length;
  const runsBefore = rpcRuns(ctx.binDir).length;
  const neutral = (args) => run(process.execPath, [NEUTRAL, ...args], { cwd: ctx.repo, env: ctx.env, timeout: 90000 });
  const attempts = [
    ["task --resume-last", companion(ctx, ["task", "--json", "--resume-last", "more"])],
    ["task --resume-thread", companion(ctx, ["task", "--json", "--resume-thread", row.thread_id, "more"])],
    ["resume", neutral(["resume", row.id, "more"])],
    ["send", neutral(["send", row.id, "more"])]
  ];
  for (const [label, result] of attempts) {
    assert.equal(result.status, 1, `${label}: ${result.stdout}\n${result.stderr}`);
    assert.ok(result.stderr.includes(`The Pi session file ${row.thread_id} no longer exists`), `${label}: ${result.stderr}`);
  }
  assert.equal(storeRows(ctx.repo).length, rowsBefore);
  assert.equal(rpcRuns(ctx.binDir).length, runsBefore);
});

test("setup stores a relative --pi-path and --agent-dir as absolute paths", { timeout: 120000 }, async (t) => {
  const ctx = makePiRepo(t);
  const stored = companion(ctx, ["setup", "--json", "--pi-path", path.relative(ctx.repo, ctx.binDir), "--agent-dir", "agent-folder"]);
  assert.equal(stored.status, 0, stored.stderr);
  const entry = getConfig(ctx.repo).models.deepseek;
  assert.equal(path.isAbsolute(entry.piPath), true, entry.piPath);
  assert.equal(fs.realpathSync(entry.piPath), fs.realpathSync(ctx.binDir));
  assert.equal(path.isAbsolute(entry.agentDir), true, entry.agentDir);
  assert.equal(path.basename(entry.agentDir), "agent-folder");
  assert.equal(fs.realpathSync(path.dirname(entry.agentDir)), fs.realpathSync(ctx.repo));
});
