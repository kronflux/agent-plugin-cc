import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { redactSecrets } from "../../redact.mjs";

// The only module that knows the layout of a Claude Code profile: where its transcripts are and
// which files beside them belong to a session. Callers pass the profile folder in. File functions
// are called through the `fs` object, so tests can replace them.

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function realpathOrNull(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function resolveUserPath(cwd, value) {
  const text = String(value);
  if (text === "~") {
    return os.homedir();
  }
  if (text.startsWith("~/") || text.startsWith("~\\")) {
    return path.join(os.homedir(), text.slice(2));
  }
  return path.resolve(cwd, text);
}

/**
 * The transcript a transfer reads: `source` resolved against `cwd`, else the recorded
 * `transcriptPath`. It must be an existing `.jsonl` file under `<profileDir>/projects`; the
 * returned path is its real path.
 */
export function resolveClaudeTranscript(cwd, { source = null, profileDir, transcriptPath = null } = {}) {
  const requested = source || transcriptPath;
  if (!requested) {
    throw new Error("No Claude Code transcript was recorded for this session; pass --source <path>.");
  }
  const candidate = resolveUserPath(cwd, requested);
  const projectsDir = path.join(profileDir, "projects");
  const reject = () => new Error(`${candidate} is not a Claude Code transcript under ${projectsDir}.`);
  if (path.extname(candidate) !== ".jsonl") {
    throw reject();
  }
  const real = realpathOrNull(candidate);
  const projectsReal = realpathOrNull(projectsDir);
  if (real === null || projectsReal === null || !isInside(projectsReal, real) || !fs.statSync(real).isFile()) {
    throw reject();
  }
  return real;
}

const AGENT = "claude-code";
const AGENT_DISPLAY_NAME = "Claude Code";
const HASH_LIMIT_BYTES = 50 * 1024 * 1024;
const LAST_REQUEST_CHARS = 200;
const COMMAND_CHARS = 160;
const COMMAND_LIMIT = 30;
const DESCRIPTION_CHARS = 200;
const OPEN_ITEM_CHARS = 200;
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);
const THINKING_BLOCKS = new Set(["thinking", "redacted_thinking"]);
// The longest text an excerpt keeps; the handoff cuts each kind further to its own budget.
const EXCERPT_CHARS = 20000;
// The longest string a tool input keeps inside an excerpt.
const INPUT_STRING_CHARS = 4000;
const RECENT_EVENTS = 40;
const RECENT_KINDS = new Set(["user", "assistant", "tool-call", "tool-result"]);
// User text that Claude Code writes for a slash command or its output, not a request.
const COMMAND_MARKUP = /^\s*<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat)>/;
const TRANSFER_COMMAND = /<command-name>\/?agent:(codex|agy)-transfer<\/command-name>/;
// A tool result names its stored output by a path into the session's tool-results folder. The
// folder name is found first and the path is widened from it to the nearest boundaries, because a
// pattern that starts with an open character class restarts at every position of a long word.
const STORED_RESULT_MARKER = /tool-results[\\/]/;
const PATH_BOUNDARY = /[\s"'<>`]/;

// For each resource kind: how it ties to the session, its format, and one way to read it.
const READ_HINTS = {
  transcript:
    "The session's own transcript; its file name is the session id. JSON Lines; each line is one record; `type` is `user` or `assistant`; a tool call is a content block with `type: tool_use`; its result is the next `user` record's `tool_result` block with the same `tool_use_id`. Line numbers in this map count lines of this file as of the snapshot.",
  "subagent-transcript":
    "A sub-agent the session started; it lies in the session's `subagents` folder and its records carry `isSidechain: true`. JSON Lines with the same record kinds as the main transcript; read it like the main transcript.",
  "subagent-meta":
    "Describes the sub-agent transcript with the same base name. JSON; read the keys `agentType`, `name` and `description`.",
  "tool-result":
    "Tool output too long for the transcript, in the session's `tool-results` folder; a `tool_result` block in the transcript names the file. Plain text or JSON, one file per tool result; open a file by the name a `tool_result` block gives.",
  "file-history":
    "Copies of files taken before the session edited them; the folder name is the session id. Raw file copies named `<hash>@v<n>`; the transcript's `file-history-snapshot` records map each edited path to its `backupFileName`.",
  "session-env":
    "Environment scripts that start hooks wrote for the session; the folder name is the session id. Shell `export` lines; they may hold secrets, so do not print them.",
  "prompt-history":
    "The profile's prompt history; lines whose `sessionId` is this session's id belong to it. JSON Lines with `display`, `pastedContents`, `timestamp`, `project` and `sessionId`; filter the lines by `sessionId`.",
  paste:
    "Text pasted into a prompt of this session; the file name is the `contentHash` that a prompt-history line of this session names. Plain text; open the file to see the pasted text.",
  "shell-snapshot":
    "Shell state captured for commands; tied only by time, because its name holds the epoch milliseconds when it was taken, which fall within the session. A shell script restoring aliases, functions and options; read it as text.",
  task: "Task list state; the folder name holds the first 8 hex digits of the session id. Mostly empty folders; a `.session-list` file holds one `session-<8 hex>` line.",
  team: "A team the session led; the folder name holds the first 8 hex digits of the session id. `config.json` lists the members and `inboxes/<agent-name>.json` holds each member's messages as a JSON array.",
  notes:
    "Session notes a hook wrote; the file name holds the date and the first 8 hex digits of the session id. Markdown with the sections Tasks, Files Modified, Tools Used, Stats, Notes for Next Session and Context to Load."
};

const PROFILE_NOTES = Object.freeze([
  Object.freeze({ name: "state", note: "not tied to a session; holds tool discovery results; nothing to read for this work" }),
  Object.freeze({ name: "sessions", note: "registry of running Claude Code processes; it holds key files; do not read it" })
]);

// Redacts, flattens whitespace and cuts session text to `limit` characters.
function excerpt(text, limit) {
  if (typeof text !== "string") {
    return null;
  }
  const flat = redactSecrets(text).replace(/\s+/g, " ").trim();
  return flat.length > limit ? flat.slice(0, limit) : flat;
}

function statOrNull(target) {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

function hashFile(file) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(64 * 1024);
    for (let read = fs.readSync(fd, buffer, 0, buffer.length, null); read > 0; read = fs.readSync(fd, buffer, 0, buffer.length, null)) {
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

// The first line of a file parsed as JSON, read from its first 64 KiB; null when it is not JSON.
function readFirstRecord(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const buffer = Buffer.alloc(64 * 1024);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, read).toString("utf8");
    const end = text.indexOf("\n");
    return JSON.parse(end === -1 ? text : text.slice(0, end));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

function contentBlocks(record) {
  const content = record.message?.content;
  return Array.isArray(content) ? content.filter((block) => block && typeof block === "object") : [];
}

function messageText(record) {
  const content = record.message?.content;
  if (typeof content === "string") {
    return content;
  }
  return contentBlocks(record)
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function editedPath(input) {
  const value = input?.file_path ?? input?.notebook_path ?? input?.path;
  return typeof value === "string" && value ? value : null;
}

// What the map needs from the transcript, collected one record at a time.
function createTranscriptCensus() {
  return {
    recordCount: 0,
    unparseableLines: 0,
    title: null,
    cwd: null,
    gitBranch: null,
    gitCommit: null,
    agentVersion: null,
    startedAt: null,
    endedAt: null,
    model: null,
    effort: null,
    permissionMode: null,
    counts: { userTurns: 0, assistantMessages: 0, toolCalls: {}, toolErrors: 0, thinkingBlocks: 0, compactions: 0, attachments: 0, images: 0 },
    lastRequest: null,
    commands: [],
    edits: new Map(),
    backups: new Map(),
    lastTodo: null,
    subagentCalls: [],
    resultIds: new Set(),
    agentResults: new Set(),
    toolNames: new Map(),
    // Raw texts, redacted and cut only when the excerpts are built, so a long transcript is not
    // redacted twice.
    excerpts: { lastRequest: null, currentState: null, compactions: [], recent: [], lastError: null }
  };
}

function noteBackup(census, filePath, backupFileName) {
  if (typeof filePath !== "string" || !filePath) {
    return;
  }
  if (typeof backupFileName === "string" && backupFileName) {
    census.backups.set(filePath, backupFileName);
  } else if (!census.backups.has(filePath)) {
    census.backups.set(filePath, null);
  }
}

function addRecord(census, record, line) {
  if (typeof record.timestamp === "string") {
    census.startedAt ??= record.timestamp;
    census.endedAt = record.timestamp;
  }
  for (const [field, key] of [
    ["cwd", "cwd"],
    ["gitBranch", "gitBranch"],
    ["version", "agentVersion"]
  ]) {
    if (typeof record[field] === "string" && record[field]) {
      census[key] = record[field];
    }
  }
  const commit = record.gitCommit ?? record.git?.commit;
  if (typeof commit === "string" && commit) {
    census.gitCommit = commit;
  }
  const title = record.customTitle ?? record.aiTitle;
  if (typeof title === "string" && title) {
    census.title = title;
  }
  if (record.type === "permission-mode" && typeof record.permissionMode === "string") {
    census.permissionMode = record.permissionMode;
  }

  switch (record.type) {
    case "user":
      addUserRecord(census, record, line);
      break;
    case "assistant":
      addAssistantRecord(census, record, line);
      break;
    case "system":
      if (record.subtype === "compact_boundary") {
        census.counts.compactions += 1;
      }
      break;
    case "attachment":
      census.counts.attachments += 1;
      break;
    case "file-history-snapshot": {
      const backups = record.snapshot?.trackedFileBackups;
      if (backups && typeof backups === "object") {
        for (const [filePath, backup] of Object.entries(backups)) {
          noteBackup(census, filePath, backup?.backupFileName);
        }
      }
      break;
    }
    case "file-history-delta":
      noteBackup(census, record.path ?? record.filePath ?? record.backup?.filePath, record.backup?.backupFileName);
      break;
    default:
      break;
  }
}

function addUserRecord(census, record, line) {
  if (typeof record.permissionMode === "string" && record.permissionMode) {
    census.permissionMode = record.permissionMode;
  }
  let hasToolResult = false;
  for (const block of contentBlocks(record)) {
    if (block.type === "tool_result") {
      hasToolResult = true;
      if (typeof block.tool_use_id === "string") {
        census.resultIds.add(block.tool_use_id);
      }
      if (block.is_error === true) {
        census.counts.toolErrors += 1;
      }
    } else if (block.type === "image") {
      census.counts.images += 1;
    }
  }
  const agentId = record.toolUseResult?.agentId;
  if (typeof agentId === "string" && agentId) {
    census.agentResults.add(agentId);
  }
  if (record.isMeta || record.isSidechain || record.isCompactSummary || hasToolResult) {
    return;
  }
  const text = messageText(record);
  if (text.trim()) {
    census.counts.userTurns += 1;
    census.lastRequest = { text: excerpt(text, LAST_REQUEST_CHARS), line };
  }
}

function addAssistantRecord(census, record, line) {
  if (record.isSidechain) {
    return;
  }
  if (typeof record.message?.model === "string" && record.message.model) {
    census.model = record.message.model;
  }
  if (typeof record.effort === "string" && record.effort) {
    census.effort = record.effort;
  }
  if (messageText(record).trim()) {
    census.counts.assistantMessages += 1;
  }
  for (const block of contentBlocks(record)) {
    if (THINKING_BLOCKS.has(block.type)) {
      census.counts.thinkingBlocks += 1;
    } else if (block.type === "image") {
      census.counts.images += 1;
    } else if (block.type === "tool_use" && typeof block.name === "string") {
      addToolUse(census, block, line);
    }
  }
}

function addToolUse(census, block, line) {
  const { name } = block;
  const input = block.input && typeof block.input === "object" ? block.input : {};
  census.counts.toolCalls[name] = (census.counts.toolCalls[name] ?? 0) + 1;
  if ((name === "Bash" || name === "PowerShell") && typeof input.command === "string") {
    census.commands.push({ text: excerpt(input.command, COMMAND_CHARS), line });
    if (census.commands.length > COMMAND_LIMIT) {
      census.commands.shift();
    }
  } else if (EDIT_TOOLS.has(name)) {
    const filePath = editedPath(input);
    if (filePath) {
      census.edits.set(filePath, (census.edits.get(filePath) ?? 0) + 1);
    }
  } else if (name === "TodoWrite" && Array.isArray(input.todos)) {
    census.lastTodo = { line, todos: input.todos.filter((todo) => todo && typeof todo === "object") };
  } else if (SUBAGENT_TOOLS.has(name)) {
    census.subagentCalls.push({ id: typeof block.id === "string" ? block.id : null, description: typeof input.description === "string" ? input.description : null });
  }
}

function toolResultText(block) {
  const { content } = block;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((part) => (part?.type === "text" && typeof part.text === "string" ? part.text : part?.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n");
}

function storedResultFile(text) {
  const marker = STORED_RESULT_MARKER.exec(text);
  if (!marker) {
    return null;
  }
  let start = marker.index;
  while (start > 0 && !PATH_BOUNDARY.test(text[start - 1])) {
    start -= 1;
  }
  const nameStart = marker.index + marker[0].length;
  let end = nameStart;
  while (end < text.length && !PATH_BOUNDARY.test(text[end])) {
    end += 1;
  }
  // A quoted path may hold spaces, as a Windows profile folder can: widen it to the opening quote
  // when the path ends at a closing quote and that quote opens within the same line.
  if (text[end] === "\"" && start > 0 && /\s/.test(text[start - 1])) {
    const open = text.lastIndexOf("\"", start - 1);
    const lineStart = text.lastIndexOf("\n", start - 1);
    if (open !== -1 && open > lineStart && start - open <= 260) {
      start = open + 1;
    }
  }
  while (end > nameStart && ".,;:)]".includes(text[end - 1])) {
    end -= 1;
  }
  return end > nameStart ? text.slice(start, end) : null;
}

// The events of one record, in block order, and the reason a record yields none when it is a
// meta, system or sidechain record.
function recordEvents(record, line) {
  if (record.isSidechain) {
    return { skip: "sidechain", events: [] };
  }
  if (record.type === "system") {
    return { skip: "system", events: [] };
  }
  if (record.isMeta) {
    return { skip: "meta", events: [] };
  }
  const time = typeof record.timestamp === "string" ? record.timestamp : null;
  const events = [];
  if (record.type === "user") {
    if (record.isCompactSummary) {
      events.push({ kind: "compaction", line, time, text: messageText(record) });
      return { skip: null, events };
    }
    const content = record.message?.content;
    if (typeof content === "string") {
      if (content.trim()) {
        events.push({ kind: "user", line, time, text: content });
      }
      return { skip: null, events };
    }
    for (const block of contentBlocks(record)) {
      if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        events.push({ kind: "user", line, time, text: block.text });
      } else if (block.type === "tool_result") {
        const text = toolResultText(block);
        const event = {
          kind: "tool-result",
          line,
          time,
          text,
          toolUseId: typeof block.tool_use_id === "string" ? block.tool_use_id : null,
          isError: block.is_error === true
        };
        const storedFile = storedResultFile(text);
        if (storedFile) {
          event.storedFile = storedFile;
        }
        events.push(event);
      }
    }
  } else if (record.type === "assistant") {
    for (const block of contentBlocks(record)) {
      if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
        events.push({ kind: "thinking", line, time, text: block.thinking });
      } else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        events.push({ kind: "assistant", line, time, text: block.text });
      } else if (block.type === "tool_use" && typeof block.name === "string") {
        events.push({
          kind: "tool-call",
          line,
          time,
          tool: block.name,
          input: block.input && typeof block.input === "object" ? block.input : {},
          toolUseId: typeof block.id === "string" ? block.id : null
        });
      }
    }
  }
  return { skip: null, events };
}

// A text kept for an excerpt: a slice a little longer than the longest excerpt, so the reader
// never holds a whole large tool result, with the full length in `chars`.
function kept(value, text) {
  const full = String(text ?? "");
  return { ...value, text: full.length > EXCERPT_CHARS + 256 ? full.slice(0, EXCERPT_CHARS + 256) : full, chars: full.length };
}

// Keeps what the handoff needs from the main conversation: the last request, the last assistant
// text, every compaction summary, the events since the newest compaction and the last failed
// tool call after the last assistant text.
function addExcerpts(census, record, line) {
  const { skip, events } = recordEvents(record, line);
  if (skip) {
    return;
  }
  const state = census.excerpts;
  if (record.type === "user" && !record.isCompactSummary && !events.some((event) => event.kind === "tool-result")) {
    const text = events.map((event) => event.text).join("\n");
    if (TRANSFER_COMMAND.test(text)) {
      // A transfer of this session is not part of its work: the handoff would otherwise name the
      // previous transfer's report as the current state.
      state.inTransfer = true;
    } else if (text.trim() && !COMMAND_MARKUP.test(text)) {
      state.lastRequest = kept({ line }, text);
      state.inTransfer = false;
    }
  }
  if (state.inTransfer) {
    for (const event of events) {
      if (event.kind === "compaction") {
        state.compactions.push(kept({ line, time: event.time }, event.text));
        state.recent = [];
      }
    }
    return;
  }
  if (record.type === "assistant") {
    const text = messageText(record);
    if (text.trim()) {
      state.currentState = kept({ line }, text);
      state.lastError = null;
    }
  }
  for (const event of events) {
    if (event.kind === "compaction") {
      state.compactions.push(kept({ line, time: event.time }, event.text));
      state.recent = [];
    } else if (RECENT_KINDS.has(event.kind)) {
      state.recent.push(event.kind === "tool-call" ? event : kept(event, event.text));
      if (state.recent.length > RECENT_EVENTS) {
        state.recent.shift();
      }
    }
    if (event.kind === "tool-call" && event.toolUseId) {
      census.toolNames.set(event.toolUseId, event.tool);
    } else if (event.kind === "tool-result" && event.isError) {
      state.lastError = kept({ tool: census.toolNames.get(event.toolUseId) ?? null, line }, event.text);
    }
  }
}

// Redacts and cuts `text` to `limit` characters. The cut is made after redaction, on a slice a
// little longer than the limit, so a secret that crosses the limit is still recognised.
function clip(text, limit) {
  const value = String(text ?? "");
  return redactSecrets(value.slice(0, limit + 256)).slice(0, limit);
}

function clipInput(value) {
  if (typeof value === "string") {
    return clip(value, INPUT_STRING_CHARS);
  }
  if (Array.isArray(value)) {
    return value.map(clipInput);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, clipInput(entry)]));
  }
  return value;
}

