import { spawn } from "node:child_process";
import crypto from "node:crypto";
import process from "node:process";

import { CONTINUE_LINE } from "../../lib/mailbox.mjs";
import { capUtf8 } from "../../lib/state.mjs";
import { buildPiArgs, createLineSplitter, createPiEventAdapter, findPi, PI_NO_ANSWER_MESSAGE, piInstallMessage, piSessionDir, redactEnvValues } from "./runtime.mjs";

// The Pi driver of the store worker (see "The provider driver contract" in lib/tracked-jobs.mjs):
// one Pi process in RPC mode per execution. Commands go to Pi's stdin as JSON lines with an id,
// and Pi's records come back on stdout; the driver reports the turn's events to the worker, which
// writes the store. Pi exits by itself once its input ends.

/** The line before a predecessor's output in a continuation that cannot resume its session. */
export const PI_LOST_CONTEXT_LINE = "Last answer recorded before the interruption:";

/** The line that asks a job with an output schema for a reply that is only the JSON object. */
export const PI_SCHEMA_LINE = "Reply with only a JSON object that matches this JSON schema, with no other text:";

const DEFAULT_TURN_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60 * 1000;
const NO_STRUCTURED_OUTPUT_MESSAGE = "Pi returned no structured output.";
const NO_STRUCTURED_REVIEW_MESSAGE = "Pi returned no structured review.";
const ABORTED_MESSAGE = "Pi aborted the turn before it ended.";
const NOT_RUNNING_MESSAGE = "Pi is not running.";

// PI_COMPANION_TURN_TIMEOUT_MS bounds one Pi turn, from the process start to Pi settling.
export function readPiTurnTimeoutMs(env = process.env) {
  return readPositiveMs(env?.PI_COMPANION_TURN_TIMEOUT_MS, DEFAULT_TURN_TIMEOUT_MS);
}

// PI_COMPANION_REQUEST_TIMEOUT_MS bounds the wait for Pi's response to one command.
export function readPiRequestTimeoutMs(env = process.env) {
  return readPositiveMs(env?.PI_COMPANION_REQUEST_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS);
}

function readPositiveMs(value, fallback) {
  const raw = String(value ?? "").trim();
  return /^\d+$/.test(raw) && Number(raw) > 0 ? Math.min(Number(raw), 2 ** 31 - 1) : fallback;
}

function parseRequest(job) {
  try {
    return JSON.parse(job?.request_json ?? "{}") ?? {};
  } catch {
    return {};
  }
}

// Whether the job may change files: its sandbox when the request names one, else its write flag.
function writesFiles(request) {
  return typeof request.sandbox === "string" ? request.sandbox !== "read-only" : Boolean(request.write);
}

/**
 * The body of a Pi request. A job that continues a session (it has a thread id, the session file)
 * sends the message, the stored prompt or the continue line, because Pi resumes the whole session
 * with --session. A continuation without a session to resume starts a new one, so it carries the
 * stored prompt, then the predecessor's last answer (its result, else its log tail, at most
 * `priorOutputBudget` bytes cut on a character boundary), then the message or the continue line.
 */
export function formatPiBody(job, { kind, messageText = null, storedPrompt = "", predecessor = null, priorOutputBudget = 65536 }) {
  const tail = kind === "message" ? String(messageText ?? "") : kind === "prompt" ? String(storedPrompt ?? "") : CONTINUE_LINE;
  if (job?.thread_id || !job?.continues || kind === "prompt") {
    return tail;
  }
  const prior = capUtf8(predecessor?.resultText || predecessor?.logTail || "", priorOutputBudget);
  return [String(storedPrompt ?? ""), "", PI_LOST_CONTEXT_LINE, prior, "", tail].join("\n");
}

// The object between the first "{" and the last "}" of `text`, or null when there is none.
function objectInText(text) {
  const value = String(text ?? "");
  const start = value.indexOf("{");
  const end = value.lastIndexOf("}");
  if (start === -1 || end <= start) {
    return null;
  }
  try {
    const json = JSON.parse(value.slice(start, end + 1));
    return json && typeof json === "object" && !Array.isArray(json) ? json : null;
  } catch {
    return null;
  }
}

// Why `data` is not a review result, with the checks the review renderer makes; null when it is one.
function reviewShapeError(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return "Expected a top-level JSON object.";
  }
  if (typeof data.verdict !== "string" || !data.verdict.trim()) {
    return "Missing string `verdict`.";
  }
  if (typeof data.summary !== "string" || !data.summary.trim()) {
    return "Missing string `summary`.";
  }
  if (!Array.isArray(data.findings)) {
    return "Missing array `findings`.";
  }
  if (!Array.isArray(data.next_steps)) {
    return "Missing array `next_steps`.";
  }
  return null;
}

