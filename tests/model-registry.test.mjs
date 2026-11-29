import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { installFakePi, readFakePiState } from "./fake-pi-fixture.mjs";
import { initGitRepo, makeTempDir, run, stopOwnedProcesses } from "./helpers.mjs";
import { rawAll } from "./store-fixtures.mjs";
import { createJob, resolveStateDir } from "../plugins/agent/scripts/lib/state.mjs";
import { openStore } from "../plugins/agent/scripts/lib/store.mjs";
import { getProvider, listProviders, resetProviders } from "../plugins/agent/scripts/lib/providers.mjs";
import { renderStoreJobStatus, renderStoreResult, renderStoreStatus } from "../plugins/agent/scripts/lib/render.mjs";
import {
  addUserModel,
  BUILT_IN_MODELS,
  listModels,
  modelsFile,
  readUserModels,
  removeUserModel,
  validateEntry
} from "../plugins/agent/scripts/models/registry.mjs";

const KIMI = { id: "kimi", label: "Kimi", harness: "pi", model: "moonshot/kimi-k3", keyVariable: "MOONSHOT_API_KEY", launcher: null, configDir: null };

// Writes the user entries file of the test's data folder and removes it when the test ends.
function writeModelsFile(t, text) {
  const file = modelsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
  resetProviders();
  t.after(() => {
    fs.rmSync(file, { force: true });
    resetProviders();
  });
  return file;
}

test("built-in and user entries make providers", (t) => {
  writeModelsFile(t, JSON.stringify({ version: 1, models: [KIMI] }));
  assert.deepEqual(
    listProviders().map((provider) => provider.id),
    ["codex", "agy", "deepseek", "glm", "kimi"]
  );
  assert.deepEqual(getProvider("kimi").companionArgs, ["--as", "kimi"]);
  assert.equal(getProvider("kimi").harness, "pi");
  assert.equal(getProvider("kimi").label, "Kimi");
  assert.deepEqual(getProvider("kimi").identities, ["Kimi", "kimi", "moonshot/kimi-k3", "kimi-k3"]);
  assert.equal(getProvider("kimi").capabilities.history, false);
  assert.equal(getProvider("kimi").resumeCommand("C:\\s\\a.jsonl"), "pi --session C:\\s\\a.jsonl");
  assert.equal(getProvider("kimi").setupCommand, null);
  assert.equal(getProvider("deepseek").setupCommand, "/agent:deepseek-setup");
  assert.deepEqual(getProvider("codex").companionArgs, []);
  assert.deepEqual(getProvider("agy").companionArgs, []);
});

test("an unreadable entries file keeps the built-ins", (t) => {
  const file = writeModelsFile(t, "{ not json");
  const read = readUserModels();
  assert.equal(typeof read.error, "string");
  assert.equal(read.file, file);
  assert.deepEqual(read.entries, []);
  assert.deepEqual(
    listProviders().map((provider) => provider.id),
    ["codex", "agy", "deepseek", "glm"]
  );
  assert.throws(() => addUserModel(KIMI), /cannot be read/);
  assert.equal(fs.readFileSync(file, "utf8"), "{ not json");
});

test("validateEntry names the field", () => {
  const taken = BUILT_IN_MODELS.map((entry) => entry.id);
  const cases = [
    [{ ...KIMI, id: "Kimi" }, /^id: /],
    [{ ...KIMI, id: "codex" }, /^id: "codex" is reserved/],
    [{ ...KIMI, id: "deepseek" }, /^id: "deepseek" is already registered/],
    [{ ...KIMI, id: "a".repeat(25) }, /^id: /],
    [{ ...KIMI, harness: "claude-code" }, /^harness: "claude-code"/],
    [{ ...KIMI, launcher: ["node", "x.js"] }, /^launcher: /],
    [{ ...KIMI, family: "claude" }, /^family: "claude"/]
  ];
  for (const [entry, pattern] of cases) {
    assert.match(validateEntry(entry, taken) ?? "", pattern, JSON.stringify(entry));
  }
  assert.equal(validateEntry(KIMI, taken), null);
});

