import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { StringDecoder } from "node:string_decoder";

import { getPluginDataDir } from "../../lib/host.mjs";
import { runCommand } from "../../lib/process.mjs";
import { findWindowsExecutable } from "../../lib/system-tools.mjs";

// Pi (the npm package @earendil-works/pi-coding-agent) runs as one long-lived process per job in
// RPC mode: commands go to stdin and records come back on stdout, one JSON object per line. Pi is
// started as `node <its script>`, never through its `pi.cmd` shim or a shell, so the recorded
// process id is Pi's own.

export const PI_PACKAGE = "@earendil-works/pi-coding-agent";
export const PI_THINKING_LEVELS = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export const PI_RANGE = Object.freeze({ min: "1.7.0", below: "2.0.0" });
export const PI_READ_TOOLS = "read,grep,find,ls";
export const PI_WRITE_TOOLS = "read,bash,edit,write,grep,find,ls";
// Every Pi launch leaves out the user's extensions, skills, prompt templates, context files
// (AGENTS.md, CLAUDE.md) and MCP servers, so a job sees only the plugin's prompt and tools.
export const PI_ISOLATION_FLAGS = Object.freeze(["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp"]);

const TEST_ENTRY_ENV = "AGENT_PLUGIN_TEST_PI_ENTRY";
const SCRIPT_FILE = /\.(c|m)?js$/i;
// Below the 30 s a provider check gives its companion, so the listing ends before its parent is stopped.
export const PI_LIST_MODELS_TIMEOUT_MS = 20000;

function isFile(target) {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function realPath(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

// The package.json of Pi in `folder`, or null when the folder holds no Pi package.
function readPiPackage(folder) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(folder, "package.json"), "utf8"));
    return manifest?.name === PI_PACKAGE ? manifest : null;
  } catch {
    return null;
  }
}

// The script and version of the Pi package in `folder`, from its `bin.pi` and `version`.
function fromPackage(folder) {
  const manifest = readPiPackage(folder);
  const bin = typeof manifest?.bin === "string" ? manifest.bin : manifest?.bin?.pi;
  if (typeof bin !== "string" || !bin) {
    return null;
  }
  const script = path.join(folder, bin);
  return isFile(script) ? { script, version: typeof manifest.version === "string" ? manifest.version : null } : null;
}

// The version of the Pi package that contains `script`, found by walking up from its folder.
function versionOfScript(script) {
  let folder = path.dirname(realPath(script));
  for (let depth = 0; depth < 6; depth += 1) {
    const manifest = readPiPackage(folder);
    if (manifest) {
      return typeof manifest.version === "string" ? manifest.version : null;
    }
    const parent = path.dirname(folder);
    if (parent === folder) {
      break;
    }
    folder = parent;
  }
  return null;
}

// The Pi packages an install folder can hold: npm's global folder on Windows keeps the shims
// beside `node_modules`, and a POSIX prefix keeps them in `bin` beside `lib/node_modules`.
function packagesBeside(folder) {
  const parts = PI_PACKAGE.split("/");
  return [folder, path.join(folder, "node_modules", ...parts), path.join(path.dirname(folder), "lib", "node_modules", ...parts)];
}

// Resolves a script, a shim or a folder to Pi's script. A `.js`/`.mjs`/`.cjs` file is the script;
// a shim is followed through links (an npm link on POSIX points at the script) and otherwise
// resolved from its folder; a folder is a Pi package or a folder that holds one.
function resolveTarget(target) {
  const resolved = path.resolve(target);
  if (isDirectory(resolved)) {
    for (const folder of packagesBeside(resolved)) {
      const found = fromPackage(folder);
      if (found) {
        return found;
      }
    }
    return null;
  }
  if (!isFile(resolved)) {
    return null;
  }
  if (SCRIPT_FILE.test(resolved)) {
    return { script: resolved, version: versionOfScript(resolved) };
  }
  const linked = realPath(resolved);
  if (linked !== resolved && SCRIPT_FILE.test(linked)) {
    return { script: linked, version: versionOfScript(linked) };
  }
  for (const folder of packagesBeside(path.dirname(resolved)).slice(1)) {
    const found = fromPackage(folder);
    if (found) {
      return found;
    }
  }
  return null;
}

