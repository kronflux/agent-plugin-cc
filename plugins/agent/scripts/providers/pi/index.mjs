import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { piModelCatalog } from "./runtime.mjs";

// A registry model run by Pi (`pi --mode rpc`). Each job runs its own Pi process; a message sent
// during a turn is delivered with `steer`, and cancel asks the worker to send `abort`.

const COMPANION_SCRIPT = fileURLToPath(new URL("../../model-companion.mjs", import.meta.url));
// The Pi version on which the cleanup contracts below were observed (Windows, three runs each):
// after Pi's own exit that follows a finished turn, and after a forced stop of its process tree
// during a running shell command, no process of Pi's tree was left within one second. The death
// of Pi's owner has no contract: Pi then exits by itself and the shell command it was running
// stays, so that release waits the grace window.
const VALIDATED_VERSION = "1.7.0";
const CONTRACT_TRIGGERS = Object.freeze(["own-exit", "tree-stop"]);
const GRACE_WINDOW_MS = 60000;

const CAPABILITIES = Object.freeze({
  structuredOutput: false,
  resume: true,
  fork: false,
  steer: true,
  interrupt: true,
  // A Pi message carries no client id the driver could look for, so a message that may have been
  // delivered is sent again with a note that says so.
  history: false,
  modelFlag: true,
  effort: true,
  sandboxModes: Object.freeze(["read-only", "danger-full-access"]),
  nativeReview: false,
  authCheck: true
});

// The names a seat of this model is known by: label, id, model id and the part after its "/".
function identitiesOf(entry) {
  const slash = entry.model.indexOf("/");
  const names = [entry.label, entry.id, entry.model, slash >= 0 ? entry.model.slice(slash + 1) : null];
  return Object.freeze([...new Set(names.filter((name) => typeof name === "string" && name !== ""))]);
}

/**
 * The provider descriptor of the registry entry `entry`, whose harness is `pi`. A built-in entry
 * has its own review command; another is reviewed through the generic one.
 */
export function piModelProvider(entry, { builtIn = false } = {}) {
  const { id } = entry;
  const reviewCommand = builtIn ? `/agent:${id}-review` : `/agent:review --to ${id}`;
  return Object.freeze({
    id,
    label: entry.label,
    harness: "pi",
    entry,
    // The script whose command line identifies a foreground job's process.
    processMarker: "model-companion.mjs",
    progressLabel: id,
    // The companion that starts and runs this provider's jobs, and the arguments that select the
    // entry before its subcommand.
    companionScript: COMPANION_SCRIPT,
    companionArgs: Object.freeze(["--as", id]),
    capabilities: CAPABILITIES,
    // The model's own setup command; a model the user registered has none.
    setupCommand: builtIn ? `/agent:${id}-setup` : null,
    reviewCommands: Object.freeze({
      review: reviewCommand,
      adversarialReview: `${reviewCommand} --stance critical`
    }),
    modelCatalog: piModelCatalog(entry),
    identities: identitiesOf(entry),
    validatedVersion: VALIDATED_VERSION,
    cleanupContracts: Object.freeze(
      CONTRACT_TRIGGERS.map((trigger) => Object.freeze({ provider: id, platform: "win32", trigger, version: VALIDATED_VERSION, windowMs: 1000 }))
    ),

    graceWindowMs() {
      return GRACE_WINDOW_MS;
    },

    /**
     * The lines that describe how closure of a Pi job is established: the version the cleanup
     * contracts were validated on, the installed version (`installed`, null when unknown) and
     * what the contracts do not cover.
     */
    contractSummary(installed) {
      return [
        `cleanup contracts validated on Pi ${VALIDATED_VERSION} (Windows: own exit, tree stop)`,
        `installed Pi: ${installed ?? "unknown"}`,
        "a process the model starts in the background of a shell command is outside Pi's process tree and is not covered",
        "when the job's worker dies, Pi exits and a shell command it was running may stay; the job is then released after the grace window"
      ];
    },

    resumeCommand(sessionPath) {
      return `pi --session ${sessionPath}`;
    },

    /**
     * Why the thread `threadId` (a Pi session file) cannot be continued: a message naming the file
     * when it no longer exists, else null.
     */
    missingThread(threadId) {
      if (!threadId || fs.existsSync(threadId)) {
        return null;
      }
      return `The Pi session file ${threadId} no longer exists, so its session cannot be continued. Start a new task instead.`;
    },

    async interruptTurn() {
      return {
        attempted: false,
        interrupted: false,
        transport: null,
        detail: "The turn runs in the worker's own Pi process; cancel asks the worker to abort it, then stops the process."
      };
    },

    sessionRuntimeStatus() {
      return {
        mode: "direct",
        label: "direct startup",
        detail: "Each Pi job runs its own Pi process.",
        endpoint: null
      };
    }
  });
}
