import fs from "node:fs";
import path from "node:path";

import { redactSecrets } from "../redact.mjs";
import { readTranscriptEvents } from "./sources/claude-code.mjs";

// Writes a whole session transcript as readable Markdown parts beside the handoff, so the agent
// that continues the session can read any earlier part of it: every compaction epoch, every tool
// call and result, and every sub-agent. The transcript is streamed and only one part is held in
// memory, because a transcript can be tens of megabytes.

const INDEX_FILE = "INDEX.md";
const SUBAGENT_DIR = "subagents";
const PART_PATTERN = /^part-\d+\.md$/;
// Room kept in each part for its header, so a part with its header stays within the limit.
const PART_HEADER_CHARS = 400;
// Room kept in an event for its heading, fences and cut note.
const EVENT_FRAME_CHARS = 600;
const SUMMARY_LINE_CHARS = 200;

function plural(count, word, many = `${word}s`) {
  return `${count} ${count === 1 ? word : many}`;
}

// A fenced block that no backtick run inside `text` can close.
function fenced(text) {
  const longestRun = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}\n${text}\n${fence}`;
}

function oneLine(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function cell(value) {
  return oneLine(value).replace(/\|/g, "\\|");
}

// Redacts `text` and cuts it to `limit` characters with a note that says how much was left out
// and where the whole text is. The cut is made after redaction on a slightly longer slice, so a
// secret that crosses the limit is still recognised.
function cutText(text, limit, line) {
  if (text.length <= limit) {
    return redactSecrets(text);
  }
  const kept = redactSecrets(text.slice(0, limit + 256)).slice(0, limit);
  return `${kept}\n[${plural(text.length - limit, "more character")} left out here; the whole text is at line ${line} of the transcript]`;
}

function heading(event) {
  const time = event.time ?? "time unknown";
  switch (event.kind) {
    case "user":
      return `User, ${time}, line ${event.line}`;
    case "assistant":
      return `Assistant, ${time}, line ${event.line}`;
    case "thinking":
      return `Thinking, ${time}, line ${event.line}`;
    case "tool-call":
      return `Tool call ${oneLine(event.tool)}${event.toolUseId ? ` (${oneLine(event.toolUseId)})` : ""}, ${time}, line ${event.line}`;
    case "tool-result":
      return `Tool result${event.toolUseId ? ` for ${oneLine(event.toolUseId)}` : ""}${event.isError ? " (error)" : ""}, ${time}, line ${event.line}`;
    case "compaction":
      return `Compaction summary, ${time}, line ${event.line}`;
    default:
      return `${oneLine(event.kind)}, ${time}, line ${event.line}`;
  }
}

function renderEvent(event, { textChars, resultChars }) {
  const lines = [`### ${heading(event)}`, ""];
  if (event.kind === "tool-call") {
    lines.push(fenced(cutText(JSON.stringify(event.input ?? {}, null, 2), textChars, event.line)));
  } else if (event.kind === "tool-result") {
    if (event.storedFile) {
      lines.push(`The whole output is stored in ${redactSecrets(event.storedFile)}.`, "");
    }
    lines.push(fenced(cutText(event.text ?? "", Math.min(resultChars, textChars), event.line)));
  } else {
    lines.push(fenced(cutText(event.text ?? "", textChars, event.line)));
  }
  lines.push("", "");
  return lines.join("\n");
}