function clipEvent(event) {
  const result = { kind: event.kind, line: event.line, time: event.time };
  if (event.kind === "tool-call") {
    Object.assign(result, { tool: event.tool, input: clipInput(event.input), toolUseId: event.toolUseId });
    return result;
  }
  result.text = clip(event.text, EXCERPT_CHARS);
  result.chars = event.chars ?? event.text.length;
  if (event.kind === "tool-result") {
    result.toolUseId = event.toolUseId;
    result.isError = event.isError;
    if (event.storedFile) {
      result.storedFile = event.storedFile;
    }
  }
  return result;
}

function clipExcerpt(excerptValue) {
  return excerptValue ? { ...excerptValue, text: clip(excerptValue.text, EXCERPT_CHARS), chars: excerptValue.chars ?? excerptValue.text.length } : null;
}

// Calls `onRecord(record, line)` for each JSON object line of `file`, read as a stream, and
// `onUnparseable()` for each other non-blank line.
async function forEachRecord(file, onRecord, onUnparseable = () => {}) {
  const lines = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  let line = 0;
  for await (const text of lines) {
    line += 1;
    if (!text.trim()) {
      continue;
    }
    let record;
    try {
      record = JSON.parse(text);
    } catch {
      onUnparseable(line);
      continue;
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      onUnparseable(line);
      continue;
    }
    onRecord(record, line);
  }
}

