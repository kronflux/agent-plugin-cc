import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseCommandInput, resolveCommandCwd, resolveCommandWorkspace } from "../../../lib/companion-cli.mjs";
import { readStdinIfPiped } from "../../../lib/fs.mjs";
import { getSessionId, readRequesterIdentity } from "../../../lib/host.mjs";
import { delegationOptions, resolveModelSelection, storedSelection } from "../../../lib/model-selection.mjs";
import { renderTaskResult } from "../../../lib/render.mjs";
import { delegationSetting, writeSandboxFor } from "../../../lib/settings.mjs";
import { createJob, decideNext, generateJobId, InvalidLabelError, listJobViews, PROMPT_LIMIT_BYTES, PromptTooLargeError } from "../../../lib/state.mjs";
import { launchAndFollow, openWorkspaceStore } from "../../../lib/store-run.mjs";
import { attachWorktree, buildSessionReviewHandoff, discardLaunchWorktree, readTaskInputFiles } from "../../../lib/task-launch.mjs";
import { resolveWorkspaceRoot } from "../../../lib/workspace.mjs";
import { readPiTurnTimeoutMs } from "../driver.mjs";
import { findPi, piInstallMessage, piModelReady, piVersionWarning } from "../runtime.mjs";

export const usage =
  "task [--background] [--write] [--worktree] [--from-last-review] [--prompt-file <file>] [--resume-last|--resume-thread <session-file>|--fresh] [--force] [--label <name>] [--model <model>] [--effort <level>] [--allow-questions] [--output-schema <file>] [--json] [--] [prompt]";

const LABEL_PATTERN = /^[a-z0-9-]{1,40}$/;
// The plugin root, which holds the prompt templates.
const PLUGIN_ROOT = path.resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
// How long a foreground wait outlasts one Pi turn: the worker's own start and release.
const FOLLOW_MARGIN_MS = 60000;

/** How long a foreground command waits for a Pi job: one turn and a minute. */
export function piFollowTimeoutMs(env = process.env) {
  return readPiTurnTimeoutMs(env) + FOLLOW_MARGIN_MS;
}

function settingText(value) {
  return value != null && String(value).trim() ? String(value).trim() : null;
}

/**
 * The Pi settings of model `provider` for the workspace: `{ piPath, agentDir }` from the model's
 * settings entry (beside `model` and `effort`), each null when not set.
 */
export function readPiSettings(provider, workspaceRoot) {
  let setting = null;
  try {
    setting = delegationSetting(provider, workspaceRoot).setting;
  } catch {
    setting = null;
  }
  return { piPath: settingText(setting?.piPath), agentDir: settingText(setting?.agentDir) };
}

/**
 * Finds Pi for model `provider` before any job exists: throws the install message when Pi is
 * missing. Returns `{ pi, settings, versionWarning }`, the warning null inside the tested range.
 */
export function requirePi(provider, workspaceRoot, { env = process.env } = {}) {
  const settings = readPiSettings(provider, workspaceRoot);
  const pi = findPi({ env, setting: settings.piPath });
  if (!pi) {
    throw new Error(piInstallMessage(provider.id, { setupCommand: provider.setupCommand }));
  }
  return { pi, settings, versionWarning: piVersionWarning(pi.version) };
}

/** Throws, naming the key variable and `pi auth`, when Pi cannot run `model` of `provider`. */
export function requireModelReady(provider, pi, { model, agentDir, cwd, env = process.env }) {
  const ready = piModelReady(pi, { ...provider.entry, model: model ?? provider.entry.model }, { env, agentDir, cwd });
  if (!ready.ok) {
    throw new Error(ready.detail);
  }
}

/** Note lines as the text that follows a job's output, one per line; empty for no lines. */
export function notesText(lines) {
  const kept = lines.filter(Boolean);
  return kept.length > 0 ? `${kept.join("\n")}\n` : "";
}

/** The warning printed when a job uses a session behind a barrier because of --force. */
export function overlapWarning(threadId, barrierJobId) {
  return `Session ${threadId} was last used by job ${barrierJobId}, whose provider exit was not observed; it may still run and overlap this job.`;
}

/**
 * The `createJob` arguments of a task of model `provider`, from its parsed options (the prompt,
 * the resolved model choice, the schema already read, the Pi script, agent folder and version
 * warning) and the requester.
 */