// Pi's script from the first `pi` command on PATH that resolves to one: `pi.cmd` (or another
// PATHEXT form) on Windows, a file named `pi` elsewhere. A `pi` that leads to no Pi script, such
// as a standalone executable, is passed over for the next folder.
function piOnPath(env) {
  let found = null;
  const resolves = (candidate) => {
    found = isFile(candidate) ? resolveTarget(candidate) : null;
    return found !== null;
  };
  if (process.platform === "win32") {
    return findWindowsExecutable("pi", env, { fileExists: resolves }) ? found : null;
  }
  for (const folder of String(env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    if (resolves(path.join(folder, "pi"))) {
      return found;
    }
  }
  return null;
}

/**
 * Finds Pi's script: the test-only entry variable first, then the `piPath` setting (a script, a
 * shim or a folder), then the first `pi` on PATH that resolves to a Pi script. A `piPath` that does
 * not lead to Pi is not passed over for another copy. Returns `{ script, version }`, version null
 * when it cannot be read, or null when Pi is not found.
 */
export function findPi({ env = process.env, setting = null } = {}) {
  const testEntry = env?.[TEST_ENTRY_ENV];
  if (testEntry) {
    const script = path.resolve(testEntry);
    return { script, version: versionOfScript(script) };
  }
  if (setting != null && String(setting).trim()) {
    return resolveTarget(String(setting).trim());
  }
  return piOnPath(env ?? {});
}

function versionParts(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? "").trim());
  return match ? match.slice(1, 4).map(Number) : null;
}

function compareVersions(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) {
      return left[index] < right[index] ? -1 : 1;
    }
  }
  return 0;
}

const RANGE_TEXT = `>=${PI_RANGE.min} <${PI_RANGE.below}`;

/** One warning line when `version` is outside the tested range or unreadable; null inside it. */
export function piVersionWarning(version) {
  const parts = versionParts(version);
  if (!parts) {
    return `Pi's version could not be read; the tested range is ${RANGE_TEXT}.`;
  }
  if (compareVersions(parts, versionParts(PI_RANGE.min)) >= 0 && compareVersions(parts, versionParts(PI_RANGE.below)) < 0) {
    return null;
  }
  return `Pi ${String(version).trim()} is outside the tested range ${RANGE_TEXT}; it may not behave as this plugin expects.`;
}

/**
 * The message for a missing Pi when model `id` would run: the install command, then the model's
 * own setup command when it has one (`setupCommand`, a built-in model's), else "try again".
 */
export function piInstallMessage(id, { setupCommand = null } = {}) {
  const install = "Install it with `npm install -g @earendil-works/pi-coding-agent`";
  return setupCommand ? `Pi was not found. ${install}, then run \`${setupCommand}\`.` : `Pi was not found, so model ${id} cannot run. ${install}, then try again.`;
}

const CREDENTIAL_NAME = /KEY|TOKEN|SECRET|PASSWORD/i;
const MIN_REDACTED_LENGTH = 8;

/**
 * `text` with every value of a variable of `env` whose name contains KEY, TOKEN, SECRET or
 * PASSWORD (in any case) and whose value is at least 8 characters long replaced by `<redacted>`.
 */
export function redactEnvValues(text, env = process.env) {
  let result = String(text ?? "");
  const values = Object.entries(env ?? {})
    .filter(([name, value]) => CREDENTIAL_NAME.test(name) && typeof value === "string" && value.length >= MIN_REDACTED_LENGTH)
    .map(([, value]) => value)
    .sort((left, right) => right.length - left.length);
  for (const value of values) {
    result = result.split(value).join("<redacted>");
  }
  return result;
}

// The provider and model id of a `provider/model` name; provider null when there is no `/`.
function splitModel(model) {
  const name = String(model ?? "").trim();
  const slash = name.indexOf("/");
  return slash === -1 ? { provider: null, id: name } : { provider: name.slice(0, slash), id: name.slice(slash + 1) };
}

/**
 * Checks that Pi can run `entry.model`: runs `node <script> --list-models <provider>` and looks
 * for the model in the table Pi prints. Pi lists a provider's models only when it has a key or a
 * login for that provider, so a missing model names `entry.keyVariable` and `pi auth`. The
 * environment is passed to Pi unchanged and never printed. Returns `{ ok, detail }`.
 */