test("adding and removing a user entry rewrites the file and the provider list", (t) => {
  const file = modelsFile();
  t.after(() => {
    fs.rmSync(file, { force: true });
    resetProviders();
  });
  const added = addUserModel({ id: "kimi", harness: "pi", model: "moonshot/kimi-k3" });
  assert.equal(added.family, "kimi");
  assert.equal(added.label, "kimi");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).version, 1);
  assert.deepEqual(listModels().map((entry) => entry.id), ["deepseek", "glm", "kimi"]);
  assert.throws(() => addUserModel({ id: "kimi", harness: "pi", model: "x/y" }), /id: "kimi" is already registered/);
  resetProviders();
  assert.ok(listProviders().some((provider) => provider.id === "kimi"));
  assert.throws(() => removeUserModel("glm"), /built-in/);
  assert.equal(removeUserModel("kimi"), true);
  assert.equal(removeUserModel("kimi"), false);
  resetProviders();
  assert.equal(listProviders().some((provider) => provider.id === "kimi"), false);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith(".tmp")), []);
});

test("a job of a model that is no longer registered renders under its stored id", () => {
  const view = {
    id: "task-gone",
    provider: "kimi",
    label: null,
    state: "completed",
    chainId: "task-gone",
    chainPosition: 1,
    isTip: true,
    successorId: null,
    pendingMessages: 0,
    unreadEvents: 0,
    request: {},
    row: { kind: "task", title: "Old job", result_text: "done", thread_id: null }
  };
  const status = renderStoreJobStatus(view);
  assert.match(status, /^Agent: kimi$/m);
  assert.match(status, /^model no longer registered$/m);
  assert.match(renderStoreStatus([view]), /- task-gone: model no longer registered/);
  assert.match(renderStoreResult(view), /^model no longer registered$/m);
  assert.doesNotMatch(renderStoreJobStatus({ ...view, provider: "codex" }), /no longer registered/);
});

test("a job's recorded version warning shows in its result and status notes", () => {
  const warning = "Pi 2.1.0 is outside the tested range >=1.7.0 <2.0.0; it may not behave as this plugin expects.";
  const view = {
    id: "task-warned",
    provider: "deepseek",
    label: null,
    state: "completed",
    chainId: "task-warned",
    chainPosition: 1,
    isTip: true,
    successorId: null,
    pendingMessages: 0,
    unreadEvents: 0,
    request: { versionWarning: warning },
    row: { kind: "task", title: "Warned job", result_text: "done", thread_id: null }
  };
  assert.equal(renderStoreResult(view).split("\n").filter((line) => line === warning).length, 1);
  assert.equal(renderStoreJobStatus(view).split("\n").filter((line) => line === warning).length, 1);
  for (const request of [{}, { versionWarning: null }, { versionWarning: "  " }]) {
    assert.doesNotMatch(renderStoreResult({ ...view, request }), /tested range/);
  }
});

test("cancel of a queued job of a removed model names it by its stored id", { timeout: 120000 }, (t) => {
  const repo = makeTempDir(t);
  const stateDir = resolveStateDir(repo);
  const store = openStore(stateDir);
  let jobId;
  try {
    jobId = createJob(store, {
      provider: "gone-model",
      kind: "task",
      title: "Gone Task",
      prompt: "p",
      request: { cwd: repo },
      cwd: repo,
      requester: { sessionId: null, leaderPid: null, leaderStartToken: null }
    }).jobId;
  } finally {
    store.close();
  }
  const cancelled = run(process.execPath, [NEUTRAL, "cancel", jobId], { cwd: repo, env: process.env, timeout: 90000 });
  assert.equal(cancelled.status, 0, `${cancelled.stdout}\n${cancelled.stderr}`);
  assert.match(cancelled.stdout, new RegExp(`^Job ${jobId} was cancelled\\.$`, "m"));
});

// ---------------------------------------------------------------------------------------------
// The model command, and the jobs of a model, run as child processes against the fake Pi.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NEUTRAL = path.join(ROOT, "plugins", "agent", "scripts", "agent-companion.mjs");
const MODEL_COMPANION = path.join(ROOT, "plugins", "agent", "scripts", "model-companion.mjs");
const KIMI_MODEL = "kimi-coding/k2";

// Cleanup contracts and a short grace window for the fake Pi, so that a worker that saw Pi exit
// releases the job at once.
function releaseEnv(provider) {
  return {
    AGENT_PLUGIN_TEST_CONTRACTS: JSON.stringify(
      ["own-exit", "tree-stop", "owner-death"].map((trigger) => ({ provider, platform: process.platform, trigger, version: "0.0.1", windowMs: 0 }))
    ),
    AGENT_PLUGIN_GRACE_MS: "500"
  };
}

function storeRows(repo) {
  const stateDir = resolveStateDir(repo);
  return fs.existsSync(path.join(stateDir, "store")) ? rawAll(stateDir, "SELECT * FROM jobs ORDER BY created_at, id") : [];
}