export function buildTaskJobFields(options, { cwd, workspaceRoot = cwd, requester, provider }) {
  const write = Boolean(options.write);
  const request = {
    cwd,
    worktree: null,
    write,
    sandbox: options.sandbox ?? (write ? "danger-full-access" : "read-only"),
    model: options.model ?? null,
    effort: options.effort ?? null,
    modelSource: options.modelSource ?? null,
    effortSource: options.effortSource ?? null,
    review: null,
    outputSchema: options.outputSchema ?? null,
    allowQuestions: Boolean(options.allowQuestions),
    flags: { background: Boolean(options.background), fresh: Boolean(options.fresh) },
    piPath: options.piPath ?? null,
    agentDir: options.agentDir ?? null,
    versionWarning: options.versionWarning ?? null
  };
  return {
    fields: {
      provider: provider.id,
      kind: "task",
      title: options.threadId ? `${provider.label} Resume` : `${provider.label} Task`,
      prompt: options.prompt,
      request,
      cwd: workspaceRoot,
      model: request.model,
      allowQuestions: request.allowQuestions,
      foreground: !options.background,
      threadId: options.threadId ?? null,
      ephemeral: false,
      runId: options.runId ?? null,
      requester,
      force: Boolean(options.force)
    },
    label: options.label ?? null
  };
}

/**
 * The `createJob` arguments of a council seat run by model `provider`: a read-only background
 * task with the schema in `schemaPath`, the label and the run id. Resolves to
 * `{ fields, label, warnings }`. A missing Pi is not refused here; the job then fails with the
 * install message.
 */
export async function buildSeatJob(provider, { model = null, prompt, schemaPath, label, runId, cwd, requester }) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const { schema } = readTaskInputFiles(cwd, { outputSchema: schemaPath });
  const selection = await resolveModelSelection(provider, {
    model: model ?? undefined,
    effort: undefined,
    ...delegationOptions(provider, workspaceRoot),
    stored: null,
    cwd
  });
  const settings = readPiSettings(provider, workspaceRoot);
  const pi = findPi({ env: process.env, setting: settings.piPath });
  const built = buildTaskJobFields(
    {
      prompt: String(prompt).trim(),
      write: false,
      sandbox: "read-only",
      model: selection.model,
      effort: selection.effort,
      modelSource: selection.modelSource,
      effortSource: selection.effortSource,
      outputSchema: schema,
      allowQuestions: false,
      background: true,
      fresh: false,
      label,
      runId,
      threadId: null,
      force: false,
      piPath: pi?.script ?? settings.piPath,
      agentDir: settings.agentDir,
      versionWarning: pi ? piVersionWarning(pi.version) : null
    },
    { cwd, workspaceRoot, requester, provider }
  );
  return { ...built, warnings: selection.warnings ?? [] };
}

// The newest chain tip of this model in this session (of jobs without a session when none is
// set) that can be continued: the tip resume-last continues.
function resumeCandidate(store, provider, sessionId) {
  return (
    listJobViews(store, { sessionId, all: !sessionId, limit: 500 }).find(
      (view) => view.provider === provider.id && view.isTip && (view.row.session_id ?? null) === (sessionId ?? null) && view.resumable
    ) ?? null
  );
}

// The newest job of this model on a session file, whose model choice a resumed session keeps.
function newestOnThread(store, provider, threadId) {
  return listJobViews(store, { all: true, limit: 500 }).find((view) => view.provider === provider.id && view.row.thread_id === threadId) ?? null;
}

function selectionOf(view) {
  if (!view) {
    return null;
  }
  const { model = null, effort = null, modelSource = null, effortSource = null } = view.request ?? {};
  return storedSelection({ model, effort, modelSource, effortSource });
}

// Applies a resume's own choices to the successor the decision inserted, inside its transaction.
function applyResumeChoices(db, successorId, request) {
  const row = db.prepare("SELECT request_json FROM jobs WHERE id = ?").get(successorId);
  const merged = { ...JSON.parse(row.request_json), ...request };
  db.prepare("UPDATE jobs SET request_json = ?, model = ?, allow_questions = ? WHERE id = ?").run(
    JSON.stringify(merged),
    merged.model ?? null,
    merged.allowQuestions ? 1 : 0,
    successorId
  );
}

/** The text result of a finished task of model `provider`, ending with its version warning. */
export function renderTaskFor(provider) {
  return (view, { quotaNote = null } = {}) => {
    const request = view.request ?? {};
    const rendered = renderTaskResult(
      {
        rawOutput: view.row.result_text ?? "",
        failureMessage: view.row.error ?? "",
        structuredOutput: view.row.result_json ? JSON.parse(view.row.result_json) : null,
        structuredResultTooLarge: Boolean(view.row.result_json_too_large)
      },
      {
        title: view.row.title,
        jobId: view.id,
        write: Boolean(request.write),
        providerLabel: provider.label,
        worktreePath: request.worktree?.path ?? null,
        worktreeBranch: request.worktree?.branch ?? null,
        quotaNote
      }
    );
    return `${rendered}${notesText([request.versionWarning])}`;
  };
}

