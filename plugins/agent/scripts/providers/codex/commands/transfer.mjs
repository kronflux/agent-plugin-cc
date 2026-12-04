import fs from "node:fs";
import path from "node:path";

import { outputCommandResult, parseCommandInput, resolveCommandCwd } from "../../../lib/companion-cli.mjs";
import { claudeProfileDir, getTranscriptPath, pluginManifestPath } from "../../../lib/host.mjs";
import { ensureStateDir, resolveStateDir } from "../../../lib/state.mjs";
import { writeConversationExport } from "../../../lib/transfer/conversation-export.mjs";
import { renderHandoff } from "../../../lib/transfer/handoff.mjs";
import { buildManifest } from "../../../lib/transfer/manifest.mjs";
import { readClaudeSession, resolveClaudeTranscript } from "../../../lib/transfer/sources/claude-code.mjs";
import { resolveWorkspaceRoot } from "../../../lib/workspace.mjs";
import {
  bareResumeCommand,
  importedThreadPointer,
  pointerResumeCommand,
  readTransferRecord,
  stageTranscriptSnapshot,
  transferMapDir,
  writeFileReplacing,
  writeTransferRecord
} from "../claude-session-transfer.mjs";
import { censusImportedThread, importExternalAgentSession, injectThreadPointer, locateThread, nameThread } from "../runtime.mjs";

export const usage = "transfer [--source <claude-jsonl>] [--json] [--no-map]";

const METHOD = "native-import";
const HOME_NOTE =
  "The thread exists only in that Codex home: run the resume command where Codex uses it (its CODEX_HOME folder, or ~/.codex when that is unset). If your Codex uses another home, for example through a profile manager, store it with `/agent:codex-setup --codex-home <folder>` and transfer again.";
