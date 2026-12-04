import fs from "node:fs";
import path from "node:path";

import { outputCommandResult, parseCommandInput, resolveCommandCwd } from "../../../lib/companion-cli.mjs";
import { claudeProfileDir, getTranscriptPath, pluginManifestPath, readRequesterIdentity } from "../../../lib/host.mjs";
import { delegationOptions, resolveModelSelection } from "../../../lib/model-selection.mjs";
import { createJob, ensureStateDir, readJobView, resolveStateDir } from "../../../lib/state.mjs";
import { openStoreRetrying } from "../../../lib/store.mjs";
import { launchWorker } from "../../../lib/task-launch.mjs";
import { waitForJob } from "../../../lib/tracked-jobs.mjs";
import { writeConversationExport } from "../../../lib/transfer/conversation-export.mjs";
import { renderHandoff } from "../../../lib/transfer/handoff.mjs";
import { buildManifest } from "../../../lib/transfer/manifest.mjs";
import { readClaudeSession, resolveClaudeTranscript } from "../../../lib/transfer/sources/claude-code.mjs";
import { sanitizeAgentText } from "../../../lib/untrusted.mjs";
import { resolveWorkspaceRoot } from "../../../lib/workspace.mjs";
import { stageTranscriptSnapshot, writeFileReplacing } from "../../codex/claude-session-transfer.mjs";
import { agyProvider } from "../index.mjs";
import { ensureAgyAvailable, readAgySavedModel, readAgyTurnTimeoutMs } from "../runtime.mjs";
import { agyConversationFile, agyHome, agyTransferDir, readAgyTransferRecord, writeAgyTransferRecord } from "../transfer-record.mjs";
import { buildTaskJobFields } from "./task.mjs";

export const usage = "transfer [--source <claude-jsonl>] [--model <id>] [--effort <level>] [--json]";

const METHOD = "seeded";
const HANDOFF_FILE = "HANDOFF.md";
const EXPORT_DIR = "conversation";
const MANIFEST_FILE = "manifest.json";
const HOME_NOTE = "The conversation exists only in this Antigravity data folder, so run the resume command from that same Windows account.";

/** The opening of the seed turn's prompt; the whole handoff document follows it. */
export const AGY_SEED_PROMPT = [
  "You are taking over a Claude Code session. The handoff document below describes it: the project folder, the last user request, the current state, the open items, the compaction summaries, the recent activity with its tool calls and results, and where the full record of the conversation is.",
  "Read the handoff. Change nothing in this turn: do not edit, create or delete files and do not run commands.",
  "Reply with the current state as you understand it, the next step you would take, and any question you have before you continue."
].join("\n");

// What the seeded conversation holds of the Claude Code session, and what only the documents hold.
const IMPORTED = ["the handoff document, as the first user message", "Antigravity's reading of it, as the first answer"];
const DROPPED = [
  "the conversation itself, which the conversation export holds",
  "tool calls and results other than the recent activity in the handoff",
  "thinking",
  "sub-agent transcripts",
  "attachments",
  "original timestamps"
];