/**
 * Runs the task command of model `provider` as one store job. Pi is found, the model's readiness
 * and the effort are checked before the job exists, so a missing Pi, a missing key or a bad effort
 * exits with no job. `--write` runs with full access, because Pi has no sandbox.
 */
export async function handleTask(argv, provider) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["model", "effort", "cwd", "resume-thread", "label", "run-id", "output-schema", "prompt-file"],
    booleanOptions: ["json", "write", "resume-last", "resume", "fresh", "background", "allow-questions", "force", "worktree", "from-last-review"],
    stopAtFirstPositional: true
  });
  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const resumeLast = Boolean(options["resume-last"] || options.resume);
  const fresh = Boolean(options.fresh);
  const resumeThreadId = options["resume-thread"] ? String(options["resume-thread"]).trim() : null;
  if ([resumeLast, fresh, Boolean(resumeThreadId)].filter(Boolean).length > 1) {
    throw new Error("Choose only one of --resume/--resume-last, --resume-thread, and --fresh.");
  }
  const allowQuestions = Boolean(options["allow-questions"]);
  const files = readTaskInputFiles(cwd, { promptFile: options["prompt-file"] ?? null, outputSchema: options["output-schema"] ?? null, allowQuestions });
  if (files.prompt !== null && positionals.length > 0) {
    throw new Error("Give the prompt either as text or with --prompt-file, not both.");
  }
  let prompt = (files.prompt ?? (positionals.join(" ") || (await readStdinIfPiped()))).trim();
  // --from-last-review asks the model to address the newest finished review of this session, of
  // any provider; the prompt, when given, becomes the user's instructions in it.
  if (options["from-last-review"]) {
    const handoff = openWorkspaceStore(cwd);
    try {
      prompt = buildSessionReviewHandoff(handoff.store, { sessionId: getSessionId(), userRequest: prompt, rootDir: PLUGIN_ROOT });
    } finally {
      handoff.store.close();
    }
  }
  if (!prompt) {
    throw new Error("Provide a prompt or piped stdin.");
  }
  const worktree = Boolean(options.worktree);
  if (worktree && (resumeLast || resumeThreadId)) {
    throw new Error("--worktree starts a new job in a new worktree; a continued session runs where its job ran.");
  }
  // Every check that needs no provider runs before Pi is contacted and before any job exists.
  const bytes = Buffer.byteLength(prompt, "utf8");
  if (bytes > PROMPT_LIMIT_BYTES) {
    throw new PromptTooLargeError({ bytes });
  }
  const label = options.label === undefined ? null : String(options.label);
  if (label !== null && !LABEL_PATTERN.test(label)) {
    throw new InvalidLabelError({ label });
  }
  const outputSchema = files.schema;
  const { pi, settings, versionWarning } = requirePi(provider, workspaceRoot);

  const { stateDir, store } = openWorkspaceStore(cwd);
  let jobId;
  try {
    const requester = await readRequesterIdentity();
    const continued = resumeLast ? resumeCandidate(store, provider, requester.sessionId) : resumeThreadId ? newestOnThread(store, provider, resumeThreadId) : null;
    if (resumeLast && !continued) {
      throw new Error(`No previous ${provider.label} session was found for this session.`);
    }
    const missingThread = provider.missingThread?.(resumeLast ? continued.row.thread_id : resumeThreadId) ?? null;
    if (missingThread) {
      throw new Error(missingThread);
    }
    // A resumed session keeps the model and effort of the job it continues, except for a value
    // the command gives. An effort Pi does not know is refused here.
    const selection = await resolveModelSelection(provider, {
      model: options.model,
      effort: options.effort,
      ...delegationOptions(provider, workspaceRoot),
      stored: selectionOf(continued),
      cwd
    });
    for (const warning of selection.warnings ?? []) {
      process.stderr.write(`${warning}\n`);
    }
    requireModelReady(provider, pi, { model: selection.model, agentDir: settings.agentDir, cwd });
    if (versionWarning) {
      process.stderr.write(`${versionWarning}\n`);
    }
    const write = Boolean(options.write);
    const built = buildTaskJobFields(
      {
        prompt,
        write,
        // A write sandbox setting Pi cannot honour (workspace-write) becomes full access.
        sandbox: writeSandboxFor(workspaceRoot, write, { modes: provider.capabilities.sandboxModes }),
        model: selection.model,
        effort: selection.effort,
        modelSource: selection.modelSource,
        effortSource: selection.effortSource,
        outputSchema,
        allowQuestions,
        background: Boolean(options.background),
        fresh,
        label,
        runId: options["run-id"] ? String(options["run-id"]) : null,
        threadId: resumeThreadId,
        force: Boolean(options.force),
        piPath: pi.script,
        agentDir: settings.agentDir,
        versionWarning
      },
      { cwd, workspaceRoot, requester, provider }
    );
    let barrierJobId = null;
    let threadId = resumeThreadId;
    if (resumeLast) {
      // The continued job runs in the checkout of the job it continues, so it keeps that worktree.
      const { cwd: _cwd, outputSchema: _schema, worktree: _worktree, ...choices } = built.fields.request;
      const decided = decideNext(
        store,
        { resumeLast: { provider: provider.id, sessionId: requester.sessionId ?? null } },
        {
          action: "continue",
          message: prompt,
          requester,
          outputSchema,
          force: Boolean(options.force),
          withinDecision: (db, { won, successorId }) => {
            if (won) {
              applyResumeChoices(db, successorId, choices);
            }
          }
        }
      );
      if (!decided.won) {
        throw new Error(`Job ${decided.view?.id ?? continued.id} was already continued by ${decided.successorId}.`);
      }
      jobId = decided.successorId;
      barrierJobId = decided.barrierJobId ?? null;
      threadId = continued.row.thread_id;
    } else {
      // A worktree job's worktree exists before its row, so no scanner launches the job without
      // it. The job records its worktree, working folder and work line with the row itself.
      let jobFields = built.fields;
      let attached = null;
      if (worktree) {
        const newId = generateJobId(built.fields.kind ?? "job");
        try {
          attached = attachWorktree({ id: newId, workspaceRoot });
        } catch (error) {
          throw new Error(`The worktree of ${newId} could not be created, so no job was created: ${error.message}`);
        }
        const planned = { path: attached.worktreePath, branch: attached.worktreeBranch };
        jobFields = {
          ...built.fields,
          jobId: newId,
          cwd: planned.path,
          prompt: `${prompt}\n\nWork only inside ${planned.path}.`,
          request: { ...built.fields.request, worktree: planned }
        };
      }
      let created;
      try {
        created = createJob(store, jobFields, { label: built.label });
      } catch (error) {
        throw attached ? discardLaunchWorktree(workspaceRoot, attached, error) : error;
      }
      jobId = created.jobId;
      barrierJobId = created.barrierJobId ?? null;
    }
    if (barrierJobId) {
      process.stderr.write(`${overlapWarning(threadId, barrierJobId)}\n`);
    }
  } catch (error) {
    store.close();
    throw error;
  }

  await launchAndFollow({
    store,
    stateDir,
    jobId,
    background: Boolean(options.background),
    json: Boolean(options.json),
    backgroundText: (view) => `${view.row.title} started in the background as ${view.id}. Check /agent:status ${view.id} for progress.\n`,
    render: renderTaskFor(provider),
    timeoutMs: piFollowTimeoutMs()
  });
}

