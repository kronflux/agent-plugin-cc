import { redactSecrets } from "../redact.mjs";

// Renders HANDOFF.md, the one document an agent reads to continue a session that ran in another
// client: what the session was doing, where it stopped, its recent activity, how to read the
// source client's records, and where the whole record is. Every target of a transfer gets the
// same document. Client names come from the manifest's display names; the tool and record
// guides are keyed by the source agent's id.

const DOCUMENT_CHARS = 120000;
// The files of one kind that the record section names before it counts the rest.
const RESOURCE_PATHS = 8;
// The characters each list of files, commands and sub-agents may take.
const LIST_CHARS = 10000;
const BUDGETS = Object.freeze({
  lastRequest: 4000,
  currentState: 8000,
  newestCompaction: 12000,
  olderCompaction: 3000,
  input: 600,
  result: 1200,
  text: 2000
});

const KIND_ORDER = [
  "transcript",
  "subagent-transcript",
  "subagent-meta",
  "tool-result",
  "file-history",
  "session-env",
  "prompt-history",
  "paste",
  "shell-snapshot",
  "task",
  "team",
  "notes"
];

const KIND_DESCRIPTIONS = {
  transcript: "the main record of the session's conversation and tool activity",
  "subagent-transcript": "the conversation records of sub-agents the session started",
  "subagent-meta": "the name, type and description of each sub-agent",
  "tool-result": "tool output that was stored outside the transcript",
  "file-history": "copies of files from before the session edited them",
  "session-env": "environment scripts written for the session",
  "prompt-history": "the profile's prompt history, which holds this session's prompts",
  paste: "text pasted into the session's prompts",
  "shell-snapshot": "shell state captured while the session ran",
  task: "the session's task list state",
  team: "a team of agents the session led",
  notes: "session notes written by a hook"
};

// What each tool of a source agent does and the action that matches it for any receiving agent,
// described rather than named, because the receiving agent's tool names differ by client.
const TOOL_GUIDES = {
  "claude-code": {
    Read: ["reads a file, or a range of its lines", "view a file"],
    Edit: ["replaces one exact string in a file", "edit a file in place"],
    MultiEdit: ["applies several exact string replacements to one file", "edit a file in place"],
    Write: ["writes a whole file, creating or replacing it", "create or overwrite a file"],
    NotebookEdit: ["replaces, inserts or deletes a cell of a Jupyter notebook", "edit the notebook file"],
    Bash: ["runs a shell command", "run a shell command"],
    PowerShell: ["runs a PowerShell command", "run a shell command in PowerShell"],
    Grep: ["searches file contents with a regular expression", "search file contents"],
    Glob: ["finds files whose paths match a pattern", "find files by name"],
    Task: ["starts a sub-agent with its own conversation; the sub-agent's answer comes back as the tool result", "delegate to a sub-agent, or do the work directly"],
    Agent: ["starts a sub-agent with its own conversation; the sub-agent's answer comes back as the tool result", "delegate to a sub-agent, or do the work directly"],
    TodoWrite: ["replaces the session's to-do list with the list in its input", "keep a task list or plan"],
    WebFetch: ["fetches a web page and reads its content", "fetch a web page"],
    WebSearch: ["searches the web", "search the web"],
    Skill: ["loads a named skill, a set of instructions the agent then follows", "read and follow the instructions it names, if you have them"],
    REPL: ["runs a JavaScript snippet in a persistent session; the snippet can run shell commands and call the other tools, and its output is the tool result", "run the same commands or script with your shell"],
    Poll: ["waits for work that a REPL snippet or another tool started in the background; its result holds that work's output", "wait for, or check on, a command you started in the background"],
    BashOutput: ["reads new output of a shell command running in the background", "check a background command's output"],
    KillShell: ["stops a shell command running in the background", "stop a background command"],
    AskUserQuestion: ["asks the user a multiple-choice question; the user's answer is the tool result", "ask the user"],
    ExitPlanMode: ["presents a plan for the user's approval", "present the plan and wait for approval"],
    SendMessage: ["sends a message to another agent the session started", "no equivalent; read the message as context"],
    TaskCreate: ["adds an item to the session's task list", "keep a task list or plan"],
    TaskUpdate: ["changes an item of the session's task list, such as marking it done", "keep a task list or plan"],
    ToolSearch: ["loads the definition of a tool that was not loaded yet", "no equivalent; ignore it"]
  }
};
const MCP_TOOL = /^mcp__(.+?)__(.+)$/;