export function piModelReady(pi, entry, { env = process.env, agentDir = null, cwd = process.cwd() } = {}) {
  const { provider, id } = splitModel(entry.model);
  const args = [pi.script, ...(agentDir ? ["--agent-dir", agentDir] : []), ...PI_ISOLATION_FLAGS, "--list-models", provider ?? id];
  const result = runCommand(process.execPath, args, { shell: false, env, cwd, timeout: PI_LIST_MODELS_TIMEOUT_MS });
  if (result.error || result.status !== 0) {
    const reason = redactEnvValues(String(result.error?.message || result.stderr || result.stdout || "").trim().split(/\r?\n/)[0], env);
    return { ok: false, detail: `Pi could not list its models (${reason || `exit ${result.status}`}).` };
  }
  const listed = String(result.stdout)
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .some(([rowProvider, rowModel]) => rowModel === id && (provider === null || rowProvider === provider));
  if (listed) {
    return { ok: true, detail: `Pi lists ${entry.model}.` };
  }
  const key = entry.keyVariable ? `Set ${entry.keyVariable}` : `Set the API key variable of provider ${provider ?? id}`;
  return { ok: false, detail: `Pi does not list ${entry.model}. ${key} or sign in with \`pi auth\`, then try again.` };
}

/**
 * The arguments of one Pi launch, after the script. A new job passes `sessionId`; a continued
 * job passes `sessionFile`, which wins when both are given. The tool list follows `write`.
 */
export function buildPiArgs({ model, effort = null, sessionDir, agentDir = null, sessionId = null, sessionFile = null, write = false }) {
  if (!sessionFile && !sessionId) {
    throw new Error("A Pi launch needs a session id or a session file.");
  }
  return [
    "--mode",
    "rpc",
    "--model",
    model,
    ...(effort ? ["--thinking", effort] : []),
    "--session-dir",
    sessionDir,
    ...(agentDir ? ["--agent-dir", agentDir] : []),
    ...(sessionFile ? ["--session", sessionFile] : ["--session-id", sessionId]),
    "--tools",
    write ? PI_WRITE_TOOLS : PI_READ_TOOLS,
    ...PI_ISOLATION_FLAGS
  ];
}

/**
 * Splits Pi's stdout into records on LF only, as Pi's framing requires: U+2028 and U+2029 are
 * valid inside a JSON string and are not line ends, so `readline` cannot be used. A CR before the
 * LF is removed and empty lines are skipped. `push(chunk)` takes a Buffer or a string, and a
 * character split across Buffers is joined; `end()` passes on a last line without an LF.
 */
export function createLineSplitter(onLine) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  const emit = (line) => {
    const text = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (text.trim()) {
      onLine(text);
    }
  };
  return {
    push(chunk) {
      pending += typeof chunk === "string" ? chunk : decoder.write(chunk);
      let index;
      while ((index = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, index);
        pending = pending.slice(index + 1);
        emit(line);
      }
    },
    end() {
      pending += decoder.end();
      const rest = pending;
      pending = "";
      emit(rest);
    }
  };
}

// The text of a message: its string content, or its text blocks joined.
function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") {
    return content;
  }
  return Array.isArray(content) ? content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join("") : "";
}