// Reads the snapshot one line at a time; a line that is not a JSON object is only counted.
async function readTranscript(snapshotPath) {
  const census = createTranscriptCensus();
  await forEachRecord(
    snapshotPath,
    (record, line) => {
      census.recordCount += 1;
      addRecord(census, record, line);
      addExcerpts(census, record, line);
    },
    () => {
      census.recordCount += 1;
      census.unparseableLines += 1;
    }
  );
  return census;
}

/**
 * Streams the events of a Claude Code transcript (main or sub-agent) in order, one call of
 * `onEvent` per event: `{ kind, line, time, text?, tool?, input?, toolUseId?, isError?,
 * storedFile? }`, where `kind` is "user", "assistant", "thinking", "tool-call", "tool-result" or
 * "compaction" and `storedFile` names the tool-results file a result points to. Texts are raw;
 * the caller redacts what it copies. Meta, system and sidechain records yield no event and are
 * counted; in a sub-agent transcript pass `includeSidechain` to read its records.
 */
export async function readTranscriptEvents(transcriptPath, { onEvent, includeSidechain = false }) {
  const skipped = { meta: 0, system: 0, sidechain: 0 };
  await forEachRecord(transcriptPath, (record, line) => {
    const { skip, events } = recordEvents(includeSidechain && record.isSidechain ? { ...record, isSidechain: false } : record, line);
    if (skip) {
      skipped[skip] += 1;
      return;
    }
    for (const event of events) {
      onEvent(event);
    }
  });
  return { skipped };
}