// The worker's turn result for the adapter's outcome. An aborted turn fails. A review answers with
// a JSON object of the review shape and a job with an output schema with a JSON object, each taken
// from its text; either fails without one.
function turnResult(outcome, request) {
  const text = outcome.text ?? "";
  if (outcome.status === "aborted") {
    return { status: "failed", text, json: null, error: ABORTED_MESSAGE };
  }
  if (outcome.status !== "answer") {
    return { status: "failed", text, json: null, error: outcome.error };
  }
  if (request.review) {
    const json = objectInText(text);
    if (!json) {
      return { status: "failed", text, json: null, error: NO_STRUCTURED_REVIEW_MESSAGE };
    }
    const shapeError = reviewShapeError(json);
    return shapeError
      ? { status: "failed", text, json: null, error: `Pi returned JSON with an unexpected review shape: ${shapeError}` }
      : { status: "answer", text, json, error: null };
  }
  if (request.outputSchema) {
    const json = objectInText(text);
    return json ? { status: "answer", text, json, error: null } : { status: "failed", text, json: null, error: NO_STRUCTURED_OUTPUT_MESSAGE };
  }
  return { status: "answer", text, json: null, error: null };
}

/**
 * Creates the Pi driver of model `entry` for one worker execution. `turnEnded` resolves once with
 * `{ status: "answer" | "failed", text, json, error, stopRoot? }`: when Pi settles after the
 * prompt, when Pi exits without settling, or when the turn time limit passes (with `stopRoot`).
 *
 * Pi carries no client id on a message, so a receipt is matched by text: the user message whose
 * text is a sent request's text confirms that request, else the oldest unconfirmed one.
 */
