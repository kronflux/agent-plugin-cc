import { launchAndFollow as followJob } from "../../../lib/store-run.mjs";
import { readAgyTurnTimeoutMs } from "../runtime.mjs";

// The shared job launch and wait of lib/store-run.mjs, with the Antigravity turn limit (plus a
// minute for the worker's own start and release) as the foreground wait's limit.

export { STILL_RUNNING_EXIT, backgroundReply, openWorkspaceStore } from "../../../lib/store-run.mjs";

/** `launchAndFollow` of lib/store-run.mjs, waiting at most one agy turn and a minute. */
export function launchAndFollow(options) {
  return followJob({ ...options, timeoutMs: readAgyTurnTimeoutMs() + 60000 });
}
