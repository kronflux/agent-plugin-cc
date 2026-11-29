import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PROCESS_LIB = pathToFileURL(path.join(import.meta.dirname, "..", "plugins", "agent", "scripts", "lib", "process.mjs")).href;

const PACKAGE_NAME = "@earendil-works/pi-coding-agent";
const DEFAULT_MODELS = ["deepseek/deepseek-v4-pro", "deepseek/deepseek-v4-flash", "zai/glm-5.3"];

// A stand-in for the Pi coding agent (@earendil-works/pi-coding-agent 1.7.0), laid out as npm
// installs it globally: `<dir>/node_modules/@earendil-works/pi-coding-agent` with a package.json
// whose `bin.pi` is `dist/bundle/cli.js`, and a `pi.cmd` shim in `<dir>` on Windows (a `pi` link to
// the script elsewhere). The script is the fake itself.
//
// It records every run in pi-state.json in `<dir>`: its arguments, its process id, every RPC
// command it read (`commands`) and whether its input closed (`stdinClosed`); `pids` lists the
// process id of every run.
//
// `--version` prints `options.version` (default 1.7.0). `--list-models <search>` prints Pi's
// table (header `provider  model  context  max-out  thinking  images`) of the listed
// `options.models` (`provider/id` strings) whose `provider id` holds the search word, or Pi's
// "No models available" message for the behaviour `no-models`; both exit 0, as Pi does.
//
// With `--mode rpc` it reads commands split on LF only and writes Pi's records:
// - `get_state` answers with the session file: the `--session` value, else a file named for the
//   `--session-id` value in the `--session-dir` folder, which is created with one header line.
// - `prompt` answers `{ disposition: "started" }`, then agent_start, turn_start, the user message
//   (message_start and message_end), the assistant message (message_start, a text_delta
//   message_update, message_end with `options.reply` (default `done`), usage and stopReason
//   `stop`), turn_end, agent_end and agent_settled. A prompt while a turn runs without
//   `streamingBehavior` is refused, as Pi refuses it.
// - `steer` answers `{ disposition: "queued" }`; `abort` answers once the turn has settled.
// - Closing stdin ends the process with code 0.
//
// Behaviours other than "ok":
// - "open": the turn stays open after the first text delta. A `steer` ends the open assistant
//   message, delivers the steer text as a user message and answers `steered: <text>`; an `abort`
//   ends the assistant message with stopReason `aborted` and settles with `aborted: true`. With
//   `steerEnds: false` a steer delivers its user message and the turn stays open.
// - "provider-error": the assistant message ends with stopReason `error` and errorMessage
//   `options.errorMessage` (Pi has no separate error record in RPC mode; a provider failure is
//   this message), the turn settles, and the process exits with code 0.
// - "retry-error": an assistant error message, auto_retry_start, a second error message, then
//   auto_retry_end with `success: false` and `finalError`, then settles.
// - "no-models": `--list-models` lists nothing.
// - "bad-json": the reply is prose with no JSON object.
// - "u2028": the reply holds U+2028 inside its text, written raw in the JSON line.
// - "silent": answers no command and stays alive after its input ends, as a hung Pi does.
// - "silent-prompt": answers `get_state`, then answers no other command and stays alive after its
//   input ends.
// - "exit-mid-turn": a prompt gets its response, the user message and an assistant message with
//   text and stopReason `toolUse`; then the fake writes `fake pi crashed` to stderr (followed by
//   ` with key <value>` of the variable `options.echoVariable` when that is set) and exits with
//   code 1, without agent_settled.
// - "list-fails": `--list-models` writes `cannot list models with key <value>` (the value of
//   `options.echoVariable`) to stdout and stderr and exits with code 1.
// - "state-error": `get_state` gets a failed response `cannot open the session with key <value>`
//   (the value of `options.echoVariable`).
// With `refuseSteers: n` the first n steers are refused with a failed response and not delivered.
//
// With `recordIdentities` (the default for "open", "silent" and "silent-prompt") each run adds
// `{ pid, startToken }` to
// `identities` once readProcessIdentity has read it, so a test can stop it with
// stopOwnedProcesses.
export function installFakePi(dir, behavior = "ok", options = {}) {
  const {
    models = DEFAULT_MODELS,
    reply = "done",
    version = "1.7.0",
    errorMessage = "401 Unauthorized: invalid API key",
    recordIdentities = ["open", "silent", "silent-prompt"].includes(behavior),
    steerEnds = true,
    echoVariable = null,
    refuseSteers = 0
  } = options;
  const packageDir = path.join(dir, "node_modules", ...PACKAGE_NAME.split("/"));
  const entry = path.join(packageDir, "dist", "bundle", "cli.js");
  const stateFile = path.join(dir, "pi-state.json");
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(path.join(packageDir, "package.json"), `${JSON.stringify({ name: PACKAGE_NAME, version, bin: { pi: "dist/bundle/cli.js" } }, null, 2)}\n`);
  const config = { stateFile, behavior, models, reply, version, errorMessage, recordIdentities, steerEnds, echoVariable, refuseSteers, processLib: PROCESS_LIB };
  fs.writeFileSync(entry, `#!/usr/bin/env node\n"use strict";\n(${fakePiMain.toString()})(${JSON.stringify(config)});\n`, { mode: 0o755 });
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(dir, "pi.cmd"), `@ECHO off\r\nnode "%~dp0\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js" %*\r\n`);
  } else {
    fs.rmSync(path.join(dir, "pi"), { force: true });
    fs.symlinkSync(entry, path.join(dir, "pi"));
  }
  return { entry, stateFile };
}