const MAP_FILE = "HANDOFF.md";
const EXPORT_DIR = "conversation";
const MANIFEST_FILE = "manifest.json";
// What Codex's session import keeps from a Claude Code transcript and what it leaves out.
const IMPORTED = [
  "user text",
  "assistant text",
  "compact summaries, as user text",
  "tool calls, as tagged text naming the tool and its file argument",
  "tool results, as tagged text"
];
const DROPPED = [
  "tool call inputs other than the file argument",
  "thinking",
  "meta records",
  "sidechain records",
  "attachments",
  "system records",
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

function fidelityLine(manifest, census, { withMap }) {
  const users = census ? census.userMessages : "unknown";
  const assistants = census ? census.assistantMessages : "unknown";
  const toolCalls = Object.values(manifest.counts.toolCalls).reduce((total, count) => total + count, 0);
  const subagentTranscripts = manifest.resources.filter((resource) => resource.kind === "subagent-transcript").length;
  const line = `Codex thread contains ${users} user and ${assistants} assistant messages; tool calls and results appear in them only as tagged text. Not in the thread as structured records: ${toolCalls} tool calls, ${manifest.counts.thinkingBlocks} thinking blocks, ${subagentTranscripts} sub-agent transcripts.`;
  return withMap ? `${line} They are described in the handoff.` : line;
}

export function renderTransferResult(result) {
  const lines = [
    `Codex thread: ${result.threadId}`,
    `Codex home: ${result.codexHome ?? "unknown"}`,
    `Codex session file: ${result.rolloutPath ?? "unknown"}`
  ];
  if (result.reused) {
    lines.push("This session was already transferred; the transcript has not changed.");
  } else if (result.earlierThreadId) {
    lines.push(`Earlier transfer of this session: ${result.earlierThreadId}`);
  }
  lines.push(`Resume in Codex: ${result.resumeCommand}`);
  lines.push(HOME_NOTE);
  lines.push(result.mapPath ? `Handoff: ${result.mapPath}` : "Handoff: not written (--no-map)");
  lines.push(result.fidelity);
  for (const warning of result.warnings) {
    lines.push(`Warning: ${warning}`);
  }
  return `${lines.join("\n")}\n`;
}

// The name of the Codex thread: the session's title, or one that says where the thread came from.
function threadName(summary, sessionId) {
  if (summary.title) {
    return summary.title;
  }
  const day = typeof summary.endedAt === "string" ? summary.endedAt.slice(0, 10) : null;
  return `Claude Code session ${sessionId.slice(0, 8)}${day ? ` of ${day}` : ""}`;
}

function writeMapFiles(mapDir, manifest, excerpts, exportIndex) {
  writeFileReplacing(path.join(mapDir, MAP_FILE), renderHandoff(manifest, excerpts, { exportIndex, conversationNoun: "thread" }));
  writeFileReplacing(path.join(mapDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
}

/**
 * Transfers the Claude Code session to a Codex thread. The transcript is copied once; that copy is
 * hashed, imported and described. An unchanged session whose thread still exists reuses the
 * thread. Unless `noMap` is set, the handoff, the conversation export and the manifest are written
 * to their fixed folder before a pointer to the handoff is appended to a newly imported thread.
 */
export async function executeTransfer(cwd, options = {}) {
  const writeMap = !options.noMap;
  const profileDir = claudeProfileDir();
  const sourcePath = resolveClaudeTranscript(cwd, {
    source: options.source,
    profileDir,
    transcriptPath: getTranscriptPath()
  });
  const sessionId = path.basename(sourcePath, ".jsonl");
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const stateDir = resolveStateDir(workspaceRoot);
  const mapDir = transferMapDir(stateDir, sessionId);
  const mapPath = path.join(mapDir, MAP_FILE);

  const snapshot = stageTranscriptSnapshot(sourcePath);
  let record = null;
  let reused = false;
  let imported = null;
  let located = null;
  let census = null;
  let summary;
  let stagedCopyRemoved = false;
  let exportIndex = null;
  let exportWarning = null;
  try {
    summary = await readClaudeSession(sourcePath, { snapshot, profileDir });
    // Codex imports nothing from a transcript without messages and then reports no thread.
    const counts = summary.counts ?? {};
    const toolCalls = Object.values(counts.toolCalls ?? {}).reduce((total, count) => total + count, 0);
    if ((counts.userTurns ?? 0) + (counts.assistantMessages ?? 0) + (counts.compactions ?? 0) + toolCalls === 0) {
      throw new Error(`The Claude session in ${sourcePath} holds no messages, summaries or tool calls, so there is nothing to transfer.`);
    }
    if (writeMap) {
      // The export reads the snapshot, so its line numbers match the manifest's.
      ensureStateDir(workspaceRoot);
      try {
        exportIndex = await writeConversationExport(snapshot.path, path.join(mapDir, EXPORT_DIR), { subagents: summary.subagents, sourcePath });
      } catch (error) {
        exportWarning = `The conversation export could not be written: ${errorMessage(error)}`;
      }
    }
    record = readTransferRecord(stateDir, sessionId);
    // The thread is looked up in the Codex home in use now, so a transfer made into another home
    // is not reused.
    located = record && record.sourceSha256 === snapshot.sha256 ? await locateThread(cwd, record.threadId) : null;
    reused = Boolean(located);
    if (!reused) {
      imported = await importExternalAgentSession(cwd, { sourcePath: snapshot.path, contentSha256: snapshot.sha256 });
      census = await censusImportedThread(cwd, imported.threadId);
    }
  } finally {
    stagedCopyRemoved = snapshot.cleanup();
  }

  const threadId = reused ? record.threadId : imported.threadId;
  const codexHome = reused ? located.codexHome : imported.codexHome;
  const rolloutPath = reused ? located.rolloutPath : imported.rolloutPath;
  const warnings = [...(imported?.warnings ?? [])];
  if (exportWarning) {
    warnings.push(exportWarning);
  }
  if (!stagedCopyRemoved) {
    warnings.push(`The temporary copy of the transcript could not be removed: ${snapshot.path}`);
  }
  const target = {
    agent: "codex",
    agentDisplayName: "Codex",
    agentVersion: imported?.codexVersion ?? null,
    threadId,
    home: codexHome,
    sessionFile: rolloutPath,
    method: METHOD,
    resumeCommand: writeMap ? pointerResumeCommand(threadId, mapPath) : bareResumeCommand(threadId),
    importId: imported?.importId ?? null,
    staged: true,
    stagedCopyRemoved,
    pointerInjected: false,
    imported: IMPORTED,
    dropped: DROPPED,
    warnings
  };
  const build = () => buildManifest(summary, target, { toolVersion: pluginVersion() });

  if (writeMap) {
    ensureStateDir(workspaceRoot);
    writeMapFiles(mapDir, build(), summary.excerpts, exportIndex);
  }

  let pointer;
  if (!writeMap) {
    target.resumeCommand = bareResumeCommand(threadId);
    pointer = reused ? (record.pointer ?? null) : "none";
  } else if (reused && record.pointer === "injected" && record.pointerFile === MAP_FILE) {
    pointer = "injected";
    target.pointerInjected = true;
    target.resumeCommand = bareResumeCommand(threadId);
  } else if (reused && record.pointer !== "injected") {
    pointer = record.pointer ?? null;
  } else {
    // A new thread, or a reused one whose pointer names a document this version no longer
    // writes, such as SESSION-MAP.md, gets a pointer to the handoff.
    try {
      await injectThreadPointer(cwd, threadId, importedThreadPointer(mapPath));
      target.pointerInjected = true;
      target.resumeCommand = bareResumeCommand(threadId);
      pointer = "injected";
    } catch (error) {
      warnings.push(`The pointer could not be added to the thread: ${errorMessage(error)}`);
      pointer = "printed";
    }
  }

  // Codex 0.169.0 stores no name for an imported thread, so its list shows the first record of the
  // transcript. The name is set here, after everything else that touches the thread.
  if (imported) {
    try {
      await nameThread(cwd, threadId, threadName(summary, sessionId));
    } catch (error) {
      warnings.push(`The thread could not be named: ${errorMessage(error)}`);
    }
  }

  const manifest = build();
  if (writeMap) {
    writeMapFiles(mapDir, manifest, summary.excerpts, exportIndex);
  }

  const earlierThreadId = !reused && record ? record.threadId : null;
  const recordCensus = reused ? (record.census ?? null) : census;
  ensureStateDir(workspaceRoot);
  writeTransferRecord(stateDir, {
    sessionId,
    sourcePath,
    sourceSha256: snapshot.sha256,
    threadId,
    previousThreadIds: reused
      ? record.previousThreadIds
      : record
        ? [...new Set([record.threadId, ...(record.previousThreadIds ?? [])])].filter((id) => id !== threadId)
        : [],
    method: METHOD,
    codexHome,
    rolloutPath,
    importedAt: reused ? record.importedAt : new Date().toISOString(),
    mapDir: writeMap ? mapDir : (record?.mapDir ?? null),
    pointer,
    pointerFile: pointer === "injected" ? MAP_FILE : null,
    census: recordCensus
  });

  const result = {
    threadId,
    codexHome,
    rolloutPath,
    reused,
    earlierThreadId,
    resumeCommand: target.resumeCommand,
    mapPath: writeMap ? mapPath : null,
    fidelity: fidelityLine(manifest, recordCensus, { withMap: writeMap }),
    warnings: manifest.fidelity.warnings
  };
  return { payload: manifest, rendered: renderTransferResult(result) };
}

export async function handleTransfer(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "source"],
    booleanOptions: ["json", "no-map"]
  });
  if (positionals.length > 0) {
    throw new Error(`Unexpected argument: ${positionals[0]}. Usage: ${usage}`);
  }

  const cwd = resolveCommandCwd(options);
  const { payload, rendered } = await executeTransfer(cwd, {
    source: options.source,
    noMap: Boolean(options["no-map"])
  });
  outputCommandResult(payload, rendered, options.json);
}

export const run = handleTransfer;