export function createPiDriver(entry, { env = process.env, setupCommand = null } = {}) {
  let child = null;
  let pi = null;
  let request = {};
  let closed = false;
  let exitCode = null;
  let resolveTurn = null;
  let turnSettled = false;
  let piSettled = false;
  let promptWritten = false;
  let startedReported = false;
  let context = null;
  let timeoutTimer = null;
  let requestTimeoutMs = readPiRequestTimeoutMs(env);
  // The environment Pi runs with; error text from Pi has its credential values redacted with it.
  let piEnv = env;
  let nextId = 0;
  const responses = new Map();
  const unconfirmed = [];
  const adapter = createPiEventAdapter();
  const redact = (text) => redactEnvValues(text, piEnv);

  const settleTurn = (value) => {
    if (turnSettled) {
      return;
    }
    turnSettled = true;
    clearTimeout(timeoutTimer);
    resolveTurn?.(value);
  };

  // Writes one command and resolves with Pi's response event, with a failed response once Pi
  // has exited, or with a failed response marked `timedOut` when Pi has not answered within the
  // request time limit.
  const send = (type, fields = {}) => {
    if (!child || closed || !child.stdin.writable) {
      return Promise.resolve({ type: "response", success: false, error: NOT_RUNNING_MESSAGE });
    }
    nextId += 1;
    const id = `agent-${nextId}`;
    const answered = new Promise((resolve) => {
      const timer = setTimeout(() => {
        responses.delete(id);
        resolve({ type: "response", success: false, timedOut: true, error: `Pi did not answer ${type} within ${Math.round(requestTimeoutMs / 1000)} s.` });
      }, requestTimeoutMs);
      timer.unref?.();
      responses.set(id, (event) => {
        clearTimeout(timer);
        resolve(event);
      });
    });
    child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
    return answered;
  };

  const confirmReceipt = (text) => {
    if (unconfirmed.length === 0) {
      return;
    }
    const index = Math.max(0, unconfirmed.findIndex((sent) => sent.text === text));
    const [sent] = unconfirmed.splice(index, 1);
    context?.onReceipt(sent.clientId);
  };

  const finishTurn = () => {
    const outcome = adapter.outcome();
    if (outcome.usage) {
      const usage = outcome.usage;
      context?.log?.(`Usage: input ${usage.input}, output ${usage.output}, cache read ${usage.cacheRead}, cache write ${usage.cacheWrite}`);
    }
    const result = turnResult(outcome, request);
    settleTurn(result.error ? { ...result, error: redact(result.error) } : result);
  };

  const onLine = (line) => {
    for (const event of adapter.push(line)) {
      if (event.type === "response") {
        const resolve = event.id ? responses.get(event.id) : null;
        if (resolve) {
          responses.delete(event.id);
          resolve(event);
        }
      }
      if (!promptWritten) {
        continue;
      }
      if (!startedReported && !(event.type === "response" && event.command === "prompt" && !event.success)) {
        startedReported = true;
        context?.onStarted();
      }
      if (event.type === "user-message") {
        confirmReceipt(event.text);
      } else if (event.type === "settled") {
        piSettled = true;
        finishTurn();
      }
    }
  };

  const driver = {
    id: entry.id,
    resumeMethod: "thread",
    capabilities: Object.freeze({ steer: true, interrupt: true, history: false, ownExit: true }),
    turnEnded: new Promise((resolve) => (resolveTurn = resolve)),

    async spawn(ctx) {
      context = ctx;
      const row = ctx.job;
      const callerEnv = ctx.env ?? env;
      requestTimeoutMs = readPiRequestTimeoutMs(callerEnv);
      piEnv = callerEnv;
      request = parseRequest(row);
      pi = findPi({ env: callerEnv, setting: request.piPath ?? null });
      if (!pi) {
        throw new Error(piInstallMessage(entry.id, { setupCommand }));
      }
      const args = buildPiArgs({
        model: request.model ?? row.model ?? entry.model,
        effort: request.effort ?? null,
        sessionDir: piSessionDir(),
        agentDir: request.agentDir ?? null,
        sessionId: row.thread_id ? null : crypto.randomUUID(),
        sessionFile: row.thread_id ?? null,
        write: writesFiles(request)
      });
      child = spawn(process.execPath, [pi.script, ...args], {
        cwd: ctx.cwd ?? row.cwd,
        env: callerEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        // On Linux the root leads its own process group, as the worker's driver contract asks.
        detached: process.platform === "linux"
      });
      child.stdin.on("error", () => {
        // A Pi that already exited takes no more input; its exit decides the turn.
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderr = (stderr + chunk).slice(-4096);
      });
      const splitter = createLineSplitter(onLine);
      child.stdout.on("data", (chunk) => splitter.push(chunk));

      const timeoutMs = readPiTurnTimeoutMs(callerEnv);
      timeoutTimer = setTimeout(
        () => settleTurn({ status: "failed", text: "", json: null, error: `Pi did not finish within ${Math.round(timeoutMs / 1000)} s, so it was stopped.`, stopRoot: true }),
        timeoutMs
      );
      timeoutTimer.unref?.();

      // "close" follows the end of stdout, so every record was read before the turn is settled
      // and before the worker sees the exit.
      const exited = new Promise((resolve) => {
        child.on("close", (code, signal) => {
          splitter.end();
          closed = true;
          exitCode = code;
          for (const answer of responses.values()) {
            answer({ type: "response", success: false, error: NOT_RUNNING_MESSAGE });
          }
          responses.clear();
          if (!turnSettled) {
            // A turn Pi did not settle has no answer: an assistant message that ended may be an
            // intermediate one. A failure the records already decided keeps its own message.
            const outcome = adapter.outcome();
            const decided = outcome.status === "aborted" || (outcome.status === "failed" && outcome.error !== PI_NO_ANSWER_MESSAGE);
            if (decided) {
              finishTurn();
            } else {
              const reason = redact(stderr.trim().split(/\r?\n/).pop() ?? "");
              settleTurn({ status: "failed", text: "", json: null, error: `Pi exited with code ${code ?? signal} before the turn ended${reason ? `: ${reason}` : "."}` });
            }
          }
          resolve({ code, signal, at: Date.now() });
        });
      });
      await new Promise((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", (error) => {
          clearTimeout(timeoutTimer);
          reject(error);
        });
      });
      return { pid: child.pid, exited, child };
    },

    async prepare(ctx) {
      context = ctx;
      const response = await send("get_state");
      if (!response.success) {
        throw new Error(redact(`Pi did not report its session: ${response.error ?? "no answer"}`));
      }
      const threadId = response.data?.sessionFile ?? ctx.job.thread_id ?? null;
      if (threadId) {
        ctx.onThread(threadId);
      }
      return { threadId, turnInProgress: null, version: pi?.version ?? null };
    },

    async start(ctx, { text, clientId }) {
      context = ctx;
      unconfirmed.push({ text, clientId });
      promptWritten = true;
      const response = await send("prompt", { message: text });
      if (response.timedOut) {
        // The prompt was written and Pi did not answer it: the turn fails and Pi is stopped.
        settleTurn({ status: "failed", text: "", json: null, error: `${response.error} It was stopped.`, stopRoot: true });
        return "written";
      }
      return response.success ? "written" : "rejected";
    },

    async steer(ctx, { text, clientId }) {
      context = ctx;
      // Pi queues a steer even when it is idle, so a settled turn is decided here, before writing.
      if (piSettled || turnSettled || closed) {
        return "turn-ended";
      }
      const sent = { text, clientId };
      unconfirmed.push(sent);
      const response = await send("steer", { message: text });
      if (!response.success) {
        // A refused steer is never received, so no later user message may confirm it.
        const index = unconfirmed.indexOf(sent);
        if (index !== -1) {
          unconfirmed.splice(index, 1);
        }
        return piSettled || closed ? "turn-ended" : "rejected";
      }
      return piSettled ? "turn-ended" : "accepted";
    },

    async interrupt() {
      // Pi answers an abort only after it settled; the settled record ends the turn.
      void send("abort");
    },

    formatBody(ctx, input) {
      return formatPiBody(ctx.job, input);
    },

    additions(ctx) {
      const schema = parseRequest(ctx.job).outputSchema;
      return schema && typeof schema === "object" ? [`${PI_SCHEMA_LINE}\n${JSON.stringify(schema)}`] : [];
    },

    endInput() {
      if (child && !closed) {
        child.stdin.end();
      }
    },

    /** The process's exit code once it closed, else null. */
    get exitCode() {
      return exitCode;
    }
  };
  return driver;
}