function pluginVersion() {
  try {
    return JSON.parse(fs.readFileSync(pluginManifestPath(), "utf8")).version ?? null;
  } catch {
    return null;
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The command that continues the conversation in agy with the folders the seed turn could read:
 * the transfer folder and, when given, the transcript's folder, which holds the stored tool
 * results the handoff names.
 */
export function agyResumeCommand(conversationId, transferDir, transcriptDir = null) {
  return `agy --conversation ${conversationId} --add-dir "${transferDir}"${transcriptDir ? ` --add-dir "${transcriptDir}"` : ""}`;
}

// The job label of a transfer: transfer- and the first eight characters of the session id.
function transferLabel(sessionId) {
  return `transfer-${sessionId.slice(0, 8).toLowerCase().replace(/[^a-z0-9-]/g, "-")}`;
}

function fidelityLine(manifest) {
  const toolCalls = Object.values(manifest.counts.toolCalls).reduce((total, count) => total + count, 0);
  const subagentTranscripts = manifest.resources.filter((resource) => resource.kind === "subagent-transcript").length;
  return `Antigravity conversation contains the handoff as its first message and Antigravity's reading as its first answer. Described only in the handoff and the conversation export: ${toolCalls} tool calls, ${manifest.counts.thinkingBlocks} thinking blocks, ${manifest.counts.compactions} compactions, ${subagentTranscripts} sub-agent transcripts.`;
}

export function renderAgyTransferResult(result) {
  const lines = [
    `Antigravity conversation: ${result.conversationId}`,
    `Antigravity folder: ${result.home}`,
    `Conversation file: ${result.conversationFile}`
  ];
  if (result.reused) {
    lines.push("This session was already transferred; the transcript has not changed.");
  }
  lines.push(`Resume in Antigravity: ${result.resumeCommand}`);
  lines.push(HOME_NOTE);
  lines.push(result.jobId ? `Plugin job: ${result.jobId} (continue it here with /agent:resume ${result.jobId})` : "Plugin job: unknown");
  lines.push(`Handoff: ${result.handoffPath}`);
  lines.push(result.fidelity);
  for (const warning of result.warnings) {
    lines.push(`Warning: ${warning}`);
  }
  lines.push("Antigravity's reading:");
  lines.push(result.reading ? sanitizeAgentText(String(result.reading)).trimEnd() : "(not available)");
  return `${lines.join("\n")}\n`;
}

// The answer of a job recorded in the workspace store, or null when the job or its answer is gone.
function recordedAnswer(stateDir, jobId) {
  if (!jobId || !fs.existsSync(path.join(stateDir, "store"))) {
    return null;
  }
  try {
    const store = openStoreRetrying(stateDir);
    try {
      return readJobView(store, jobId)?.row.result_text ?? null;
    } finally {
      store.close();
    }
  } catch {
    return null;
  }
}

/**
 * Runs the seed turn as one foreground, read-only Antigravity job of the workspace store, in
 * `runCwd`, with `addDirs` as agy's extra read folders. Returns the job id and its view once the
 * job has ended; throws when the wait ends first.
 */
async function runSeedJob(cwd, { runCwd, prompt, label, addDirs, model, effort, json }) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  ensureAgyAvailable(runCwd);
  const stateDir = resolveStateDir(workspaceRoot);
  const store = openStoreRetrying(stateDir);
  let jobId;
  try {
    const requester = await readRequesterIdentity();
    const selection = await resolveModelSelection(agyProvider, {
      model,
      effort,
      ...delegationOptions(agyProvider, workspaceRoot),
      stored: null,
      cwd
    });
    for (const warning of selection.warnings ?? []) {
      process.stderr.write(`${warning}\n`);
    }
    const built = buildTaskJobFields(
      {
        prompt,
        write: false,
        sandbox: "read-only",
        model: selection.model,
        effort: selection.effort,
        modelSource: selection.modelSource,
        effortSource: selection.effortSource,
        providerModel: selection.model ? null : readAgySavedModel(),
        background: false,
        label
      },
      { cwd: runCwd, workspaceRoot: runCwd, requester }
    );
    const fields = { ...built.fields, title: "Antigravity Transfer", request: { ...built.fields.request, addDirs } };
    jobId = createJob(store, fields, { label: built.label }).jobId;
  } catch (error) {
    store.close();
    throw error;
  }
  try {
    await launchWorker(store, stateDir, jobId);
  } catch (error) {
    // A refused or failed launch leaves the job queued for the next scan.
    process.stderr.write(`The worker of ${jobId} did not start (${errorMessage(error)}); the next scan launches it.\n`);
  } finally {
    store.close();
  }
  // The job log is not streamed: the report prints Antigravity's reading once, and a streamed log
  // would print it a second time in the command output.
  if (!json) {
    process.stderr.write(`Seeding the Antigravity conversation with job ${jobId}.\n`);
  }
  const waited = await waitForJob(stateDir, jobId, {
    until: "end",
    timeoutMs: readAgyTurnTimeoutMs() + 60000,
    onLog: null,
    deliver: true
  });
  if (waited.timedOut || !waited.view) {
    throw new Error(`The Antigravity seed turn, job ${jobId}, is still running, so no transfer was recorded. Check /agent:status ${jobId} and transfer again once it has ended.`);
  }
  return { jobId, view: waited.view };
}

// The conversation the seed job created; throws, naming the job, when the job failed, reported no
// conversation, or agy has no file for that conversation.
function seededConversation({ jobId, view }) {
  const failed = (reason) => new Error(`The Antigravity seed turn, job ${jobId}, ${reason}. No transfer was recorded. See the turn's log with /agent:result ${jobId}, check Antigravity with /agent:agy-setup, then transfer again.`);
  if (view.state !== "completed") {
    const answer = sanitizeAgentText(String(view.row.result_text ?? "")).trim();
    const detail = answer ? `; Antigravity answered: ${answer.length > 2000 ? `${answer.slice(0, 2000)}…` : answer}` : "";
    throw failed(`ended ${view.state}: ${view.row.error || "no error was recorded"}${detail}`);
  }
  const conversationId = view.row.thread_id ?? null;
  if (!conversationId) {
    throw failed("ended without a conversation id");
  }
  const conversationFile = agyConversationFile(conversationId);
  if (!fs.existsSync(conversationFile)) {
    throw failed(`reported conversation ${conversationId}, but its file ${conversationFile} does not exist`);
  }
  return { conversationId, conversationFile, reading: view.row.result_text ?? "" };
}

/**
 * Transfers the Claude Code session into an Antigravity conversation. The transcript is copied
 * once; that copy is hashed, read and described in the handoff, the conversation export and the
 * manifest of the session's transfer folder. An unchanged session whose conversation file still
 * exists reuses the conversation. Otherwise one read-only agy job reads the handoff and starts the
 * conversation; the record is written only when that job completed with a conversation that agy
 * keeps a file for.
 */
export async function executeAgyTransfer(cwd, options = {}) {
  const profileDir = claudeProfileDir();
  const sourcePath = resolveClaudeTranscript(cwd, {
    source: options.source,
    profileDir,
    transcriptPath: getTranscriptPath()
  });
  const sessionId = path.basename(sourcePath, ".jsonl");
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const stateDir = resolveStateDir(workspaceRoot);
  const transferDir = agyTransferDir(stateDir, sessionId);
  const handoffPath = path.join(transferDir, HANDOFF_FILE);
  const home = agyHome();

  const snapshot = stageTranscriptSnapshot(sourcePath);
  let summary;
  let exportIndex = null;
  let exportWarning = null;
  let stagedCopyRemoved = false;
  try {
    summary = await readClaudeSession(sourcePath, { snapshot, profileDir });
    const counts = summary.counts ?? {};
    const toolCalls = Object.values(counts.toolCalls ?? {}).reduce((total, count) => total + count, 0);
    if ((counts.userTurns ?? 0) + (counts.assistantMessages ?? 0) + (counts.compactions ?? 0) + toolCalls === 0) {
      throw new Error(`The Claude session in ${sourcePath} holds no messages, summaries or tool calls, so there is nothing to transfer.`);
    }
    ensureStateDir(workspaceRoot);
    try {
      exportIndex = await writeConversationExport(snapshot.path, path.join(transferDir, EXPORT_DIR), { subagents: summary.subagents, sourcePath });
    } catch (error) {
      exportWarning = `The conversation export could not be written: ${errorMessage(error)}`;
    }
  } finally {
    stagedCopyRemoved = snapshot.cleanup();
  }

  const warnings = [];
  if (exportWarning) {
    warnings.push(exportWarning);
  }
  if (!stagedCopyRemoved) {
    warnings.push(`The temporary copy of the transcript could not be removed: ${snapshot.path}`);
  }
  const record = readAgyTransferRecord(stateDir, sessionId);
  const reused = Boolean(record && record.sourceSha256 === snapshot.sha256 && fs.existsSync(agyConversationFile(record.conversationId)));
  const target = {
    agent: "agy",
    agentDisplayName: "Antigravity",
    agentVersion: null,
    threadId: reused ? record.conversationId : null,
    home,
    sessionFile: reused ? agyConversationFile(record.conversationId) : null,
    method: METHOD,
    resumeCommand: reused ? agyResumeCommand(record.conversationId, transferDir, path.dirname(sourcePath)) : null,
    importId: null,
    staged: true,
    stagedCopyRemoved,
    pointerInjected: false,
    jobId: reused ? (record.jobId ?? null) : null,
    imported: IMPORTED,
    dropped: DROPPED,
    warnings
  };
  const build = () => buildManifest(summary, target, { toolVersion: pluginVersion() });
  const writeDocuments = () => {
    const manifest = build();
    const handoff = renderHandoff(manifest, summary.excerpts, { exportIndex });
    writeFileReplacing(handoffPath, handoff);
    writeFileReplacing(path.join(transferDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
    return { manifest, handoff };
  };

  let { manifest, handoff } = writeDocuments();
  let reading;
  if (reused) {
    reading = recordedAnswer(stateDir, record.jobId);
  } else {
    const sessionCwd = typeof summary.cwd === "string" && summary.cwd && fs.existsSync(summary.cwd) ? summary.cwd : cwd;
    const seed = await runSeedJob(cwd, {
      runCwd: sessionCwd,
      prompt: `${AGY_SEED_PROMPT}\n\n${handoff}`,
      label: transferLabel(sessionId),
      addDirs: [transferDir, path.dirname(sourcePath)],
      model: options.model,
      effort: options.effort,
      json: Boolean(options.json)
    });
    const seeded = seededConversation(seed);
    reading = seeded.reading;
    Object.assign(target, {
      threadId: seeded.conversationId,
      sessionFile: seeded.conversationFile,
      resumeCommand: agyResumeCommand(seeded.conversationId, transferDir, path.dirname(sourcePath)),
      jobId: seed.jobId
    });
    ({ manifest } = writeDocuments());
    writeAgyTransferRecord(stateDir, {
      sessionId,
      sourcePath,
      sourceSha256: snapshot.sha256,
      conversationId: seeded.conversationId,
      jobId: seed.jobId,
      home,
      conversationFile: seeded.conversationFile,
      transferredAt: new Date().toISOString(),
      handoffPath
    });
  }

  const rendered = renderAgyTransferResult({
    conversationId: target.threadId,
    home,
    conversationFile: target.sessionFile,
    reused,
    resumeCommand: target.resumeCommand,
    jobId: target.jobId,
    handoffPath,
    fidelity: fidelityLine(manifest),
    warnings: manifest.fidelity.warnings,
    reading
  });
  return { payload: manifest, rendered };
}

export async function handleAgyTransfer(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "source", "model", "effort"],
    booleanOptions: ["json"]
  });
  if (positionals.length > 0) {
    throw new Error(`Unexpected argument: ${positionals[0]}. Usage: ${usage}`);
  }
  const cwd = resolveCommandCwd(options);
  const { payload, rendered } = await executeAgyTransfer(cwd, {
    source: options.source,
    model: options.model,
    effort: options.effort,
    json: Boolean(options.json)
  });
  outputCommandResult(payload, rendered, options.json);
}

export const run = handleAgyTransfer;