export const run = handleTask;

const CANDIDATE_STATES = new Set(["waiting", "interrupted", "completed", "failed", "cancelled"]);

/**
 * Prints one JSON object naming the job of model `provider` a resume would continue: the newest
 * chain tip of this session, in the order resume-last uses, that can be continued and is waiting,
 * interrupted, completed, failed or cancelled; `available: false` with null fields when there is
 * none.
 */
export async function handleResumeCandidate(argv, provider) {
  const { options } = parseCommandInput(argv, { valueOptions: ["cwd"], booleanOptions: ["json"] });
  const { store } = openWorkspaceStore(resolveCommandCwd(options));
  try {
    const sessionId = getSessionId() ?? null;
    const view =
      listJobViews(store, { sessionId, all: !sessionId, limit: 500 }).find(
        (entry) => entry.provider === provider.id && entry.isTip && (entry.row.session_id ?? null) === sessionId && entry.resumable && CANDIDATE_STATES.has(entry.state)
      ) ?? null;
    const reply = view
      ? { available: true, jobId: view.id, threadId: view.row.thread_id ?? null, label: view.label ?? null, status: view.state, provider: provider.id }
      : { available: false, jobId: null, threadId: null, label: null, status: null, provider: provider.id };
    process.stdout.write(`${JSON.stringify(reply)}\n`);
  } finally {
    store.close();
  }
}