function tokens(value) {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** The failure of a turn whose records hold no assistant text and no error of their own. */
export const PI_NO_ANSWER_MESSAGE = "Pi ended the turn without an answer.";
const NO_ANSWER_MESSAGE = PI_NO_ANSWER_MESSAGE;
const ERROR_STOP_MESSAGE = "Pi ended the turn with an error.";

// The events of one Pi record. Types: `response` (a command's answer), `user-message` (a user
// message started: a prompt or a steer reached Pi), `assistant-end` (a completed assistant
// message), `settled` (Pi will not continue on its own), `error` (an `error` record, or
// `auto_retry_end` with `success: false`) and `other`.
function parseRecord(record) {
  switch (record?.type) {
    case "response":
      return {
        type: "response",
        id: record.id ?? null,
        command: record.command ?? null,
        success: record.success === true,
        data: record.data ?? null,
        error: record.error ?? null
      };
    case "message_start":
      return record.message?.role === "user" ? { type: "user-message", text: messageText(record.message) } : { type: "other", recordType: record.type };
    case "message_end":
      if (record.message?.role !== "assistant") {
        return { type: "other", recordType: record.type };
      }
      return {
        type: "assistant-end",
        text: messageText(record.message).trim(),
        stopReason: record.message.stopReason ?? null,
        error: typeof record.message.errorMessage === "string" ? record.message.errorMessage : null,
        usage: record.message.usage ?? null
      };
    case "agent_settled":
      return { type: "settled", aborted: record.aborted === true };
    case "auto_retry_end":
      return record.success === false
        ? { type: "error", message: String(record.finalError ?? record.errorMessage ?? "Pi gave up retrying the model request.") }
        : { type: "other", recordType: record.type };
    case "error":
      return { type: "error", message: String(record.error?.message ?? record.error ?? record.message ?? record.errorMessage ?? "Pi reported an error.") };
    default:
      return { type: "other", recordType: record?.type ?? null };
  }
}

/**
 * Collects the records of one Pi turn. `push(record)` takes a parsed record or one stdout line
 * and returns its events (a line that is not JSON is one `other` event with `raw`). `outcome()`
 * decides the turn: `failed` with the record's message when the turn held an `error` record or
 * an `auto_retry_end` with `success: false`, or when the last assistant message stopped with
 * `error`; `aborted` when it stopped with `aborted` or Pi settled as aborted; otherwise `answer`
 * with the last assistant text, or `failed` when there is none. Pi's exit code plays no part.
 * Usage sums the turn's assistant messages, null without one. `reset()` starts a new turn.
 */
export function createPiEventAdapter() {
  let firstError = null;
  let last = null;
  let settledAborted = false;
  let usage = null;
  return {
    push(input) {
      let record = input;
      if (typeof input === "string") {
        try {
          record = JSON.parse(input);
        } catch {
          return [{ type: "other", raw: input }];
        }
      }
      const event = parseRecord(record);
      if (event.type === "error" && firstError === null) {
        firstError = event.message;
      } else if (event.type === "assistant-end") {
        last = event;
        const counts = event.usage ?? {};
        usage = {
          input: (usage?.input ?? 0) + tokens(counts.input),
          output: (usage?.output ?? 0) + tokens(counts.output),
          cacheRead: (usage?.cacheRead ?? 0) + tokens(counts.cacheRead),
          cacheWrite: (usage?.cacheWrite ?? 0) + tokens(counts.cacheWrite)
        };
      } else if (event.type === "settled" && event.aborted) {
        settledAborted = true;
      }
      return [event];
    },
    outcome() {
      const text = last?.text ?? "";
      if (firstError !== null) {
        return { status: "failed", text, error: firstError, usage };
      }
      if (last?.stopReason === "error") {
        return { status: "failed", text, error: last.error || ERROR_STOP_MESSAGE, usage };
      }
      if (last?.stopReason === "aborted" || settledAborted) {
        return { status: "aborted", text, error: null, usage };
      }
      if (!text) {
        return { status: "failed", text, error: NO_ANSWER_MESSAGE, usage };
      }
      return { status: "answer", text, error: null, usage };
    },
    reset() {
      firstError = null;
      last = null;
      settledAborted = false;
      usage = null;
    }
  };
}

function normalizeEffort(effort) {
  if (effort == null || !String(effort).trim()) {
    return null;
  }
  const level = String(effort).trim().toLowerCase();
  if (!PI_THINKING_LEVELS.includes(level)) {
    throw new Error(`Pi does not support thinking level "${effort}". Use one of: ${PI_THINKING_LEVELS.join(", ")}.`);
  }
  return level;
}

/**
 * The model catalog of a Pi model entry. A model named without a provider gets the entry's
 * provider (`deepseek-v4-flash` becomes `deepseek/deepseek-v4-flash`); the default is the entry's
 * model; an effort is one of Pi's thinking levels.
 */
export function piModelCatalog(entry) {
  const { provider } = splitModel(entry.model);
  return Object.freeze({
    async resolveExplicit(value) {
      const name = value == null || !String(value).trim() ? null : String(value).trim();
      const model = name && !name.includes("/") && provider ? `${provider}/${name}` : name;
      return { model, defaultEffort: null, efforts: null };
    },

    async resolveDefault() {
      return { model: entry.model, source: "catalog-default", defaultEffort: null, efforts: null, warning: null };
    },

    checkEffort(effort) {
      return normalizeEffort(effort);
    }
  });
}

// The folder used when no plugin data folder is set, per user as the state folder's fallback.
const FALLBACK_DATA_DIR = path.join(os.tmpdir(), typeof process.getuid === "function" ? `agent-plugin-${process.getuid()}` : "agent-plugin");

/** The folder Pi keeps the plugin's sessions in: `<plugin data>/pi-sessions`. */
export function piSessionDir() {
  return path.join(getPluginDataDir() ?? FALLBACK_DATA_DIR, "pi-sessions");
}