export function readFakePiState(dir) {
  const file = path.join(dir, "pi-state.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { runs: [], pids: [] };
}

// The fake's program. It is written into the script as source text, so it uses only what it
// requires itself and the configuration it is called with.
function fakePiMain(config) {
  const fs = require("node:fs");
  const path = require("node:path");
  const crypto = require("node:crypto");
  const args = process.argv.slice(2);
  const BEHAVIOR = config.behavior;
  const LOCK = `${config.stateFile}.lock`;

  function pause(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  }

  function loadState() {
    return fs.existsSync(config.stateFile) ? JSON.parse(fs.readFileSync(config.stateFile, "utf8")) : { runs: [], pids: [] };
  }

  function saveState(state) {
    const temp = `${config.stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(state, null, 2));
    // On Windows a rename over a file another process is reading fails for a moment.
    const giveUpAt = Date.now() + 2000;
    for (;;) {
      try {
        fs.renameSync(temp, config.stateFile);
        return;
      } catch (error) {
        if (!["EPERM", "EBUSY", "EACCES"].includes(error.code) || Date.now() > giveUpAt) {
          throw error;
        }
        pause(20);
      }
    }
  }

  // Parallel fakes share the state file; each change holds a lock file created exclusively.
  function updateState(change) {
    let locked = false;
    for (let attempt = 0; attempt < 500 && !locked; attempt += 1) {
      try {
        fs.closeSync(fs.openSync(LOCK, "wx"));
        locked = true;
      } catch (error) {
        if (error.code !== "EEXIST") {
          break;
        }
        pause(10);
      }
    }
    try {
      const state = loadState();
      const value = change(state);
      saveState(state);
      return value;
    } finally {
      if (locked) {
        fs.rmSync(LOCK, { force: true });
      }
    }
  }

  function argValue(name) {
    const index = args.indexOf(name);
    return index === -1 ? null : args[index + 1] ?? null;
  }

  if (args.includes("--version")) {
    process.stdout.write(`${config.version}\n`);
    return;
  }

  const runIndex = updateState((state) => {
    state.runs.push({ args, pid: process.pid, commands: [] });
    state.pids = [...(state.pids || []), process.pid];
    return state.runs.length - 1;
  });

  const echoed = config.echoVariable ? String(process.env[config.echoVariable] ?? "") : "";

  if (args.includes("--list-models") && BEHAVIOR === "list-fails") {
    const line = `cannot list models with key ${echoed}\n`;
    process.stdout.write(line);
    process.stderr.write(line);
    process.exitCode = 1;
    return;
  }

  if (args.includes("--list-models")) {
    const search = String(argValue("--list-models") || "").toLowerCase();
    const rows = (BEHAVIOR === "no-models" ? [] : config.models)
      .map((name) => ({ provider: name.split("/")[0], model: name.split("/").slice(1).join("/") }))
      .filter((row) => !search || search.startsWith("--") || `${row.provider} ${row.model}`.toLowerCase().includes(search));
    if (rows.length === 0) {
      process.stdout.write("No models available. Use /login to log into a provider via OAuth or API key. See:\n  docs/providers.md\n  docs/models.md\n");
      return;
    }
    const providerWidth = Math.max(8, ...rows.map((row) => row.provider.length));
    const modelWidth = Math.max(5, ...rows.map((row) => row.model.length));
    const line = (cells) => cells.join("  ").trimEnd();
    process.stdout.write(`${line(["provider".padEnd(providerWidth), "model".padEnd(modelWidth), "context", "max-out", "thinking", "images"])}\n`);
    for (const row of rows) {
      process.stdout.write(`${line([row.provider.padEnd(providerWidth), row.model.padEnd(modelWidth), "1M     ", "384K   ", "yes     ", "no"])}\n`);
    }
    return;
  }

  if (argValue("--mode") !== "rpc") {
    process.stderr.write("fake pi: only --version, --list-models and --mode rpc are supported\n");
    process.exitCode = 2;
    return;
  }

  if (config.recordIdentities) {
    import(config.processLib)
      .then((lib) => lib.readProcessIdentity(process.pid, { deadline: performance.now() + 30000 }))
      .then((identity) => {
        if (identity.state === "present") {
          updateState((state) => {
            state.identities = [...(state.identities || []), { pid: process.pid, startToken: identity.startToken }];
          });
        }
      })
      .catch(() => {});
  }

  const modelName = argValue("--model") || "deepseek/deepseek-v4-pro";
  const provider = modelName.includes("/") ? modelName.split("/")[0] : "deepseek";
  const modelId = modelName.includes("/") ? modelName.split("/").slice(1).join("/") : modelName;
  const sessionId = argValue("--session-id") || crypto.randomUUID();
  const sessionFile = argValue("--session") || path.join(argValue("--session-dir") || process.cwd(), `fake_${sessionId}.jsonl`);
  if (!argValue("--session")) {
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    if (!fs.existsSync(sessionFile)) {
      fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: process.cwd() })}\n`);
    }
  }

  const USAGE = { input: 1200, output: 30, cacheRead: 100, cacheWrite: 0, totalTokens: 1330, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

  function emit(record) {
    fs.writeSync(1, `${JSON.stringify(record)}\n`);
  }

  function respond(command, id, data, error) {
    const record = { id, type: "response", command, success: !error };
    if (error) {
      record.error = error;
    } else if (data !== undefined) {
      record.data = data;
    }
    if (record.id === undefined) {
      delete record.id;
    }
    emit(record);
  }

  function assistant(content, stopReason, extra = {}) {
    return { role: "assistant", content, api: "fake", provider, model: modelId, usage: stopReason === "aborted" ? ZERO_USAGE : USAGE, stopReason, timestamp: Date.now(), ...extra };
  }

  function userMessage(text) {
    const message = { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
    emit({ type: "message_start", message });
    emit({ type: "message_end", message });
    return message;
  }

  function assistantMessage(text, stopReason = "stop", extra = {}) {
    emit({ type: "message_start", message: assistant([], "pending") });
    if (text) {
      emit({ type: "message_update", usage: USAGE, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } });
    }
    const message = assistant(text ? [{ type: "text", text }] : [], stopReason, extra);
    emit({ type: "message_end", message });
    emit({ type: "turn_end", message, toolResults: [] });
    return message;
  }

  let streaming = false;
  let messages = [];
  let pendingAbort = [];

  function settle(aborted = false) {
    emit({ type: "agent_end", messages, willRetry: false });
    emit({ type: "agent_settled", aborted });
    streaming = false;
    messages = [];
    for (const id of pendingAbort) {
      respond("abort", id);
    }
    pendingAbort = [];
    if (BEHAVIOR === "provider-error") {
      process.exit(0);
    }
  }

  function startTurn(text) {
    streaming = true;
    emit({ type: "agent_start" });
    emit({ type: "turn_start" });
    messages.push(userMessage(text));
    if (BEHAVIOR === "open") {
      emit({ type: "message_start", message: assistant([], "pending") });
      emit({ type: "message_update", usage: USAGE, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "working" } });
      return;
    }
    if (BEHAVIOR === "exit-mid-turn") {
      assistantMessage("let me look at the files", "toolUse");
      fs.writeSync(2, `fake pi crashed${config.echoVariable ? ` with key ${echoed}` : ""}\n`);
      process.exit(1);
    }
    if (BEHAVIOR === "provider-error") {
      messages.push(assistantMessage("", "error", { errorMessage: config.errorMessage }));
      settle();
      return;
    }
    if (BEHAVIOR === "retry-error") {
      messages.push(assistantMessage("", "error", { errorMessage: "529 overloaded" }));
      emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 1, delayMs: 10, errorMessage: "529 overloaded" });
      messages.push(assistantMessage("", "error", { errorMessage: config.errorMessage }));
      emit({ type: "auto_retry_end", success: false, attempt: 1, finalError: config.errorMessage });
      settle();
      return;
    }
    const text2 =
      BEHAVIOR === "bad-json" ? "I looked at the change and it seems fine to me." : BEHAVIOR === "u2028" ? "first part\u2028second part" : config.reply;
    messages.push(assistantMessage(text2));
    settle();
  }

  let refusedSteers = 0;

  function handle(command) {
    const { id, type } = command;
    if (BEHAVIOR === "silent" || (BEHAVIOR === "silent-prompt" && type !== "get_state")) {
      return;
    }
    if (type === "steer" && refusedSteers < config.refuseSteers) {
      refusedSteers += 1;
      respond("steer", id, undefined, "steer refused by the fake");
      return;
    }
    switch (type) {
      case "get_state":
        if (BEHAVIOR === "state-error") {
          respond("get_state", id, undefined, `cannot open the session with key ${echoed}`);
          return;
        }
        respond("get_state", id, {
          model: { provider, id: modelId },
          thinkingLevel: argValue("--thinking") || "medium",
          isStreaming: streaming,
          isCompacting: false,
          steeringMode: "all",
          followUpMode: "one-at-a-time",
          sessionFile,
          sessionId,
          autoCompactionEnabled: true,
          messageCount: 0,
          pendingMessageCount: 0
        });
        return;
      case "prompt":
        if (streaming && !command.streamingBehavior) {
          respond("prompt", id, undefined, "Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.");
          return;
        }
        respond("prompt", id, { disposition: streaming ? "queued" : "started" });
        if (!streaming) {
          startTurn(String(command.message ?? ""));
        }
        return;
      case "steer":
        respond("steer", id, { disposition: "queued" });
        if (streaming && BEHAVIOR === "open") {
          const text = String(command.message ?? "");
          messages.push(assistant([{ type: "text", text: "working" }], "stop"));
          emit({ type: "message_end", message: messages[messages.length - 1] });
          emit({ type: "turn_end", message: messages[messages.length - 1], toolResults: [] });
          emit({ type: "turn_start" });
          messages.push(userMessage(text));
          if (config.steerEnds === false) {
            emit({ type: "message_start", message: assistant([], "pending") });
            emit({ type: "message_update", usage: USAGE, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `working on: ${text}` } });
            return;
          }
          messages.push(assistantMessage(`steered: ${text}`));
          settle();
        }
        return;
      case "abort":
        if (!streaming) {
          respond("abort", id);
          return;
        }
        pendingAbort.push(id);
        messages.push(assistant([{ type: "text", text: "working" }], "aborted", { errorMessage: "Request was aborted" }));
        emit({ type: "message_end", message: messages[messages.length - 1] });
        emit({ type: "turn_end", message: messages[messages.length - 1], toolResults: [] });
        settle(true);
        return;
      default:
        respond(type, id, undefined, `Unknown command: ${type}`);
    }
  }

  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      if (!line.trim()) {
        continue;
      }
      let command;
      try {
        command = JSON.parse(line);
      } catch (error) {
        respond("parse", undefined, undefined, `Failed to parse command: ${error.message}`);
        continue;
      }
      updateState((state) => {
        state.runs[runIndex].commands.push(command);
      });
      handle(command);
    }
  });
  process.stdin.on("end", () => {
    updateState((state) => {
      state.runs[runIndex].stdinClosed = true;
    });
    if (BEHAVIOR === "silent" || BEHAVIOR === "silent-prompt") {
      // A hung Pi ignores the end of its input; only a stop of its process ends it.
      setInterval(() => {}, 1000);
      return;
    }
    process.exit(0);
  });
}