const RECORD_GUIDES = {
  "claude-code": [
    "- The transcript is JSON Lines: one record per line. Line numbers in this document count lines of the transcript.",
    "- `type: user` records hold the user's messages; `type: assistant` records hold the agent's replies, split into content blocks of `type: text`, `thinking` and `tool_use`.",
    "- A `tool_use` block is a tool call: `name` is the tool, `input` its arguments and `id` its id. Its result is a `tool_result` block in a later `user` record whose `tool_use_id` equals that id; `is_error: true` marks a failed call. In the conversation export the call is headed \"Tool call <tool> (<id>)\" and its result \"Tool result for <id>\".",
    "- A compaction: a `type: system` record with `subtype: compact_boundary`, followed by a `user` record with `isCompactSummary: true` whose text summarises everything before it. The agent saw only that summary afterwards.",
    "- `isSidechain: true` marks the records of a sub-agent; each sub-agent's records are in its own transcript.",
    "- `isMeta: true` marks records the client added, such as command caveats; they are not the user's words.",
    "- A tool result too long for the transcript is stored in the session's `tool-results` folder, and the result names the file."
  ]
};

// Inline code for a value; every value is redacted, because paths, names and ids can hold a
// credential.
function code(text) {
  const value = redactSecrets(String(text ?? ""));
  const longestRun = Math.max(0, ...[...value.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(longestRun + 1);
  const pad = value.startsWith("`") || value.endsWith("`") ? " " : "";
  return `${fence}${pad}${value}${pad}${fence}`;
}

// A fenced block that no backtick run inside `text` can close.
function fenced(text) {
  const longestRun = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return [fence, text, fence];
}

function known(value) {
  return value === null || value === undefined || value === "" ? "unknown" : String(value);
}

function plural(count, word, many = `${word}s`) {
  return `${count} ${count === 1 ? word : many}`;
}

function sum(values) {
  return values.reduce((total, value) => total + (Number.isFinite(value) ? value : 0), 0);
}

function oneLine(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function cell(value) {
  return oneLine(value).replace(/\|/g, "\\|");
}

// Redacts `text` and cuts it to `limit`, with a note that says how much was left out and where the
// rest is. `chars` is the length of the text in the transcript, which may exceed `text`.
function budgeted(text, limit, { line, chars } = {}) {
  const raw = String(text ?? "");
  const total = Math.max(chars ?? 0, raw.length);
  // Only a slice a little longer than the limit is redacted, so a secret that crosses the limit is
  // still recognised and a long text is not redacted whole.
  const value = redactSecrets(raw.length > limit + 256 ? raw.slice(0, limit + 256) : raw);
  if (total <= limit && value.length <= limit) {
    return value;
  }
  const kept = value.slice(0, limit);
  const where = line ? `line ${line} of the transcript and the conversation export` : "the conversation export";
  return `${kept}\n[${plural(total - kept.length, "more character")} left out here; the whole text is at ${where}]`;
}

function whatThisIs(manifest, noun) {
  const { source, target } = manifest;
  const sourceName = source.agentDisplayName ?? "source";
  const targetName = target.agentDisplayName ?? "target";
  const lines = [
    `This document hands a ${sourceName} session over to ${targetName}.`,
    "",
    `- Source: ${sourceName}${source.agentVersion ? ` ${source.agentVersion}` : ""}, session ${code(known(source.sessionId))}${source.title ? `, titled ${code(source.title)}` : ""}`,
    `- Project folder: ${source.cwd ? code(source.cwd) : "unknown"}`,
    `- Git branch at the end of the session: ${source.gitBranch ? code(source.gitBranch) : "unknown"}; commit: ${source.gitCommit ? code(source.gitCommit) : "unknown"}`,
    `- Model: ${known(source.model)}; effort: ${known(source.effort)}; permission mode: ${known(source.permissionMode)}`,
    `- Time span: ${known(source.startedAt)} to ${known(source.endedAt)}`,
    `- Target: ${targetName}${target.agentVersion ? ` ${target.agentVersion}` : ""}, method ${code(known(target.method))}`
  ];
  if (target.threadId || target.home) {
    lines.push(
      `- ${targetName} ${noun} ${code(known(target.threadId))}${target.home ? ` in the home ${code(target.home)}` : ""}; its session file is ${target.sessionFile ? code(target.sessionFile) : "unknown"}. It can be resumed only where ${targetName} uses that home.`
    );
  }
  if (target.jobId) {
    lines.push(`- Plugin job: ${code(target.jobId)}`);
  }
  return lines;
}

function continueFromHere(manifest) {
  const { cwd } = manifest.source;
  return [
    "You are continuing this session. Pick up where it left off: check the current state and the open items below, then keep going.",
    "",
    `Work in the project folder ${cwd ? code(cwd) : "the session ran in (unknown)"}.`
  ];
}

function lastRequest(excerpts) {
  const request = excerpts?.lastRequest;
  if (!request) {
    return ["No user request was recorded."];
  }
  return [`At line ${request.line} of the transcript, secrets redacted:`, "", ...fenced(budgeted(request.text, BUDGETS.lastRequest, request))];
}

function currentState(excerpts) {
  const state = excerpts?.currentState;
  if (!state) {
    return ["The session holds no assistant text."];
  }
  return [`The last assistant text, at line ${state.line} of the transcript:`, "", ...fenced(budgeted(state.text, BUDGETS.currentState, state))];
}

function openItems(manifest, excerpts) {
  const lines = [];
  if (manifest.todoState) {
    const { line, completed, open } = manifest.todoState;
    lines.push(`The last to-do list, at line ${line} of the transcript: ${completed} completed, ${open} open.`);
  } else {
    lines.push("The session recorded no to-do list.");
  }
  const items = excerpts?.openItems ?? manifest.openItems ?? [];
  const labels = { todo: "to-do", subagent: "sub-agent", "tool-error": "failed tool call" };
  if (items.length === 0) {
    if (!manifest.todoState) {
      return ["The session recorded no to-do list and no open item."];
    }
    lines.push("", "No open item was recorded.");
  } else {
    lines.push("", ...items.map((item) => `- ${labels[item.kind] ?? item.kind}: ${oneLine(redactSecrets(item.text))}`));
  }
  return lines;
}

function compactionBlock(compaction, index) {
  const limit = index === 0 ? BUDGETS.newestCompaction : BUDGETS.olderCompaction;
  return ["", `### Compaction at line ${compaction.line}${compaction.time ? `, ${compaction.time}` : ""}`, "", ...fenced(budgeted(compaction.text, limit, compaction))];
}

// `blocks` are the rendered summaries kept, newest first; `dropped` the number left out.
function compactionSummaries(blocks, dropped) {
  if (blocks.length === 0 && dropped === 0) {
    return ["The session was never compacted."];
  }
  const lines = [
    "Each summary replaced the conversation before it; after a compaction the agent saw only the summary. Newest first; the newest cut to 12,000 characters, each older one to 3,000.",
    ...blocks.flat()
  ];
  if (dropped > 0) {
    lines.push("", `${plural(dropped, "older summary", "older summaries")} left out to keep this document within 120,000 characters; the conversation export holds them.`);
  }
  return lines;
}

function eventHeading(event) {
  const time = event.time ?? "time unknown";
  switch (event.kind) {
    case "user":
      return `User, ${time}, line ${event.line}`;
    case "assistant":
      return `Assistant, ${time}, line ${event.line}`;
    case "tool-call":
      return `Tool call ${oneLine(event.tool)}${event.toolUseId ? ` (${oneLine(event.toolUseId)})` : ""}, ${time}, line ${event.line}`;
    case "tool-result":
      return `Tool result${event.toolUseId ? ` for ${oneLine(event.toolUseId)}` : ""}${event.isError ? " (error)" : ""}, ${time}, line ${event.line}`;
    default:
      return `${oneLine(event.kind)}, ${time}, line ${event.line}`;
  }
}

function eventBlock(event) {
  const lines = ["", `### ${eventHeading(event)}`, ""];
  if (event.kind === "tool-call") {
    const input = JSON.stringify(event.input ?? {}, null, 2);
    lines.push(...fenced(budgeted(input, BUDGETS.input, { line: event.line })));
  } else if (event.kind === "tool-result") {
    if (event.storedFile) {
      lines.push(`The whole output is stored in ${code(redactSecrets(event.storedFile))}.`, "");
    }
    lines.push(...fenced(budgeted(event.text, BUDGETS.result, event)));
  } else {
    lines.push(...fenced(budgeted(event.text, BUDGETS.text, event)));
  }
  return lines;
}

// `blocks` are the rendered events kept, oldest first; `dropped` the number of older ones left out.
function recentActivity(blocks, dropped) {
  if (blocks.length === 0 && dropped === 0) {
    return ["No event was recorded after the newest compaction."];
  }
  const lines = [
    "The last events after the newest compaction, oldest first. Tool inputs are cut to 600 characters, tool results to 1,200 and texts to 2,000; secrets are redacted."
  ];
  if (dropped > 0) {
    lines.push("", `${plural(dropped, "older event")} left out to keep this document within 120,000 characters; the conversation export holds them.`);
  }
  lines.push(...blocks.flat());
  return lines;
}

// The newest of `lines` that fit in LIST_CHARS, oldest first, under a line that counts the older
// ones left out. The lists are in the session's order, so the end of each is the newest.
function newest(lines, noun) {
  let size = 0;
  let first = lines.length;
  while (first > 0 && size + lines[first - 1].length + 1 <= LIST_CHARS) {
    first -= 1;
    size += lines[first].length + 1;
  }
  if (first === 0) {
    return lines;
  }
  return [`${plural(first, `older ${noun}`)} left out to keep this list short; the manifest lists every one.`, "", ...lines.slice(first)];
}

function filesCommandsSubagents(manifest) {
  const lines = ["### Files touched", ""];
  if (manifest.filesTouched.length === 0) {
    lines.push("No file was changed by an edit or write tool.");
  } else {
    lines.push(
      ...newest(
        manifest.filesTouched.map((file) => `- ${code(file.path)}: ${plural(file.changes, "change")}; pre-edit copy: ${file.hasHistory ? "yes, in file history" : "no"}`),
        "file"
      )
    );
  }
  lines.push("", "### Commands run", "");
  if (manifest.commands.length === 0) {
    lines.push("No shell command was recorded.");
  } else {
    lines.push(
      `The last ${plural(manifest.commands.length, "shell command")}, oldest first, each cut to 160 characters with secrets redacted:`,
      "",
      ...newest(manifest.commands.map((command) => `- line ${command.line}: ${code(command.text)}`), "command")
    );
  }
  lines.push("", "### Sub-agents", "");
  if (manifest.subagents.length === 0) {
    lines.push("The session started no sub-agent.");
  } else {
    lines.push(
      ...newest(
        manifest.subagents.map(
          (agent) =>
            `- ${agent.name ? code(agent.name) : code(agent.id)}; type: ${known(agent.type)}; description: ${known(redactSecrets(agent.description ?? ""))}; status: ${known(agent.status)}; transcript: ${code(agent.transcriptPath)}`
        ),
        "sub-agent"
      )
    );
  }
  return lines;
}

function toolRow(guide, name, count) {
  const mcp = MCP_TOOL.exec(name);
  if (guide[name]) {
    const [does, equivalent] = guide[name];
    return `| ${cell(name)} | ${count} | ${does} | ${equivalent} |`;
  }
  if (mcp) {
    return `| ${cell(name)} | ${count} | calls the tool ${code(mcp[2])} of the MCP server ${code(mcp[1])} | the same tool of that server if it is configured for you; otherwise no equivalent |`;
  }
  return `| ${cell(name)} | ${count} | no mapping | no mapping; read its calls and results in the conversation export |`;
}

function howToRead(manifest) {
  const { source } = manifest;
  const sourceName = source.agentDisplayName ?? "source";
  const guide = TOOL_GUIDES[source.agent];
  const records = RECORD_GUIDES[source.agent];
  const tools = Object.entries(manifest.counts.toolCalls ?? {}).sort(([left], [right]) => left.localeCompare(right));
  const lines = [];
  if (!guide) {
    lines.push(`No guide to ${sourceName}'s tools is available.`);
  } else if (tools.length === 0) {
    lines.push("The session called no tool.");
  } else {
    lines.push(
      `The ${sourceName} tools this session called, what each does, and the action that matches it for you. Use your own tool for that action.`,
      "",
      `| ${sourceName} tool | Calls | What it does | Nearest action for you |`,
      "|---|---|---|---|",
      ...tools.map(([name, count]) => toolRow(guide, name, count))
    );
  }
  if (records) {
    lines.push("", `How a ${sourceName} transcript is laid out:`, "", ...records);
  }
  return lines;
}

function resourceLegend(manifest) {
  const lines = [];
  for (const kind of KIND_ORDER) {
    const entries = manifest.resources.filter((resource) => resource.kind === kind);
    if (entries.length === 0) {
      lines.push(`- **${kind}**: ${KIND_DESCRIPTIONS[kind]}. none for this session.`);
      continue;
    }
    // A session can hold hundreds of files of one kind; the manifest lists each, so this names
    // the first few and counts the rest.
    const paths = entries.slice(0, RESOURCE_PATHS).map((entry) => {
      const size = entry.bytes === null || entry.bytes === undefined ? "folder" : plural(entry.bytes, "byte");
      return `  - ${code(entry.path)} (${size}${entry.sha256 ? `, SHA-256 ${entry.sha256}` : ""})`;
    });
    if (entries.length > RESOURCE_PATHS) {
      paths.push(`  - and ${entries.length - RESOURCE_PATHS} more of this kind; the manifest lists every one with its size and hash.`);
    }
    lines.push(`- **${kind}**: ${KIND_DESCRIPTIONS[kind]}. ${entries[0].readHint}`, ...paths);
  }
  const unknownKinds = manifest.resources.filter((resource) => !KIND_ORDER.includes(resource.kind));
  for (const entry of unknownKinds) {
    lines.push(`- **${entry.kind}**: ${entry.readHint}`, `  - ${code(entry.path)}`);
  }
  if (manifest.source.profileNotes.length > 0) {
    lines.push("", "Profile folders that are not part of this session:", "");
    for (const note of manifest.source.profileNotes) {
      lines.push(`- **${note.name}**: ${note.note}.`);
    }
  }
  return lines;
}

function whereTheRecordIs(manifest, exportIndex) {
  const lines = [];
  if (exportIndex) {
    lines.push(
      `The whole conversation, in readable parts with every compaction epoch, tool call, tool result and sub-agent, is indexed in ${code(exportIndex.indexPath)}: ${plural(exportIndex.parts?.length ?? 0, "part")}${Number.isFinite(exportIndex.events) ? ` holding ${plural(exportIndex.events, "event")}` : ""}. Each event names its transcript line. Read the index first, then the part that holds the line you need.`
    );
  } else {
    lines.push("No conversation export was written; read the transcript below.");
  }
  lines.push("", "The session's own files, by kind, with how to read each:", "", ...resourceLegend(manifest));
  return lines;
}

function fidelity(manifest, noun) {
  const { target, fidelity: kept, source, counts } = manifest;
  const targetName = target.agentDisplayName ?? "the target";
  const lines = [];
  if (target.method === "seeded") {
    lines.push(`- The ${targetName} conversation holds this document as its first message, and the agent's reading of it as its first answer. Everything else is only in the files named here.`);
  } else if (target.method === "prompt-only") {
    lines.push(`- The ${targetName} thread holds none of the session's conversation; its first turn names this file.`);
  } else {
    lines.push(
      `- Imported into the ${targetName} ${noun}: ${kept.imported.length > 0 ? kept.imported.join("; ") : "nothing"}.`,
      `- Not imported: ${kept.dropped.length > 0 ? kept.dropped.join("; ") : "nothing"}.`
    );
  }
  const toolEntries = Object.entries(counts.toolCalls ?? {}).sort(([left], [right]) => left.localeCompare(right));
  lines.push(
    `- Described only by these documents: ${plural(sum(toolEntries.map(([, count]) => count)), "tool call")}${toolEntries.length > 0 ? ` (${toolEntries.map(([name, count]) => `${name}: ${count}`).join(", ")})` : ""}, of which ${plural(counts.toolErrors, "tool call")} returned an error; ${plural(counts.thinkingBlocks, "thinking block")}; ${plural(counts.attachments, "attachment")}; ${plural(counts.images, "image")}; ${plural(counts.compactions, "compaction")}; ${plural(manifest.subagents.length, "sub-agent")}; ${plural(source.unparseableLines ?? 0, "unparseable line")} in the transcript.`
  );
  if (target.staged) {
    lines.push(
      `- The transcript was copied once to a temporary folder, and that one copy was hashed, read and described here; the copy ${target.stagedCopyRemoved ? "was removed afterwards" : "could not be removed"}.`
    );
  }
  if (target.pointerInjected) {
    lines.push("- A message naming this file was added to the end of the thread.");
  } else if (target.method !== "seeded" && target.method !== "prompt-only") {
    lines.push("- No message naming this file was added to the thread; the resume command names it.");
  }
  lines.push(`- The transcript is described as of ${known(source.snapshotAt)}, when the copy was taken, and the other resources as of ${known(manifest.resourcesObservedAt)}.`);
  if (kept.warnings.length === 0) {
    lines.push("- Warnings: none.");
  } else {
    lines.push("- Warnings:", ...kept.warnings.map((warning) => `  - ${warning}`));
  }
  return lines;
}

function section(heading, lines) {
  return [`## ${heading}`, "", ...lines, ""].join("\n");
}

/**
 * Renders HANDOFF.md for `manifest` and the source reader's `excerpts` as Markdown with eleven
 * level-2 sections. `exportIndex` is the result of the conversation export, or null. Every
 * excerpt is redacted and cut to its budget, and each list of files, commands and sub-agents
 * keeps its newest entries; the document is kept within 120,000 characters by leaving out the
 * oldest recent events first, then the oldest compaction summaries.
 */
export function renderHandoff(manifest, excerpts, { exportIndex = null, conversationNoun = "conversation" } = {}) {
  // Every section and block is rendered once; only the two sections that shrink are joined again
  // while the document is over its cap.
  const head = [
    "# Session handoff\n",
    section("What this is", whatThisIs(manifest, conversationNoun)),
    section("Continue from here", continueFromHere(manifest)),
    section("Last user request", lastRequest(excerpts)),
    section("Current state", currentState(excerpts)),
    section("Open items", openItems(manifest, excerpts))
  ].join("\n");
  let filesSection = section("Files, commands and sub-agents", filesCommandsSubagents(manifest));
  const rest = [
    section("How to read the previous session", howToRead(manifest)),
    section("Where the full record is", whereTheRecordIs(manifest, exportIndex)),
    section("Fidelity", fidelity(manifest, conversationNoun))
  ].join("\n");
  let tail = [filesSection, rest].join("\n");
  const summaryBlocks = (excerpts?.compactions ?? []).map(compactionBlock);
  const eventBlocks = (excerpts?.recent ?? []).map(eventBlock);
  const assemble = (droppedSummaries, droppedEvents) =>
    [
      head,
      section("Compaction summaries", compactionSummaries(summaryBlocks.slice(0, summaryBlocks.length - droppedSummaries), droppedSummaries)),
      section("Recent activity", recentActivity(eventBlocks.slice(droppedEvents), droppedEvents)),
      tail
    ].join("\n");

  // The fewest blocks to leave out so the document fits, found by halving, because the length
  // falls as more are left out and a session can hold hundreds of summaries.
  const fewest = (count, length) => {
    let low = 0;
    let high = count;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (length(middle) <= DOCUMENT_CHARS) {
        high = middle;
      } else {
        low = middle + 1;
      }
    }
    return low;
  };
  const droppedEvents = fewest(eventBlocks.length, (count) => assemble(0, count).length);
  const droppedSummaries = fewest(summaryBlocks.length, (count) => assemble(count, droppedEvents).length);
  let text = assemble(droppedSummaries, droppedEvents);
  // A document still over its cap has the files section cut, so the sections after it, which name
  // where the full record is, are kept.
  if (text.length > DOCUMENT_CHARS) {
    const cut = "\n\n[The rest of this section was left out to keep this document within 120,000 characters; the manifest lists every file, command and sub-agent.]\n";
    filesSection = filesSection.slice(0, Math.max(0, filesSection.length - (text.length - DOCUMENT_CHARS) - cut.length)) + cut;
    tail = [filesSection, rest].join("\n");
    text = assemble(droppedSummaries, droppedEvents);
  }
  if (text.length > DOCUMENT_CHARS) {
    const note = "\n\n[The rest of this document was left out to keep it within 120,000 characters; the conversation export and the manifest hold it.]\n";
    text = text.slice(0, DOCUMENT_CHARS - note.length) + note;
  }
  return text;
}