function fileResource(kind, file, { hash, relatesTo = null }) {
  const stat = statOrNull(file);
  const bytes = stat?.isFile() ? stat.size : null;
  return {
    kind,
    path: file,
    bytes,
    sha256: hash && bytes !== null && bytes <= HASH_LIMIT_BYTES ? hashFile(file) : null,
    relatesTo,
    readHint: READ_HINTS[kind]
  };
}

function folderResource(kind, dir) {
  return statOrNull(dir)?.isDirectory() ? { kind, path: dir, bytes: null, sha256: null, relatesTo: null, readHint: READ_HINTS[kind] } : null;
}

// "returned" when the transcript holds the sub-agent's result, "pending" when it holds only the
// call that started it, else "unknown".
function subagentStatus(census, ids, description) {
  if (ids.some((id) => census.agentResults.has(id))) {
    return "returned";
  }
  const call = census.subagentCalls.find((candidate) => candidate.description !== null && candidate.description === description);
  if (!call) {
    return "unknown";
  }
  return call.id !== null && census.resultIds.has(call.id) ? "returned" : "pending";
}

function readSubagents(census, sidecarDir, warnings) {
  const dir = path.join(sidecarDir, "subagents");
  const subagents = [];
  const resources = [];
  for (const name of listDir(dir).filter((entry) => entry.startsWith("agent-") && entry.endsWith(".jsonl"))) {
    const id = name.slice("agent-".length, -".jsonl".length);
    const transcriptPath = path.join(dir, name);
    const metaPath = path.join(dir, `agent-${id}.meta.json`);
    const hasMeta = Boolean(statOrNull(metaPath)?.isFile());
    let meta = {};
    if (hasMeta) {
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) ?? {};
      } catch {
        warnings.push(`The sub-agent metadata ${metaPath} could not be read.`);
      }
    }
    const hex = /([0-9a-f]{16})$/.exec(id)?.[1] ?? null;
    const ids = [readFirstRecord(transcriptPath)?.agentId, hex, id].filter((value) => typeof value === "string" && value);
    const description = typeof meta.description === "string" ? meta.description : null;
    const fallbackName = hex && id.length > hex.length + 1 ? id.slice(0, -hex.length - 1) : id;
    subagents.push({
      id,
      name: excerpt(typeof meta.name === "string" ? meta.name : fallbackName, DESCRIPTION_CHARS),
      type: excerpt(meta.agentType, DESCRIPTION_CHARS),
      description: excerpt(description, DESCRIPTION_CHARS),
      status: subagentStatus(census, ids, description),
      transcriptPath
    });
    resources.push(fileResource("subagent-transcript", transcriptPath, { hash: true, relatesTo: id }));
    if (hasMeta) {
      resources.push(fileResource("subagent-meta", metaPath, { hash: true, relatesTo: id }));
    }
  }
  return { subagents, resources };
}

