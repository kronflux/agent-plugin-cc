import { fileURLToPath } from "node:url";

import { piModelCatalog } from "./runtime.mjs";

// A registry model run by Pi (`pi --mode rpc`). Each job runs its own Pi process; a message sent
// during a turn is delivered with `steer`, and cancel asks the worker to send `abort`.

const COMPANION_SCRIPT = fileURLToPath(new URL("../../model-companion.mjs", import.meta.url));
// No closure observation exists for Pi, so every platform waits the default grace window before an
// unobserved release.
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
    reviewCommands: Object.freeze({
      review: reviewCommand,
      adversarialReview: `${reviewCommand} --stance critical`
    }),
    modelCatalog: piModelCatalog(entry),
    identities: identitiesOf(entry),
    cleanupContracts: Object.freeze([]),

    graceWindowMs() {
      return GRACE_WINDOW_MS;
    },

    resumeCommand(sessionPath) {
      return `pi --session ${sessionPath}`;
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