// Collects rendered events into parts of at most `partChars` characters, cut only between
// events, and writes each part when it is full. `fileName(n)` names part n, counted from 1.
function createPartWriter(folder, fileName, partChars, title) {
  const parts = [];
  let chunks = [];
  let size = 0;
  let first = null;
  let last = null;

  function flush() {
    if (chunks.length === 0) {
      return;
    }
    const number = parts.length + 1;
    const file = path.join(folder, fileName(number));
    const epochs = first.epoch === last.epoch ? `${first.epoch}` : `${first.epoch} to ${last.epoch}`;
    const header = `# ${title}, part ${number}\n\nTranscript lines ${first.line} to ${last.line}, from ${first.time ?? "time unknown"} to ${last.time ?? "time unknown"}; compaction epoch ${epochs}.\n\n`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${header}${chunks.join("")}`.trimEnd() + "\n", "utf8");
    parts.push({ file, first, last });
    chunks = [];
    size = 0;
    first = null;
  }

  return {
    add(chunk, position) {
      if (size + chunk.length > partChars - PART_HEADER_CHARS) {
        flush();
      }
      chunks.push(chunk);
      size += chunk.length;
      first ??= position;
      last = position;
    },
    finish() {
      flush();
      return parts;
    }
  };
}

function clearOldExport(folder) {
  const remove = (dir, keep) => {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names.filter(keep)) {
      fs.rmSync(path.join(dir, name), { force: true });
    }
  };
  remove(folder, (name) => name === INDEX_FILE || PART_PATTERN.test(name));
  remove(path.join(folder, SUBAGENT_DIR), (name) => name.endsWith(".md"));
}

function safeName(id) {
  return String(id).replace(/[^A-Za-z0-9_-]/g, "_") || "agent";
}

async function exportEvents(transcriptPath, writer, limits, { includeSidechain = false, onCompaction = () => {} } = {}) {
  let epoch = 0;
  let events = 0;
  const { skipped } = await readTranscriptEvents(transcriptPath, {
    includeSidechain,
    onEvent(event) {
      if (event.kind === "compaction") {
        epoch += 1;
        onCompaction(event, epoch);
      }
      events += 1;
      writer.add(renderEvent(event, limits), { line: event.line, time: event.time, epoch });
    }
  });
  return { events, skipped, parts: writer.finish() };
}

function partForLine(parts, line) {
  return parts.find((part) => part.first.line <= line && line <= part.last.line) ?? null;
}

/**
 * Writes the conversation export of a Claude Code transcript into `folder`: `INDEX.md`,
 * `part-NNN.md` with every event of the main conversation in order, and
 * `subagents/<id>.md` for each of `subagents` ({ id, name?, description?, transcriptPath }).
 * Each event is a level-3 heading with its kind, time and transcript line, then its text; parts
 * hold at most `partChars` characters and are cut only between events; tool results are cut to
 * `resultChars`. Every text is redacted. Files of an earlier export in `folder` are replaced.
 * `sourcePath` is the transcript path the index names, when `transcriptPath` is a copy of it.
 * Returns the part paths, the index path and the number of events in the main conversation.
 */
export async function writeConversationExport(transcriptPath, folder, { subagents = [], partChars = 100000, resultChars = 20000, sourcePath = transcriptPath } = {}) {
  fs.mkdirSync(folder, { recursive: true });
  clearOldExport(folder);
  const limits = { textChars: Math.max(200, partChars - PART_HEADER_CHARS - EVENT_FRAME_CHARS), resultChars };

  const compactions = [];
  const main = await exportEvents(transcriptPath, createPartWriter(folder, (n) => `part-${String(n).padStart(3, "0")}.md`, partChars, "Conversation"), limits, {
    onCompaction(event, epoch) {
      const firstLine = redactSecrets(String(event.text ?? "").split(/\r?\n/).find((text) => text.trim()) ?? "").trim();
      compactions.push({ epoch, line: event.line, time: event.time, summary: firstLine.slice(0, SUMMARY_LINE_CHARS) });
    }
  });

  const subagentRows = [];
  for (const agent of subagents) {
    const base = safeName(agent.id);
    const name = (n) => path.join(SUBAGENT_DIR, n === 1 ? `${base}.md` : `${base}-part-${String(n).padStart(3, "0")}.md`);
    try {
      const result = await exportEvents(agent.transcriptPath, createPartWriter(folder, name, partChars, `Sub-agent ${oneLine(agent.name ?? agent.id)}`), limits, {
        includeSidechain: true
      });
      subagentRows.push({ agent, files: result.parts.map((part) => path.relative(folder, part.file).split(path.sep).join("/")), events: result.events });
    } catch (error) {
      subagentRows.push({ agent, files: [], events: 0, error: error instanceof Error ? error.message : String(error) });
    }
  }

  const index = [
    "# Conversation export",
    "",
    `The whole main conversation of the session, in order, from the transcript ${redactSecrets(String(sourcePath))}. Each event is a level-3 heading with its kind, time and transcript line, then its text in a fenced block. Every text has secrets redacted. A tool result longer than ${resultChars} characters, or any text too long for one part, is cut with a note naming the transcript line that holds all of it.`,
    "",
    "## Parts",
    ""
  ];
  if (main.parts.length === 0) {
    index.push("The transcript holds no event.");
  } else {
    index.push("| Part | First time | Last time | Transcript lines | Compaction epoch |", "|---|---|---|---|---|");
    for (const part of main.parts) {
      const epochs = part.first.epoch === part.last.epoch ? `${part.first.epoch}` : `${part.first.epoch} to ${part.last.epoch}`;
      index.push(`| ${path.basename(part.file)} | ${part.first.time ?? "unknown"} | ${part.last.time ?? "unknown"} | ${part.first.line} to ${part.last.line} | ${epochs} |`);
    }
  }
  index.push("", "## Compaction boundaries", "", "Epoch 0 is the conversation before the first compaction; epoch n begins with the summary of compaction n.", "");
  if (compactions.length === 0) {
    index.push("The transcript holds no compaction summary.");
  } else {
    for (const compaction of compactions) {
      const part = partForLine(main.parts, compaction.line);
      index.push(
        `- Compaction ${compaction.epoch} at line ${compaction.line} (${compaction.time ?? "time unknown"})${part ? `, in ${path.basename(part.file)}` : ""}: ${oneLine(compaction.summary) || "(empty summary)"}`
      );
    }
  }
  const { meta, system, sidechain } = main.skipped;
  index.push(
    "",
    "## Left out",
    "",
    `- ${plural(meta, "meta record")}, ${plural(system, "system record")} and ${plural(sidechain, "sidechain record")} of the main transcript; sub-agent conversations are listed below.`,
    "",
    "## Sub-agents",
    ""
  );
  if (subagentRows.length === 0) {
    index.push("The session started no sub-agent.");
  } else {
    index.push("| Sub-agent | Description | Files | Events |", "|---|---|---|---|");
    for (const row of subagentRows) {
      const files = row.error ? `not exported: ${cell(redactSecrets(row.error))}` : row.files.join(", ") || "none";
      index.push(`| ${cell(row.agent.name ?? row.agent.id)} | ${cell(redactSecrets(row.agent.description ?? ""))} | ${files} | ${row.events} |`);
    }
  }
  const indexPath = path.join(folder, INDEX_FILE);
  fs.writeFileSync(indexPath, `${index.join("\n")}\n`, "utf8");
  return { parts: main.parts.map((part) => part.file), indexPath, events: main.events };
}