// Reads history.jsonl as a stream and keeps, from the lines of this session only, the paste hashes.
async function readPromptHistory(historyPath, sessionId) {
  if (!statOrNull(historyPath)?.isFile()) {
    return { present: false, pasteHashes: [] };
  }
  const lines = readline.createInterface({ input: fs.createReadStream(historyPath), crlfDelay: Infinity });
  let present = false;
  const pasteHashes = new Set();
  for await (const text of lines) {
    let entry;
    try {
      entry = JSON.parse(text);
    } catch {
      continue;
    }
    if (entry?.sessionId !== sessionId) {
      continue;
    }
    present = true;
    const pasted = entry.pastedContents;
    const pastes = Array.isArray(pasted) ? pasted : pasted && typeof pasted === "object" ? Object.values(pasted) : [];
    for (const paste of pastes) {
      if (typeof paste?.contentHash === "string" && /^[0-9A-Za-z]+$/.test(paste.contentHash)) {
        pasteHashes.add(paste.contentHash);
      }
    }
  }
  return { present, pasteHashes: [...pasteHashes] };
}

function shellSnapshots(profileDir, startedAt, endedAt) {
  const start = Date.parse(startedAt ?? "");
  const end = Date.parse(endedAt ?? "");
  if (Number.isNaN(start) || Number.isNaN(end)) {
    return [];
  }
  const dir = path.join(profileDir, "shell-snapshots");
  return listDir(dir)
    .filter((name) => {
      const epoch = Number(/-(\d{12,})-/.exec(name)?.[1]);
      return Number.isFinite(epoch) && epoch >= start && epoch <= end;
    })
    .map((name) => fileResource("shell-snapshot", path.join(dir, name), { hash: false }));
}