// Stops, each only by a proved identity, the worker and Pi process of every job row of the
// repository, and every fake Pi process that recorded its identity.
async function stopJobProcesses(repo, binDir) {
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

// A committed repository, a fake Pi that lists the kimi model, and an empty user entries file;
// the entries file is removed and the job processes stopped when the test ends.
function makeModelRepo(t) {
  const ctx = { repo: null, binDir: null };
  t.after(() => stopJobProcesses(ctx.repo, ctx.binDir));
  ctx.file = writeModelsFile(t, JSON.stringify({ version: 1, models: [] }));
  ctx.binDir = makeTempDir(t);
  ctx.repo = makeTempDir(t);
  ctx.entry = installFakePi(ctx.binDir, "ok", { models: ["deepseek/deepseek-v4-pro", "zai/glm-5.3", KIMI_MODEL] }).entry;
  initGitRepo(ctx.repo);
  fs.writeFileSync(path.join(ctx.repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: ctx.repo, check: true });
  run("git", ["commit", "-m", "init"], { cwd: ctx.repo, check: true });
  ctx.env = { ...process.env, ...releaseEnv("kimi"), AGENT_PLUGIN_TEST_PI_ENTRY: ctx.entry, AGENT_PLUGIN_SESSION_ID: "session-models" };
  return ctx;
}

function neutral(ctx, args) {
  return run(process.execPath, [NEUTRAL, ...args], { cwd: ctx.repo, env: ctx.env, timeout: 120000 });
}

function asModel(ctx, id, args) {
  return run(process.execPath, [MODEL_COMPANION, "--as", id, ...args], { cwd: ctx.repo, env: ctx.env, timeout: 120000 });
}

function rpcRuns(binDir) {
  return readFakePiState(binDir).runs.filter((entry) => entry.args[entry.args.indexOf("--mode") + 1] === "rpc");
}

function addKimi(ctx) {
  const added = neutral(ctx, ["model", "add", "kimi", "--harness", "pi", "--model", KIMI_MODEL, "--label", "Kimi"]);
  assert.equal(added.status, 0, `${added.stdout}\n${added.stderr}`);
  return added;
}

test("AC-6 a model is added, listed, used and removed", { timeout: 180000 }, async (t) => {
  const ctx = makeModelRepo(t);
  const added = addKimi(ctx);
  assert.match(added.stdout, /kimi/);

  const listed = neutral(ctx, ["model", "list", "--json"]);
  assert.equal(listed.status, 0, listed.stderr);
  const report = JSON.parse(listed.stdout);
  assert.equal(report.file, ctx.file);
  assert.equal(report.error, null);
  assert.deepEqual(
    report.models.map((entry) => [entry.id, entry.source]),
    [
      ["deepseek", "built-in"],
      ["glm", "built-in"],
      ["kimi", "user"]
    ]
  );
  const kimi = report.models.find((entry) => entry.id === "kimi");
  assert.deepEqual(
    { label: kimi.label, family: kimi.family, harness: kimi.harness, model: kimi.model },
    { label: "Kimi", family: "kimi", harness: "pi", model: KIMI_MODEL }
  );

  const text = neutral(ctx, ["model", "list"]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^\| kimi \| Kimi \| kimi \| pi \| kimi-coding\/k2 \| user \|$/m);
  assert.match(text.stdout, /^\| deepseek \| DeepSeek \| deepseek \| pi \| deepseek\/deepseek-v4-pro \| built-in \|$/m);

  const task = asModel(ctx, "kimi", ["task", "--json", "say", "done"]);
  assert.equal(task.status, 0, `${task.stdout}\n${task.stderr}`);
  const payload = JSON.parse(task.stdout);
  assert.equal(payload.rawOutput, "done");
  assert.equal(storeRows(ctx.repo).find((row) => row.id === payload.jobId).provider, "kimi");
  const [piRun] = rpcRuns(ctx.binDir);
  assert.equal(piRun.args[piRun.args.indexOf("--model") + 1], KIMI_MODEL);

  const removed = neutral(ctx, ["model", "remove", "kimi"]);
  assert.equal(removed.status, 0, `${removed.stdout}\n${removed.stderr}`);
  assert.deepEqual(JSON.parse(fs.readFileSync(ctx.file, "utf8")).models, []);
  const again = neutral(ctx, ["model", "remove", "kimi"]);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /kimi/);
  const builtIn = neutral(ctx, ["model", "remove", "deepseek"]);
  assert.equal(builtIn.status, 1);
  assert.match(builtIn.stderr, /built-in/);

  const refused = asModel(ctx, "kimi", ["task", "say", "done"]);
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /deepseek/);
  assert.match(refused.stderr, /glm/);
});

