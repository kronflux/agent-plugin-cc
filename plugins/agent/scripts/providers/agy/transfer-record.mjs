import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { transfersDir, writeFileReplacing } from "../codex/claude-session-transfer.mjs";

// The record of a Claude Code session transferred into an Antigravity conversation, kept at
// <state>/transfers/agy/<session>.json beside the Codex records of <state>/transfers/.

const RECORD_SCHEMA = 1;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function checkedSessionId(sessionId) {
  if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error(`Not a usable Claude session id: ${sessionId}`);
  }
  return sessionId;
}

/** The folder where agy's CLI keeps its data: <home>/.gemini/antigravity-cli. */
export function agyHome() {
  return path.join(os.homedir(), ".gemini", "antigravity-cli");
}

/** The file in which agy keeps the conversation `id`. */
export function agyConversationFile(id) {
  return path.join(agyHome(), "conversations", `${id}.db`);
}

/**
 * The folder of the session's Antigravity handoff and conversation export. It is not the Codex
 * transfer's folder, so an Antigravity transfer never rewrites the handoff a Codex thread names.
 */
export function agyTransferDir(stateDir, sessionId) {
  return path.join(transfersDir(stateDir), "agy", checkedSessionId(sessionId));
}

function agyRecordPath(stateDir, sessionId) {
  return path.join(transfersDir(stateDir), "agy", `${checkedSessionId(sessionId)}.json`);
}

/** The Antigravity transfer record of the session, or null when there is none or it is unreadable. */
export function readAgyTransferRecord(stateDir, sessionId) {
  let record;
  try {
    record = JSON.parse(fs.readFileSync(agyRecordPath(stateDir, sessionId), "utf8"));
  } catch {
    return null;
  }
  return record && record.schema === RECORD_SCHEMA && typeof record.conversationId === "string" ? record : null;
}

/**
 * Writes the Antigravity transfer record, schema 1: the real transcript path and the hash of the
 * copy that was described, the conversation and the plugin job that seeded it, agy's data folder
 * and the conversation's file there, the time, and the handoff document.
 */
export function writeAgyTransferRecord(stateDir, record) {
  const value = {
    schema: RECORD_SCHEMA,
    sessionId: checkedSessionId(record.sessionId),
    sourcePath: record.sourcePath,
    sourceSha256: record.sourceSha256,
    conversationId: record.conversationId,
    jobId: record.jobId ?? null,
    home: record.home ?? null,
    conversationFile: record.conversationFile ?? null,
    transferredAt: record.transferredAt,
    handoffPath: record.handoffPath ?? null
  };
  const file = agyRecordPath(stateDir, value.sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileReplacing(file, `${JSON.stringify(value, null, 2)}\n`);
  return value;
}