/**
 * Summarises a Claude Code session for a transfer. `transcriptPath` is the real transcript and
 * locates the session's other files; `snapshot` ({ path, bytes, sha256, takenAt }) is the one copy
 * of the transcript that is read, line by line. Sub-agent files are read and hashed, the prompt
 * history is read for this session's lines, and every other file is listed and never opened.
 * Text excerpts are redacted and cut. `excerpts` holds, from the main conversation, the last
 * request, the current state (the last assistant text), every compaction summary newest first,
 * the last 40 user, assistant, tool-call and tool-result events after the newest compaction, and
 * the open items: open to-dos, sub-agents that had not returned and a tool call that failed after
 * the last assistant text. Excerpt texts carry `chars`, the length before the cut.
 */
export async function readClaudeSession(transcriptPath, { snapshot, profileDir, now = () => new Date() }) {
  const census = await readTranscript(snapshot.path);
  const sessionId = path.basename(transcriptPath, ".jsonl");
  const shortId = sessionId.slice(0, 8);
  const sidecarDir = path.join(path.dirname(transcriptPath), sessionId);
  const warnings = [];
  if (census.unparseableLines === 1) {
    warnings.push("1 line of the transcript could not be parsed and is only counted.");
  } else if (census.unparseableLines > 1) {
    warnings.push(`${census.unparseableLines} lines of the transcript could not be parsed and are only counted.`);
  }

  const resourcesObservedAt = now().toISOString();
  const resources = [
    { kind: "transcript", path: transcriptPath, bytes: snapshot.bytes, sha256: snapshot.sha256, relatesTo: null, readHint: READ_HINTS.transcript }
  ];
  const { subagents, resources: subagentResources } = readSubagents(census, sidecarDir, warnings);
  resources.push(...subagentResources);
  resources.push(
    ...[
      folderResource("tool-result", path.join(sidecarDir, "tool-results")),
      folderResource("file-history", path.join(profileDir, "file-history", sessionId)),
      folderResource("session-env", path.join(profileDir, "session-env", sessionId))
    ].filter(Boolean)
  );
  const historyPath = path.join(profileDir, "history.jsonl");
  const history = await readPromptHistory(historyPath, sessionId);
  if (history.present) {
    resources.push({
      kind: "prompt-history",
      path: historyPath,
      bytes: statOrNull(historyPath)?.size ?? null,
      sha256: null,
      relatesTo: null,
      readHint: READ_HINTS["prompt-history"]
    });
  }
  for (const hash of history.pasteHashes) {
    const pastePath = path.join(profileDir, "paste-cache", `${hash}.txt`);
    if (statOrNull(pastePath)?.isFile()) {
      resources.push(fileResource("paste", pastePath, { hash: false }));
    }
  }
  resources.push(...shellSnapshots(profileDir, census.startedAt, census.endedAt));
  resources.push(
    ...[
      folderResource("task", path.join(profileDir, "tasks", `session-${shortId}`)),
      folderResource("team", path.join(profileDir, "teams", `session-${shortId}`))
    ].filter(Boolean)
  );
  const notesDir = path.join(profileDir, "session-data");
  resources.push(
    ...listDir(notesDir)
      .filter((name) => name.endsWith(`-${shortId}-session.tmp`))
      .map((name) => fileResource("notes", path.join(notesDir, name), { hash: false }))
  );

  const filesTouched = [...census.edits].map(([filePath, changes]) => {
    const backup = census.backups.get(filePath);
    const hasHistory = typeof backup === "string" && Boolean(statOrNull(path.join(profileDir, "file-history", sessionId, backup))?.isFile());
    return { path: filePath, changes, hasHistory };
  });
  const todos = census.lastTodo?.todos ?? [];
  const openTodos = todos.filter((todo) => todo.status !== "completed");
  const todoItems = openTodos.map((todo) => ({ kind: "todo", text: excerpt(String(todo.content ?? ""), OPEN_ITEM_CHARS) }));
  const { lastError } = census.excerpts;
  const excerpts = {
    lastRequest: clipExcerpt(census.excerpts.lastRequest),
    currentState: clipExcerpt(census.excerpts.currentState),
    // Kept in transcript order while reading; the handoff lists them newest first.
    compactions: census.excerpts.compactions.map(clipExcerpt).reverse(),
    recent: census.excerpts.recent.map(clipEvent),
    openItems: [
      ...todoItems,
      ...subagents
        .filter((agent) => agent.status === "pending")
        .map((agent) => ({ kind: "subagent", text: `${agent.name ?? agent.id} has not returned${agent.description ? `: ${agent.description}` : ""}` })),
      ...(lastError
        ? [{ kind: "tool-error", text: `${lastError.tool ?? "a tool"} failed at line ${lastError.line}: ${excerpt(lastError.text, OPEN_ITEM_CHARS)}` }]
        : [])
    ]
  };

  return {
    agent: AGENT,
    agentDisplayName: AGENT_DISPLAY_NAME,
    agentVersion: census.agentVersion,
    sessionId,
    title: excerpt(census.title, DESCRIPTION_CHARS),
    cwd: census.cwd,
    gitBranch: census.gitBranch,
    gitCommit: census.gitCommit,
    startedAt: census.startedAt,
    endedAt: census.endedAt,
    model: census.model,
    effort: census.effort,
    permissionMode: census.permissionMode,
    transcriptPath,
    snapshotSha256: snapshot.sha256,
    snapshotBytes: snapshot.bytes,
    snapshotAt: snapshot.takenAt,
    recordCount: census.recordCount,
    unparseableLines: census.unparseableLines,
    counts: census.counts,
    lastRequest: census.lastRequest,
    commands: census.commands,
    filesTouched,
    subagents,
    todoState: census.lastTodo ? { line: census.lastTodo.line, completed: todos.length - openTodos.length, open: openTodos.length } : null,
    openItems: todoItems,
    excerpts,
    resources,
    profileNotes: PROFILE_NOTES.map((note) => ({ ...note })),
    resourcesObservedAt,
    warnings
  };
}