test("AC-13 a job of a removed model stays readable", { timeout: 180000 }, async (t) => {
  const ctx = makeModelRepo(t);
  addKimi(ctx);
  const task = asModel(ctx, "kimi", ["task", "--json", "say", "done"]);
  assert.equal(task.status, 0, `${task.stdout}\n${task.stderr}`);
  const { jobId } = JSON.parse(task.stdout);
  const removed = neutral(ctx, ["model", "remove", "kimi"]);
  assert.equal(removed.status, 0, removed.stderr);

  const outputs = [];
  const status = neutral(ctx, ["status"]);
  outputs.push(status.stdout, status.stderr);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /model no longer registered/);
  assert.ok(status.stdout.includes(jobId), status.stdout);

  const result = neutral(ctx, ["result", jobId]);
  outputs.push(result.stdout, result.stderr);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /model no longer registered/);

  const rowsBefore = storeRows(ctx.repo).length;
  const resumed = neutral(ctx, ["resume", jobId, "more"]);
  outputs.push(resumed.stdout, resumed.stderr);
  assert.equal(resumed.status, 1, resumed.stdout);
  assert.match(resumed.stderr, /^Model "kimi" is no longer registered\.$/m);

  const sent = neutral(ctx, ["send", jobId, "more"]);
  outputs.push(sent.stdout, sent.stderr);
  assert.equal(sent.status, 1, sent.stdout);
  assert.match(sent.stderr, /^Model "kimi" is no longer registered\.$/m);
  assert.equal(storeRows(ctx.repo).length, rowsBefore);

  for (const output of outputs) {
    assert.doesNotMatch(String(output), /Unknown agent provider/);
  }
});

test("add refuses the reserved and built-in ids and an upper-case id, and leaves the file as it was", { timeout: 120000 }, (t) => {
  const repo = makeTempDir(t);
  const original = `${JSON.stringify({ version: 1, models: [{ ...KIMI }] }, null, 2)}\n`;
  const file = writeModelsFile(t, original);
  const cases = [
    ["claude", /id: "claude" is reserved/],
    ["codex", /id: "codex" is reserved/],
    ["agy", /id: "agy" is reserved/],
    ["deepseek", /id: "deepseek" is already registered/],
    ["glm", /id: "glm" is already registered/],
    ["kimi", /id: "kimi" is already registered/],
    ["Moon", /^Cannot add the model: id: /m]
  ];
  for (const [id, pattern] of cases) {
    const result = run(process.execPath, [NEUTRAL, "model", "add", id, "--harness", "pi", "--model", "moonshot/m1"], { cwd: repo, env: process.env, timeout: 60000 });
    assert.equal(result.status, 1, `${id}: ${result.stdout}`);
    assert.match(result.stderr, pattern, id);
    assert.equal(fs.readFileSync(file, "utf8"), original, id);
  }
  const noHarness = run(process.execPath, [NEUTRAL, "model", "add", "moon", "--model", "moonshot/m1"], { cwd: repo, env: process.env, timeout: 60000 });
  assert.equal(noHarness.status, 1);
  assert.match(noHarness.stderr, /harness/);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith(".tmp")), []);
});

test("model list prints the entries file and its error when it is unreadable", { timeout: 60000 }, (t) => {
  const repo = makeTempDir(t);
  const file = writeModelsFile(t, "{ not json");
  const text = run(process.execPath, [NEUTRAL, "model", "list"], { cwd: repo, env: process.env, timeout: 60000 });
  assert.equal(text.status, 0, text.stderr);
  assert.ok(text.stdout.includes(file), text.stdout);
  assert.match(text.stdout, /^\| glm \| GLM \| glm \| pi \| zai\/glm-5\.3 \| built-in \|$/m);
  assert.match(text.stdout, /JSON/);
  const json = JSON.parse(run(process.execPath, [NEUTRAL, "model", "list", "--json"], { cwd: repo, env: process.env, timeout: 60000 }).stdout);
  assert.equal(json.file, file);
  assert.equal(typeof json.error, "string");
  assert.deepEqual(json.models.map((entry) => entry.id), ["deepseek", "glm"]);
});
