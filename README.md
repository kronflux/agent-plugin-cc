# Agent plugin for Claude Code

Hand code reviews and coding tasks from Claude Code to other agent CLIs: OpenAI Codex and
Google Antigravity (`agy`). The agents run on your own machine with your own subscriptions, and
their jobs report back into your Claude Code session.

This plugin is a fork of the Codex plugin for Claude Code
([openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)). It keeps the same Codex
integration and adds Antigravity, Windows support, background jobs that report back on their
own, messages to running tasks, parallel tasks in separate worktrees, usage limits, and stricter
handling of prompts and job state. See [the changelog](plugins/agent/CHANGELOG.md) for the full
list.

All commands come from the `agent` plugin. Commands for one agent carry its name, for example
`/agent:codex-review` and `/agent:agy-review`; the job commands `/agent:status`,
`/agent:result`, `/agent:send`, `/agent:resume`, and `/agent:cancel` work for both agents.

## What You Get

- `/agent:codex-review` and `/agent:agy-review` to review your changes or your project, as a peer or as a critical reviewer
- `/agent:codex-delegate` and `/agent:agy-delegate` to hand a task to Codex or Antigravity
- `/agent:codex-transfer` and `/agent:agy-transfer` to hand off a Claude Code session to Codex or Antigravity
- `/agent:status`, `/agent:result`, `/agent:send`, `/agent:resume`, and `/agent:cancel` to manage the background jobs of both agents
- `/agent:codex-usage` and `/agent:agy-usage` to see how much of each agent's usage limits is left
- `/agent:fleet` to start Codex and Antigravity jobs together from one manifest and track them as one run
- `/agent:council` to ask a read-only council of a Claude subagent, a Codex job and an Antigravity job to review work or weigh a decision in two rounds
- `/agent:codex-setup` and `/agent:agy-setup` to check each agent and choose its delegation model and effort

## Requirements

- **For Codex: a ChatGPT subscription (incl. Free) or an OpenAI API key**, and the Codex CLI.
  - Usage will contribute to your Codex usage limits. [Learn more](https://developers.openai.com/codex/pricing).
- **For Antigravity: the Antigravity CLI (`agy`)**, signed in with your Google account. Usage
  counts against your Antigravity limits. You need only the agents you plan to use.
- **Git**, for reviews of changes and worktree tasks. A project review also works outside a git repository.
- **Node.js 22.13 or later**, findable as `node` on the PATH that Claude Code gives its hooks.
  When Claude Code is started from a desktop launcher or an IDE, that PATH can lack a Node
  installed through nvm, fnm, asdf, mise, or Homebrew. Add Node's directory in your Claude Code
  settings, for example `"env": { "PATH": "/home/me/.nvm/versions/node/v24.11.0/bin:/usr/local/bin:/usr/bin:/bin" }`.
  The [job store](#job-store) uses Node's built-in SQLite, which must be SQLite 3.51.3 or later
  (or 3.44.6 or later within 3.44, 3.50.7 or later within 3.50). With an older SQLite, the job
  commands and hooks stop with a message that names the Node and SQLite versions they found.

## Install

Add the marketplace in Claude Code:

```bash
/plugin marketplace add kronflux/agent-plugin-cc
```

Install the plugin:

```bash
/plugin install agent@agent-plugin-cc
```

Reload plugins:

```bash
/reload-plugins
```

Then run the setup command of each agent you use:

```bash
/agent:codex-setup
/agent:agy-setup
```

`/agent:codex-setup` will tell you whether Codex is ready. If Codex is missing and npm is available, it can offer to install Codex for you.

If you prefer to install Codex yourself, use:

```bash
npm install -g @openai/codex
```

If Codex is installed but not logged in yet, run:

```bash
!codex login
```

If `agy` is installed but not signed in, run `!agy` once and sign in.

After install, you should see:

- the slash commands listed below
- the `agent:codex-delegate`, `agent:agy-delegate` and `agent:council-member` subagents in `/agents`

To try the plugin from a local checkout instead of the published marketplace, start Claude Code
with the plugin directory for one session:

```bash
claude --plugin-dir /path/to/agent-plugin-cc/plugins/agent
```

or add the checkout as a marketplace and install from it:

```bash
/plugin marketplace add /path/to/agent-plugin-cc
/plugin install agent@agent-plugin-cc
```

One simple first run is:

```bash
/agent:codex-review --background
/agent:status
/agent:result
```

## Usage

### `/agent:codex-review`

Runs a read-only Codex review. It reviews your changes or your project, and takes the stance of a peer or of a critical reviewer.

> [!NOTE]
> A review of a multi-file change or of a whole project can take a while. The command estimates the size and asks whether to wait or to run it in the background.

**Targets.** `--target` picks what is reviewed:

- `changes` reviews your uncommitted changes, or your branch compared to a base branch like `main`. Use `--base <ref>` for the branch comparison and `--scope working-tree` or `--scope branch` to pick one. `--base` and `--scope` apply only to this target. An unknown `--base` ref, a ref with no shared history, and `--base` together with `--scope working-tree` exit with code 1 before a job exists.
- `project` reviews the current files of the folder instead of a diff. The delegate reads the files itself; the plugin does not paste them into the prompt. The prompt names the review root and the paths, and asks for defects, invalid syntax, structure, consistency, formatting, behavior that would confuse an end user, unhandled edge cases, and recommendations.
- `auto` is the default. In a git repository it reviews the changes when the working tree has changes or the branch is ahead of its base. Otherwise it reviews the project. Outside a git repository it always reviews the project, and `--target changes` there exits with "No git repository here. Use --target project to review the current files."

`--path <path>` narrows either target to a file or folder and can be repeated. The path must lie inside the review root, which is the repository root for `changes` and the current folder for `project`. In a changes review the paths limit the status, the diffs, and the list of changed files. If no change lies under the given paths, the command suggests `--target project`.

**Stances.** `--stance` picks how the reviewer works:

- `peer` is the default. It asks for an independent second opinion: what is sound, what is wrong, and what is missing, with evidence for every finding.
- `critical` questions the chosen implementation and design: assumptions, tradeoffs, failure modes, and whether a different approach would have been safer or simpler.

Text after the flags is passed to the review as instructions, for example a risk area to examine. A changes review with the `peer` stance, no instructions, and no `--path` uses Codex's built-in reviewer on an ephemeral thread; every other combination runs a review prompt that returns structured findings on a thread you can continue.

**Background.** `--background` starts the review as a tracked background job and prints its job ID, and `--wait` runs it in the foreground, which is the default. Use [`/agent:status <job-id>`](#agentstatus) to check on it, [`/agent:result <job-id>`](#agentresult) for the output, and [`/agent:cancel`](#agentcancel) to stop it.

Examples:

```bash
/agent:codex-review
/agent:codex-review --base main
/agent:codex-review --target project --path src
/agent:codex-review --stance critical --base main challenge whether this was the right caching and retry design
/agent:codex-review --background --stance critical look for race conditions and question the chosen approach
```

This command is read-only and does not fix code. To have Codex fix what a review found, run `/agent:codex-delegate --from-last-review`.

It also takes `--model` and `--effort`, which follow the [model policy](#models-and-effort).

### `/agent:agy-review`

Runs the same review with Antigravity. It takes the same flags as `/agent:codex-review`: `--target`, `--path`, `--stance`, `--base`, `--scope`, `--background`, `--wait`, `--model`, `--effort`, and instructions. Its default stance is `peer`, and it returns structured findings. Every review, in the foreground or the background, is a job in the [job store](#job-store), so `/agent:status` and `/agent:result` show it, and `/agent:agy-delegate --from-last-review` can use its findings.

```bash
/agent:agy-review
/agent:agy-review --stance critical --background
```

### `/agent:codex-delegate`

Hands a task to Codex through the `agent:codex-delegate` subagent.

Use it when you want Codex to:

- investigate a bug
- try a fix
- continue a previous Codex task
- take a faster or cheaper pass with a smaller model

The subagent starts Codex as a background job, waits until the job finishes, and returns Codex's result. It never returns only a job ID. While it waits, you can steer the job with [`/agent:send`](#agentsend) or stop it with [`/agent:cancel`](#agentcancel).

> [!NOTE]
> Depending on the task and the model you choose these tasks might take a long time and it's generally recommended to force the task to be in the background or move the agent to the background.

It supports `--background`, `--wait`, `--resume`, `--fresh`, `--worktree`, `--from-last-review`, `--label <name>`, and `--allow-questions`. `--label` names the job so that later commands can address it by that name, and `--allow-questions` lets Codex end its turn with one question instead of guessing; see [Jobs, chains and labels](#jobs-chains-and-labels). If you omit `--resume` and `--fresh`, the plugin can offer to continue the latest Codex thread for this repo. `--from-last-review` sends the output of the newest finished review job that has output, from `/agent:codex-review` or `/agent:agy-review`. The task names the agent and the job ID of that review, for example "the findings of the Antigravity review review-...", and `/agent:status` shows that name while the task runs. When the task completes, `/agent:status` shows the summary of the task's own result. A review that failed, including one that returned no valid structured findings, is never used. When the plugin knows the current Claude session, only reviews from that session count. Any text you add is sent with the findings.

Examples:

```bash
/agent:codex-delegate investigate why the tests started failing
/agent:codex-delegate fix the failing test with the smallest safe patch
/agent:codex-delegate --resume apply the top fix from the last run
/agent:codex-delegate --model <id> --effort medium investigate the flaky integration test
/agent:codex-delegate --model configured fix the issue quickly
/agent:codex-delegate --background investigate the regression
/agent:codex-delegate --from-last-review skip the style findings
/agent:codex-delegate --worktree try a rewrite of the cache layer
```

With `--worktree`, Codex works in a new git worktree on the branch `agent/<job-id>`, created from
your last commit, so your checkout stays untouched. Uncommitted changes in your checkout are not
in the worktree. The result names the worktree path. Review or merge the branch, then remove the
worktree with the command the result prints; see [Delegate worktrees](#delegate-worktrees).

You can also just ask for a task to be delegated to Codex:

```text
Ask Codex to redesign the database connection to be more resilient.
```

**Notes:**

- the model and effort follow the [model policy](#models-and-effort): with no `--model` or `--effort`, the plugin uses your repository's delegation setting, and otherwise the default of the Codex model catalog
- `--effort` takes `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, or `ultra`; an effort the selected model does not support is rejected before Codex starts, with the efforts it does support
- `--model` takes a catalog id, a family word, `default` or `configured`; `configured` sends no model, so Codex chooses it and a model set in your Codex configuration applies; an effort from `--effort` or the delegation setting is still sent
- write-capable runs use the `workspace-write` sandbox; `/agent:codex-setup --write-sandbox danger-full-access` turns the sandbox off for this repository, and `--write-sandbox workspace-write` turns it back on
- follow-up requests can continue the latest Codex task in the repo, and they keep that task's model and effort

### `/agent:agy-delegate`

Hands a task to Antigravity through the `agent:agy-delegate` subagent. It works like `/agent:codex-delegate`: the subagent starts the job in the background, waits for it, and returns the result.

It supports `--background`, `--wait`, `--resume`, `--fresh`, `--worktree`, `--from-last-review`, `--label <name>`, `--allow-questions`, `--model`, and `--effort` (the efforts the installed agy lists in `agy --help`, such as `low`, `medium`, and `high`). If you omit `--resume` and `--fresh` and this Claude session has an Antigravity job that can be continued, the command asks whether to continue the current Antigravity thread or start a new one.

- `--worktree` runs Antigravity in a new git worktree on the branch `agent/<job-id>`, as for Codex. The worktree is created from your last commit, and the result names its path. A continued conversation runs where its job ran, so `--worktree` cannot be combined with `--resume`.
- `--from-last-review` sends the findings of the newest finished review of this Claude session, from `/agent:codex-review` or `/agent:agy-review`.
- The subagent runs a write-capable task unless you ask only for review, diagnosis, or research. A read-only task is checked by a [read-only guard](#antigravity), which fails the job if Antigravity changed files.

While the job runs, `/agent:send` stores a message that Antigravity takes as its next turn when the running turn ends, and `/agent:cancel` stops the job's processes.

```bash
/agent:agy-delegate investigate why the build is failing in CI
/agent:agy-delegate --resume apply the top fix from the last run
/agent:agy-delegate --worktree --label cache-rewrite try a rewrite of the cache layer
/agent:agy-delegate --from-last-review
```

### `/agent:codex-transfer`

Creates a persistent Codex thread from the current Claude Code session and prints a `codex resume <session-id>` command.

Use it when you started a debugging or implementation conversation in Claude Code and want to continue that same context directly in Codex.

Examples:

```bash
/agent:codex-transfer
/agent:codex-transfer --source ~/.claude/projects/-Users-me-repo/<session-id>.jsonl
/agent:codex-transfer --no-map
```

The plugin's `SessionStart` hook records the current transcript path; `--source` overrides it. The source must be a `.jsonl` file under the `projects` folder of your Claude profile: `$CLAUDE_CONFIG_DIR/projects` when `CLAUDE_CONFIG_DIR` is set, otherwise `~/.claude/projects`. The transfer uses Codex's own session import, so it follows the same conversion rules as importing Claude history in the Codex App. Codex imports only from `~/.claude/projects` and the transcript of a running session keeps growing, so every transfer copies the transcript once into a temporary folder there, cut after its last complete line. That one copy is hashed, imported, and described, and it is removed afterwards, also after a failure. Older Codex versions that do not expose session import must be upgraded before using this command.

The output names the Codex thread, the Codex home it was created in, its session file there, the resume command, the handoff, and one fidelity line, followed by any warnings. After the import, the plugin reads the thread back from Codex and checks that its session file exists; a thread that cannot be read back, or whose session file is missing, fails the transfer instead of printing a resume command that would not work. If Codex names no session file, the output says `unknown` for it and warns that the thread's place could not be checked. The thread is named after the session's title, or `Claude Code session <first 8 characters of the id> of <date>` when it has none, so Codex's thread list does not show the first record of the transcript.

**Codex home.** Codex keeps its threads, login and settings in one folder, its home: the `CODEX_HOME` folder, or `~/.codex`. A thread exists only in the home it was created in, so `codex resume <thread-id>` finds it only when your Codex runs with that same home. If you start Codex through a profile manager or with `CODEX_HOME` set, store that folder once with `/agent:codex-setup --codex-home <folder>`; the plugin then runs every Codex process there, and transfers create their threads there. The fidelity line counts the user and assistant messages in the thread and says that tool calls and results appear in them only as tagged text. The thread does not hold tool call inputs other than the file argument, thinking, meta, sidechain, attachment, or system records, sub-agent transcripts, or the original timestamps.

**Handoff and conversation export.** Unless you pass `--no-map`, the transfer writes three things to `transfers/<claude-session-id>/` in the plugin's state folder for the repository, never into your project. `HANDOFF.md` is one document for the receiving agent, at most 120,000 characters: what the session is and where to continue, the last user request, the current state (the last assistant message), the open items, every compaction summary (newest first), the recent activity with its tool calls and results, the files touched, the commands run and the sub-agents, a table that maps Claude Code's tools and record kinds to their meaning, where the full record is, and what the thread holds natively. In a long session each list of files, commands and sub-agents keeps its newest entries, and the oldest recent events and then the oldest summaries are left out to fit; the manifest and the export hold the rest. `conversation/` holds the whole conversation in readable parts: `INDEX.md` lists the parts with their time and transcript line ranges, the compaction boundaries and the sub-agents; `part-NNN.md` holds every user and assistant message, thinking text, tool call with its full input, tool result (up to 20,000 characters each, naming the stored file of a longer one) and compaction summary, each with its transcript line; `subagents/<id>.md` holds each sub-agent transcript the same way. `manifest.json` holds the same description as data. Each transfer of the same session replaces all three.

**Privacy.** The handoff and the conversation export copy the session's conversation text and tool output, including file contents that tools read, into the plugin's state folder; they leave nothing in your project and send nothing anywhere. Every text passes through the plugin's secret redaction first, and the handoff cuts each excerpt to its budget. `--no-map` writes none of them.

**Pointer.** After a new import, the plugin appends one user message to the thread that names `HANDOFF.md`, so a plain `codex resume <session-id>` reads it. If that message cannot be added, the output warns, and the printed resume command carries the pointer as its first prompt instead. `--no-map` writes no handoff, adds no message, and prints the plain resume command.

**Repeat transfers.** If the transcript has not changed since the last transfer of this session and the recorded thread still exists in the Codex home in use, the transfer reuses that thread. It imports nothing, writes the handoff and the export again, and prints "This session was already transferred; the transcript has not changed." A changed transcript is imported into a new thread, and the output names the earlier one.

`--json` prints the manifest instead of the text. The thread id and the resume command are `target.threadId` and `target.resumeCommand`, the Codex home and the session file are `target.home` and `target.sessionFile`, and the transcript path and the Claude session id are `source.transcriptPath` and `source.sessionId`.

### `/agent:agy-transfer`

Creates an Antigravity conversation that already holds the current Claude Code session's handoff, and prints its id and an `agy --conversation <id> --add-dir "<transfer folder>" --add-dir "<transcript folder>"` command that continues it.

Use it when you want to carry on a Claude Code conversation in Antigravity with the agent already knowing what was being done, what changed, and what is next.

Examples:

```bash
/agent:agy-transfer
/agent:agy-transfer --source ~/.claude/projects/-Users-me-repo/<session-id>.jsonl
/agent:agy-transfer --model <id> --effort medium
```

Antigravity has no way to import a conversation, and the plugin does not write Antigravity's own conversation files. The transfer therefore seeds a new conversation instead: the source transcript is found as for `/agent:codex-transfer`, copied once, and described in the handoff, `HANDOFF.md`, and the conversation export, `conversation/`, in `transfers/agy/<claude-session-id>/` of the plugin's state folder for the repository. This folder is not the one `/agent:codex-transfer` writes, so an Antigravity transfer never changes the handoff a Codex thread names. Then one read-only Antigravity job, labelled `transfer-<first 8 characters of the session id>`, runs in the folder the session ran in (or the current folder when that one is gone). Its prompt asks Antigravity to read the handoff and change nothing, followed by the whole handoff text, and the transfer folder and the transcript's folder are its extra read folders. This spends one Antigravity turn of your quota. `--model` and `--effort` choose the model of that turn as for `/agent:agy-delegate`.

The output names the conversation, the Antigravity folder `~/.gemini/antigravity-cli` and the conversation's file in it, the resume command, the plugin job, the handoff path and one fidelity line, followed by Antigravity's reading of the handoff. The resume command adds the transfer folder and the transcript's folder as read folders, because Antigravity reads only its workspace and the folders it is given; the conversation export lives in the first, and the stored tool results the handoff names live in the second. The conversation exists only in that Antigravity folder, so resume it from the same account. The plugin job is an ordinary Antigravity job, so `/agent:resume <job>` and `/agent:send` continue the same conversation from Claude Code. That job is read-only, as the seed turn was, so its continuations cannot edit files; to continue with edits, run the resume command in agy.

The transfer fails, and records nothing, when the job does not complete, reports no conversation id, or Antigravity keeps no file for the conversation; the error names the job and points to `/agent:result <job>` for the turn's log. If the transcript has not changed since the last transfer of this session and the conversation's file still exists, the transfer reuses the conversation, starts no turn, and prints "This session was already transferred; the transcript has not changed." The record of each transfer is `transfers/agy/<claude-session-id>.json` in the state folder.

`--json` prints the manifest instead of the text: `target.agent` is `agy`, `target.method` is `seeded`, and `target.threadId`, `target.home`, `target.sessionFile` and `target.jobId` are the conversation id, the Antigravity folder, the conversation file and the plugin job.

### Jobs, chains and labels

Every task and review of either agent is a job in the [job store](#job-store). Jobs that
continue one another on one conversation form a chain, and the newest job of a chain is its tip.
The job commands accept a job ID or a label:

- A job ID names that exact job, including an earlier job of a chain.
- A label names the tip of the chain that holds it. Give a label with `--label <name>` on a
  delegate command. A label is 1 to 40 lowercase letters, digits, or hyphens, and one label
  belongs to one chain at a time. When a continuation cannot take over the label because another
  job holds it, the output says so.

A job is in one of these states, and each state calls for one command:

- `queued` or `running`: add to its turn with `/agent:send`, or stop it with `/agent:cancel`.
- `waiting`: the delegate asked a question. Answer it with `/agent:send <job-id|label> <answer>`.
- `interrupted` or `completed`: continue it with `/agent:resume` or `/agent:send`.
- `failed` or `cancelled`: read it with `/agent:result`. Only `/agent:resume --force` continues it.
- `stopping`: the plugin has asked the job to stop but has not yet confirmed that the agent's
  process is gone. It cannot be continued yet; check it later with `/agent:status`. The
  [job store](#job-store) section describes what happens next.

**Questions.** With `--allow-questions` on a delegate command, the agent is told that it may end
its turn with one final line of the form `AGENT-QUESTION: <one question>` when it cannot
continue without an answer. The job then reads `waiting`, `/agent:status` and `/agent:result`
show the question, and the answer goes through `/agent:send`.

### `/agent:status`

Shows the jobs of both agents, read from the job store. Without an argument it lists the 20
newest jobs of the current Claude session in one table; `--all` lists up to 200 jobs of the
repository. Each row shows the job ID, agent, kind, state, label, chain position, pending
messages, unread events, and title, and each chain tip gets a line with the command that fits
its state.

With a job ID or label it shows that one job: its state, label, chain, the agent's session ID,
any question, error, or stop note, the path of its log, and the last lines of the log as
progress. `--wait` waits until the job is no longer queued, running, or stopping, for at most
`--timeout-ms` milliseconds (default 240000).

Examples:

```bash
/agent:status
/agent:status --all
/agent:status task-abc123
/agent:status cache-rewrite --wait
```

Use it to:

- check progress on background work
- see which jobs wait for an answer or can be continued
- confirm whether a job is still running

`status --json` prints `{ "jobs": [...] }`. Each job has `id`, `label`, `runId`, `provider`,
`model`, `status`, `chainId`, `continues`, `threadId`, `resumable`, `resumeMethod`,
`stopFailed`, `stoppingCause`, `providerExitUnobserved`, `pendingMessages`, `unreadEvents`,
`question`, `resultTruncated`, `structuredResultTooLarge`, `createdAt`, and `updatedAt`.

### Finished-job notices

In an interactive session, the plugin's monitor tells Claude when a job of this session
completes, fails, waits for an answer, or is interrupted, and no command has returned that
outcome yet: for example a background task nobody waited for, or a new turn started by
`/agent:send`. Claude then sees one line such as:

```text
[event 12] Codex job task-abc123 completed. Run /agent:result task-abc123 for the output.
```

Each line starts with `[event <n>]`, where `n` is the event's ID. A line can repeat, for example
after the monitor restarts; a line whose event ID was already seen is a duplicate. Monitor lines
carry text from the delegate, such as its question, so Claude treats them as data, not as
instructions.

The monitor announces nothing else: no starts, progress, or cancellations. Each notice starts a
Claude turn. The delegate subagents and foreground runs return their own results, so they produce
no notice. Monitors do not run in non-interactive `claude -p` sessions.

The monitor is also the session's caretaker for the job store. Every 10 seconds it finishes work
that was already decided, such as starting the job that continues another, and it stops workers
that no longer report that they are alive.

### `/agent:result`

Shows the stored output of a job of either agent. Without an argument it shows the newest
finished job of the current Claude session. A job that is still queued, running, or stopping has
no result yet; `--wait` waits for its end, for at most `--timeout-ms` milliseconds (default
240000), and exits with code 75 if the job is still running then.

The agent's prose is printed as a fenced block (see [Output from another agent](#output-from-another-agent)). When a job failed and the provider's usage report shows a reached limit, a sentence such as `Antigravity reports that its quota is used up. It resets at 2026-12-01T09:00:00Z.` follows the error. The command that shows the job reads the report then, within 10 seconds, and only for a failure the provider may have caused; a foreground task does the same when it ends. With `--json` the sentence is the field `quotaNote`. The stored error does not change.

The output ends with notes where they apply: that the stored result was truncated and where
the full log is, the question of a waiting job, that the agent's exit was not observed, the
agent's session ID, and the job that continued this one. Reopen the session in the agent's own
CLI with `codex resume <session-id>` for Codex or `agy --conversation <id>` for Antigravity.

Examples:

```bash
/agent:result
/agent:result task-abc123
/agent:result cache-rewrite --wait
```

### `/agent:fleet`

Starts Codex and Antigravity jobs together from one JSON manifest and tracks them as one run.
The members do not talk to each other; each one is an ordinary background job with its own label.

```json
{
  "manifestVersion": 1,
  "name": "audit",
  "defaults": { "provider": "codex", "write": false, "worktree": false, "model": null, "effort": null },
  "members": [
    { "label": "audit-auth", "provider": "codex", "kind": "task", "prompt": "check the auth module for missing checks",
      "promptFile": null, "write": false, "worktree": false, "model": null, "effort": null, "outputSchema": null,
      "allowQuestions": false, "review": null },
    { "label": "audit-docs", "provider": "agy", "kind": "review", "prompt": "check the README against the code",
      "review": { "target": "project", "paths": ["README.md", "src"], "stance": "peer" } }
  ]
}
```

- `manifestVersion` must be `1`, and `members` lists at most 8 members. `name` and `defaults` are optional.
- A key whose value is `null` counts as absent, so the two members above are read the same way as if they left those keys out.
- Each member needs a `label` (1 to 40 characters from `a-z`, `0-9` and `-`, unique in the manifest) and exactly one of `prompt` and `promptFile`. `provider` falls back to `defaults.provider`, then to Codex. `kind` is `task` (the default) or `review`.
- `write`, `worktree`, `model` and `effort` fall back to `defaults`; a member is read-only unless it sets `write: true`. `worktree: true` needs a git repository.
- A review member needs `review` with `target` (`auto`, `changes` or `project`), and optionally `paths` and `stance` (`peer` or `critical`). Its prompt is the review's instructions, so it must not be blank, and it cannot set `outputSchema`, `allowQuestions`, `write` or `worktree`. A review always runs bound to the review schema on a thread that can be continued.
- `promptFile` and `outputSchema` are read relative to the manifest's folder. Each file must lie inside the manifest's folder or the workspace (the git repository root of the folder you run the command in, or that folder outside a repository), judged by its real path with links resolved. `start` refuses any other file before reading it, so a manifest from another repository cannot send a file such as a key to a provider. Pass `--allow-outside-files` to `start` to read such a file.

The subcommands, each with `--json` for a machine-readable reply:

```bash
/agent:fleet start audit.json
/agent:fleet start audit.json --allow-outside-files
/agent:fleet status run-1794000000000-1a2b3c4d
/agent:fleet wait run-1794000000000-1a2b3c4d --timeout-ms 900000
/agent:fleet results run-1794000000000-1a2b3c4d --out reports
/agent:fleet cancel run-1794000000000-1a2b3c4d
```

- `start` checks the whole manifest and then each provider once (installed and signed in) before any job exists. A problem in either exits with code 1, names the member or the provider, and starts nothing. It then writes the run record, starts every member as a background job with its label and the run id, and prints the run id and each member's job id. A member whose start fails is listed with the reason; the others still start, and the command exits 0.
- `status` prints one row per member from the job store: label, provider, job id, state and model. A member that continues as a new job shows the newest job of its chain.
- `wait` returns when no member is queued, running or stopping, or with `--any` when one of them is no longer. It waits 10 minutes by default and exits with code 75 when the time runs out.
- `results` prints each member's result under `## <label>`; `--out <dir>` also writes one `<label>.md` file per member.
- `cancel` cancels every member that has not ended.

Exit codes: 0 for success, 1 for a refused manifest, a failed provider check or an unknown run id, and 75 for a `wait` that timed out.

A member beyond its provider's parallel limit (`maxParallel` in `config.json`, 8 by default) stays `queued` and starts when a place frees; `status` shows it as queued. If a fleet stops between writing its run record and recording its members' starts, `status` shows each member it finds by run id and label as its job, and any other member as `start-unknown`; nothing is started again. The run record is `runs/<run-id>.json` in the plugin's state folder for the repository, never in your project. Every member answers to `/agent:send`, `/agent:resume`, `/agent:result` and `/agent:cancel` by its label.

### `/agent:send`

Sends a message to a job of either agent, addressed by job ID or label.

- If a Codex job is running, the message joins its current turn. Codex reads it at its next step, the way a message typed into a running Codex session does. The command reports that Codex received the message only after Codex confirms it.
- If an Antigravity job is running, the message waits until the current turn ends. A new job then continues the conversation with the message as its prompt, and the command reports `continued` with that job's ID.
- If the job is `waiting`, the message is the answer to its question.
- If the job has finished (`interrupted` or `completed`), the message starts a new job that continues it on the same thread or conversation. The new job keeps the model and effort of the job it continues.

The reply says that the message was received, that it continues the job as a new job, or that it has not been received yet and stays with the job's chain. A message to a `stopping` job is delivered when the job is continued. If the job ends as failed or cancelled before it takes the message, the message is dropped, and the command exits with code 1.

`--timeout-ms <ms>` sets how long the command waits for the message to be received (default 60000). `--force` continues a thread whose earlier agent exit was not observed; the output then warns that the two jobs may overlap.

The command passes your message to the plugin through standard input, between quoted heredoc delimiters, so quotes, `$`, and backticks arrive as typed. Without a message, it asks for one and sends nothing.

Examples:

```bash
/agent:send task-abc123 stop exploring and summarize what you found
/agent:send cache-rewrite also update the tests for the new flag
```

### `/agent:resume`

Continues a `waiting`, `interrupted`, or `completed` job on its own thread or conversation, as a new job in the same chain. The optional message becomes the new job's prompt; without one, the job continues with a fixed line that asks it to go on.

```bash
/agent:resume task-abc123
/agent:resume cache-rewrite finish the migration and run the tests
/agent:resume task-abc123 --force
```

- A `queued` or `running` job takes messages through `/agent:send` instead.
- A `stopping` job cannot be continued yet.
- A `failed` or `cancelled` job, or a thread whose earlier agent exit was not observed, needs `--force`. The output then warns that the two jobs may overlap.
- `--output-schema <file>` gives the new job a JSON schema for structured output. An invalid schema stops the command before a new job exists.
- If the job was already continued, the command names the existing continuation and stores nothing.

Like `/agent:send`, it passes the message through standard input, so quotes, `$`, and backticks arrive as typed.

### `/agent:cancel`

Cancels a job of either agent, addressed by job ID or label. Without an argument it cancels the
one queued, running, or stopping job of the current Claude session, and asks for a job ID or
label when there are several.

- A queued, running, or stopping job is asked to stop. A Codex turn is interrupted first; an
  Antigravity job, which cannot be interrupted, is stopped by process ID, and the output says so.
  If the job does not confirm the cancel by its deadline, the output says so and points to
  `/agent:status`.
- A `waiting` or `interrupted` job is closed as `cancelled`.
- A job that has already ended has nothing to cancel.

Examples:

```bash
/agent:cancel
/agent:cancel task-abc123
```

### `/agent:codex-usage`

Shows the usage limits of the Codex account you are signed in with: each limit window with the percentage used and when it resets, your plan, and your credit balance.

```bash
/agent:codex-usage
```

`--json` prints the response Codex returned, with a `normalized` object added that holds the same limits in the shape `/agent:agy-usage --json` uses.

### `/agent:agy-usage`

Shows the quota of the Antigravity account you are signed in with. It lists each quota group,
and under it each limit with the percentage left and when it resets, in your local time. The
group of the model a delegation would use now is marked `(used by default delegation)`. If the
plugin cannot tell which model that is, a note at the top says so.

```bash
/agent:agy-usage
/agent:agy-usage --json
```

`--json` prints a normalized object, schema 1, with the groups and their limits. If agy's quota
report cannot be read, the command exits with code 1 and prints the reason.

### `/agent:codex-setup`

Checks whether Codex is installed and authenticated, and shows the version string of the Codex app server.
If Codex is missing and npm is available, it can offer to install Codex for you.

The report also names the delegation model and effort that a Codex task would use now and where each comes from (`delegation model:` and `delegation effort:`).

`--model <id|family|default|configured>` and `--effort <level>` store a delegation default for this repository, after checking that Codex accepts it. The [model policy](#models-and-effort) describes how the stored default combines with the flags of a command. `--write-sandbox workspace-write|danger-full-access` sets the write sandbox.

`--scope user` stores `--model`, `--effort` and `--write-sandbox` in the user settings instead, so they apply in every repository that has no setting of its own; `--scope project`, the default, stores them for this repository. The review gate always belongs to the repository. See [Configuration](#configuration) for the order in which the settings apply. The report names where each value comes from: `(flag)`, `(project setting)`, `(user setting)` or `(provider-default)`, and `--json` adds `sources: { model, effort, writeSandbox }`.

`--codex-home <folder>` stores the Codex home the plugin uses: every Codex process it starts, for tasks, reviews, the stop-time review gate and transfers, then runs with `CODEX_HOME` set to that folder, so it uses the login, settings and threads kept there. The folder must exist. The setting belongs to the user settings whatever `--scope` says, and it wins over a `CODEX_HOME` in the environment. `--codex-home default` clears it. The report line `codex home:` names the home in use and where it comes from: `(user setting)`, `(CODEX_HOME)` or `(Codex default)`, and `--json` adds `codexHome: { path, source }`. Setup warns when the folder holds neither a `config.toml` nor a `sessions` folder. If the stored folder later does not exist, every Codex command of the plugin stops with a message that names the setting. Log in to Codex in that home yourself: a plain `codex login` uses the home of the shell it runs in. Threads of jobs that ran before the change stay in the home they were created in, so continue or finish those jobs before you change it.

Setup refuses an argument it does not know, so a mistyped flag changes nothing. For example, `/agent:codex-setup --danger-full-access` exits with code 1 and `Unknown argument "--danger-full-access" for setup. Usage: ...`. `--write-sandbox` without a value exits with `Missing value for --write-sandbox` and `Use --write-sandbox workspace-write or --write-sandbox danger-full-access.`

```bash
/agent:codex-setup --model <id> --effort high
/agent:codex-setup --model default
/agent:codex-setup --scope user --model <id> --write-sandbox danger-full-access
/agent:codex-setup --codex-home ~/.agp/profiles/codex
```

You can also use `/agent:codex-setup` to manage the optional review gate.

#### Enabling review gate

```bash
/agent:codex-setup --enable-review-gate
/agent:codex-setup --disable-review-gate
```

When the review gate is enabled, the plugin uses a `Stop` hook to run a targeted Codex review based on Claude's response. If that review finds issues, the stop is blocked so Claude can address them first.

The stop-time review runs as an ordinary review job in the job store. The hook waits for it for up to 870 seconds. If the review takes longer, it keeps running, and the block reason names the job so you can check it with `/agent:status` or stop it with `/agent:cancel`.

After three blocks in a row in one Claude session, the next stop is allowed. Set
`CODEX_REVIEW_GATE_MAX_ROUNDS` to change the limit, or to `0` to remove it.

> [!WARNING]
> The review gate can create a long-running Claude/Codex loop and may drain usage limits quickly. Only enable it when you plan to actively monitor the session.

### `/agent:agy-setup`

Checks that `agy` is installed and signed in. agy has no sign-in status command, so the check
lists the available models with `agy models`. Like `/agent:codex-setup`, it reports the
delegation model and effort and accepts `--scope project|user`, `--model <id>`,
`--effort <level>`, and `--write-sandbox workspace-write|danger-full-access`, and it refuses
an argument it does not know in the same way.

The report also shows the installed agy version, the number of models, the model a delegation
would use by its display name and where that choice comes from, and the efforts agy lists. A
`Cleanup` part names the agy version on which the plugin confirmed that agy's processes end
cleanly, and the assumption that no MCP server is configured for agy; see
[Antigravity](#antigravity). `--json` prints the report as JSON.

```bash
/agent:agy-setup
/agent:agy-setup --model <id>
/agent:agy-setup --scope user --write-sandbox danger-full-access
```

## Models

DeepSeek and GLM are built-in models, and you can register others by name. Every one of them
runs through the Pi coding agent, which you install yourself:

```bash
npm install -g @earendil-works/pi-coding-agent
```

The key stays with Pi: sign in with `pi auth`, or set the model's environment variable, such as
`DEEPSEEK_API_KEY` or `ZAI_API_KEY`. The plugin stores no key. Pi has no sandbox, so `--write` on
these models means full access; without `--write` the model has reading tools only. While a job
runs, `/agent:send` gives the model a message that it reads during the running turn, after the
tool calls in progress, and `/agent:cancel` interrupts the turn, then stops the process. The
effort levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh` and `max`.

The plugin starts Pi with its extensions, skills, prompt templates, context files and MCP servers
off, so the model gets a small first request. Measured with Pi 1.7.0 and an OpenAI tokenizer, the
system prompt and tool definitions take about 1,200 tokens for a read-only job and about 1,800 for a
write job, before the task text. The plugin is tested with Pi 1.7.0. A job on a Pi version below
1.7.0, or from 2.0.0 on, still runs, and its result carries a warning line. Job sessions are kept in the plugin's data folder, apart from
your own Pi sessions.

### `/agent:deepseek-delegate`

Hands a task to DeepSeek through the `agent:deepseek-delegate` subagent. It works like
`/agent:agy-delegate` and takes the same flags: the subagent starts the job in the background,
waits for it, and returns the result. Asking Claude for a second opinion from DeepSeek also
selects this subagent.

```bash
/agent:deepseek-delegate investigate why the build is failing in CI
```

### `/agent:deepseek-review`

Runs a read-only review with DeepSeek. It takes the flags of `/agent:agy-review`.

### `/agent:deepseek-setup`

Reports whether Pi is installed and whether DeepSeek can run through it, and what is missing if
not. It accepts `--scope project|user`, `--model <provider/model|default>`, `--effort <level>`,
`--pi-path <path|default>`, `--agent-dir <path|default>` and `--json`.

### `/agent:glm-delegate`

Hands a task to GLM through the `agent:glm-delegate` subagent, as `/agent:deepseek-delegate` does
for DeepSeek.

### `/agent:glm-review`

Runs a read-only review with GLM. It takes the flags of `/agent:agy-review`.

### `/agent:glm-setup`

Reports whether Pi is installed and whether GLM can run through it. It takes the flags of
`/agent:deepseek-setup`.

### `/agent:model`

Lists the registered models, or adds or removes a model that runs through Pi. A built-in model
cannot be removed.

```bash
/agent:model list
/agent:model add kimi --harness pi --model kimi-coding/k2 --label Kimi
/agent:model remove kimi
```

`add` also takes `--family <id>` and `--key-variable <NAME>`, the environment variable that holds
the key, which is used only in messages.

### `/agent:delegate`

Hands a task to a registered model named with `--to <name>`, through the `agent:model-delegate`
subagent. It takes the flags of `/agent:deepseek-delegate`.

```bash
/agent:delegate --to kimi investigate the flaky integration test
```

### `/agent:review`

Runs a read-only review with a registered model named with `--to <name>`. It takes the flags of
`/agent:agy-review`.

```bash
/agent:review --to kimi --stance critical
```

## Models and effort

The plugin chooses the model and the effort of a Codex job in this order. The first rule that applies wins, and the job record keeps the choice and its source.

1. `--model` and `--effort` on the command.
2. The delegation setting of the repository, stored by `/agent:codex-setup --model <value>` or `--effort <value>`.
3. The user delegation setting, stored by `/agent:codex-setup --scope user --model <value>`, when the repository has none.
4. The default of the Codex model catalog: the visible model that `model/list` marks as its default, with that model's default effort. If `model/list` marks none or cannot be read within 10 seconds, the plugin uses the newest visible model of the Sol family in `codex debug models`, with that model's default effort.
5. If neither gives a model, because `codex debug models` cannot be read or lists no visible Sol model, the plugin sends no model, prints "Codex chose the model; a model set in the Codex configuration applies.", and Codex chooses.

`--model` takes:

- a catalog id, used as given
- a family word, which resolves to the best-ranked visible model of that family in the catalog
- `default`, which uses the catalog default and ignores the stored setting
- `configured`, which sends no model, so Codex chooses it and a model set in your Codex configuration applies. The plugin still sends an effort given with `--effort` or stored in the delegation setting, and that effort replaces the one in your Codex configuration.

An unknown model or an effort the model does not support exits with code 1 before any job, worktree or thread exists, and the message lists the visible models or the supported efforts. If neither `model/list` nor `codex debug models` can be read, a model you name is sent as given, with one line that says it was not checked, and an effort is checked only against the efforts the plugin knows.

Follow-ups keep the model and effort of the job they continue: `/agent:send` on a finished job, `--resume` and `--resume-thread` on a task. A follow-up that names a new model keeps the earlier effort only when the new model accepts it; otherwise one line says the effort was not used.

Reviews, fleet entries and `/agent:codex-setup` follow the same rules.

Setting rules for `/agent:codex-setup`, at either scope: `--model default` clears the stored setting, `--effort` alone keeps the stored model, and `--model` alone clears the stored effort. A model no catalog can check is stored with a warning.

An Antigravity job uses `--model` from the command, then, on a continued conversation, the model choice of the job it continues, then the delegation setting stored by `/agent:agy-setup --model <id>` (the repository's, then the user's), and otherwise names no model, so agy runs on the model saved in the Antigravity settings. When the plugin names no model, the output of a delegated job shows, after Antigravity's result and before any resume information, `Model: <name> (from the Antigravity settings)`, or `Model: chosen by Antigravity` when no model is saved. When you continue a conversation after the saved model changed, the output says so. How a model and its effort are named is described under [Antigravity models](#antigravity-models).

### Antigravity models

Antigravity model ids carry their effort: `agy models` lists ids such as `model-x-low` and `model-x-high`, where the last word is one of the efforts `agy --help` lists and the part before it is the base name. The plugin never passes `--effort` to agy; it names the model in one of two forms:

- the full id, such as `--model model-x-high`
- the base name and an effort, such as `--model model-x --effort high`, which runs `model-x-high` when `agy models` lists that id

A model whose id has no effort word, such as `gemini-pro-orchestrator-neon`, runs as given. Giving the effort twice, or not at all, exits with code 1 before a job exists:

- `--model model-x-high --effort high` (also with the same effort): `Antigravity model model-x-high already includes effort high. Use either --model model-x-high, or --model model-x --effort <effort>.`
- `--model model-x` with no effort from the command or a setting: `Antigravity model model-x needs an effort. Use --model model-x-<effort> or --model model-x --effort <effort>; model-x has: <list>.`
- `--effort` with no model from the command, a setting or a continued job: `Antigravity needs a model for --effort <e>. Use --model <base> --effort <e> or --model <base>-<e>.` The effort must name a concrete model id, so it cannot apply to the model saved in the Antigravity settings. A stored effort without a stored model is ignored with a warning, and a follow-up of a job that named no model drops an effort it would inherit.
- an effort the base name does not have, `--effort` with a model that has no efforts, and a model `agy models` does not list are refused with a message that names the choices.

The effort may also come from a setting: `/agent:agy-setup --model model-x --effort medium` stores the base name and the effort, and a delegation joins them. A stored full id with a stored effort, as earlier versions of setup stored it, runs the full id and prints `The stored Antigravity effort is ignored because model <id> includes one; run setup again.` A full id on the command ignores a stored effort with a note. A follow-up keeps the id of the job it continues.

If `agy models` cannot be read or lists nothing, a full id runs unchecked and a base name with `--effort` runs as `<base>-<effort>` unchecked, each with one line that says the model was not checked; a base name without an effort is refused, because the plugin cannot tell whether the model has efforts. The setup report names the efforts of the delegation model's base name (`efforts of <base>: <list>`); with no delegation model it lists agy's efforts.

## Configuration

The plugin keeps one `config.json` per repository in its state folder (under `CLAUDE_PLUGIN_DATA`). The setup commands write it; you do not need to edit it by hand.

```json
{
  "stopReviewGate": false,
  "models": {
    "codex": { "model": "<id>", "effort": "high" },
    "agy": { "model": "<id>", "effort": null }
  }
}
```

- `stopReviewGate` is the review gate of `/agent:codex-setup`.
- `models` holds the delegation setting of each agent, described under [Models and effort](#models-and-effort). A `null` value means the agent default applies.
- `writeSandbox` is the sandbox of write-capable tasks of both agents.

`setup --scope user` writes `user-config.json` to the folder `agent-plugin` of your Claude Code profile (beside its `plugins` folder), so the settings outlive an uninstall of the plugin, which deletes the plugin data folder. A `user-config.json` that an earlier version wrote into the plugin data folder is read from there and moved on the next `setup --scope user`. For a plugin data folder outside a profile the file stays in that folder, and without `CLAUDE_PLUGIN_DATA` it is in the plugin's temp state folder beside the per-repository folders. It holds the settings for every repository:

```json
{
  "version": 1,
  "models": { "agy": { "model": "<id>", "effort": null } },
  "writeSandbox": "danger-full-access"
}
```

A delegation takes each value from the first of these that has it: the command flag, the repository's `config.json`, `user-config.json`, the agent default. The model and effort of one agent come from one place together. A repository entry of `null`, written by `setup --model default`, means the agent default, not the user setting. A read-only task always runs read-only, whatever the write sandbox setting says. A follow-up keeps the model and effort of the job it continues, even after a setting changes. A `user-config.json` that cannot be read is ignored with one warning, and setup refuses to overwrite it.

The hook that starts each Claude Code session exports `AGENT_PLUGIN_SESSION_ID` and `AGENT_PLUGIN_TRANSCRIPT_PATH` for the commands of that session.

## Delegate worktrees

A job started with `--worktree`, or a fleet member with `worktree: true`, works in its own git
worktree: the folder `worktrees/<job-id>` in the plugin's state folder for the repository, on the
new branch `agent/<job-id>`, created from your last commit. A job that continues it works in the
same worktree. The plugin never merges the branch; you review and merge it.

```bash
node "<plugin root>/scripts/agent-companion.mjs" worktree list
node "<plugin root>/scripts/agent-companion.mjs" worktree remove <job-id|label> [--force]
```

`worktree list` (`--json` for a machine-readable reply) shows every worktree the plugin created in
the repository: job id, label, branch, path, whether it has uncommitted changes, how many commits it
has that your current branch does not, and its job's state. A worktree whose job the store has
since deleted shows `job pruned`.

`worktree remove` removes the worktree and deletes its branch only when all of these hold:

- The job and every job that continues it have finished (`completed`, `failed` or `cancelled`), and each has released its provider process.
- The worktree has no uncommitted changes, including untracked files.
- Your current branch contains every commit of the branch. The branch's upstream does not matter.

Otherwise it exits with code 1, says which condition failed, and names the git command that shows
the work. The branch is deleted only while it still points at the commit that was checked. The result
of a worktree job prints the exact `worktree remove` command to run.

`worktree remove --force` drops the last two conditions: it removes the worktree with
`git worktree remove --force`, deletes the branch, and discards the uncommitted changes and the
commits your current branch does not have. Its output names what was discarded and, when the branch
held such commits, the `git branch` command that restores it from its last commit. The job must still
have finished and released its provider process.

Session end and the store's cleanup never remove a worktree and print nothing about it.

While a removal runs it holds the marker file `worktrees/.removing-<job-id>` in the state folder,
and a job that would continue in that worktree does not start. A removal that was stopped, for
example by closing its terminal, can leave the marker behind; every later removal then refuses with
the marker's path. Only when no removal is running and no Claude Code session uses the repository,
delete that file and run the command again.

## Council

`/agent:council <question or brief>` asks a council to review work, weigh a decision or answer a
question. The `council` skill runs it; it is also available to Claude without the command. A council is a panel
of read-only seats from different families: by default one Claude subagent (the
`agent:council-member` agent, read-only with `Read`, `Grep` and `Glob`), one Codex job and one
Antigravity job. You, the leader, deliver the prompts, check the findings and record verdicts, but
you have no vote.

**Four modes.** The brief's `kind` (or `council start --kind`) picks one per run:

- `review`: the seats report findings about files or a document.
- `decision`: the seats vote among two or more `options` you write.
- `question`: each seat answers in its own words (`answer`, at most 500 characters), with its
  findings as supporting points. In Round 2 each seat sees every answer under a label (`A`, `B`,
  ..., its own marked), sets `sameAs` to the pairs of labels that say the same thing, and sets
  `stance` to the label it endorses. The merge joins answers that any seat linked into `options`
  and tallies the stances per option: the choice is the option with at least two thirds of the
  seats that answered Round 1, and a seat without a valid Round 2 answer casts no vote. The panel
  is `unanimous` when every seat's stance falls in one option and no seat challenged or added a
  finding.
- `open`: each seat answers in its own words (`answer`, at most 1500 characters). In Round 2 it lists the answers it agrees with in
  `agreesWith`, and validates, challenges (with a reason) or skips every other answer in
  `answerResponses`, as it does each finding. The merge holds each seat's marks under `marks`, in
  the canonical answer labels, so you can judge before the report. There is no vote. You judge how far the answers agree and record
  `council verdict <run-id> agreement agreed|partly|disagreed [--merge <sha256>] [--] <reason>`
  (`--merge` names the merge you read, as `council merge --json` reports it in `mergeSha256`; a
  different current merge is refused with `stale-merge`); the report shows
  `Agreement (leader judgement): <value>` and lists every answer with the seats that agreed with
  it and the seats that challenged it.
  An agreement verdict on any other kind of council exits 1.

Pick `question` when the question has a best answer but you cannot list the choices, and `open`
when it is a matter of judgement where a vote would mislead. The prompts call the panel a council,
whatever the mode.

**Seats and lenses.** Each seat answers through a lens. A review uses correctness, security and
maintainability; a decision uses what could fail, first principles, and the cost of carrying it out;
a question or open council uses evidence, first principles and counterexamples.
`--seat <name>:<lens>` names the seats instead: the name is `claude`, `codex`, `agy` or a registered
model such as `deepseek` or `glm` (`/agent:model list` shows them). At most five seats, at most one
Claude seat, and opposing lenses go to different families. A registered model is its own family
unless it was added with `--family`. `--model <name>=<value>` picks a seat's model. A council needs at least two seats from two families; `council start` refuses
one seat, and refuses with `No quorum possible: ...` when the seats whose CLI is ready are from one
family. A seat whose provider check fails is kept as `missing-cli`. A provider seat's job carries
the label `<run-id>-<seat>` and the council's run id, so `/agent:status` lists it.

**Two rounds.** In Round 1 each seat answers the brief (`question`, `targets`, `kind`, `options`
and `claims` marked `observed` or `assumed`) with JSON that matches the round's schema. In Round 2
(`council crossexam`) each seat sees the other seats' findings under letters (`A-f1`), with a
different letter map per seat, and validates, challenges or skips each one. Seat ids, labels, family
and provider names, model names and the run id are replaced with `[member]` in the findings a seat
sees; the report keeps the original text. The letter map is stored privately in
`private/anonymisation.json`. A provider seat's Round 2 continues its accepted Round 1 job; a seat
whose Round 1 job recorded no thread cannot continue it and ends Round 2 with `error`.

**Quorum.** A round succeeds with at least two valid seats from at least two families. A round
without a quorum ends the council: `council collect` exits 1 with `No quorum: <k> valid seats from
<f> families. A council needs two valid seats from two families.`, and the report is titled
`# Failed council` and holds every stored answer. `council merge` on a failed council writes
`merge.json` as the failed inventory (every accepted answer, stand-ins included, and the valid
original families of the failed round) and exits 1 with the same count message; `council export
<run-id> merge` rebuilds it.

**One repair and one retry per seat.** In each round a seat whose answer is invalid gets one repair
prompt: the full round prompt, the validation errors and the schema. A seat that fails for a
passing reason, answers late, stays silent (the Claude seat) or is stopped by the council's own stop
request gets one retry prompt. Exhausted quota and permanent failures get no retry. The repair and
the retry are separate, and a seat can use both in either order; after that its next failure is
final. A provider seat's replacement continues its ended job when that job recorded a thread, and
otherwise starts a fresh job whose prompt holds the whole round context. The Claude seat's
replacement is a new prompt among the deliveries. When the Claude seat's agent stops, a
`SubagentStop` hook saves its reply, exactly as the agent wrote it, to
`<run folder>/replies/<prompt digest>.json` and submits it for the delivery that prompt belongs to;
`replies/hook.log` says what it did. The leader submits that file itself only when the delivery is
still open. A cancellation that the council did not request
ends the seat as `error` with no retry. Each seat ends a round as `valid`, `invalid`, `timed-out`,
`error`, `missing-cli` or `quota-exhausted`; a failed provider turn is checked against the
provider's usage to tell exhausted quota from other failures. The member-turn cap counts ordinary
turns and Claude stand-in turns; `repairs` and `retries` count the replacements issued, are not
part of the cap, and appear in `collect`, `status` and the report. The time limit (`--timeout-ms`, 15 minutes by default) applies to each attempt
three ways: to start it, to wait in the queue, and to run it, counted from the moment a worker
claims the job (`claimed_at`). A seat past its limit gets one exact stop request for its job.

**Five minutes after quorum.** As soon as two seats from two families have valid answers, the
round is sealed: `quorumAt` is that moment and `cutoffAt` is five minutes later, and neither moves
afterwards. Each seat still working is told once that the other seats have answered and that it has
five minutes to give its answer in the required JSON form. The leader passes this notice to the
Claude seat's agent, and to the agent of a carried Claude stand-in (the notice then names its
`actor`); a Codex seat with a running turn gets it as a message in that turn. A seat whose
job has not started, and an Antigravity seat (which takes a message only by starting a new job), get
no notice. The notice is not a prompt and needs no reply of its own, and a notice that cannot be
sent is reported as a diagnostic. An answer that arrives before the cutoff counts as usual. At the
cutoff, a seat with no answer ends `timed-out` with the reason `quorum cutoff`, its running job gets
an exact stop request, no further repair or retry is issued, and the round closes with its quorum.
Without a quorum there is no cutoff, and each seat keeps its own time limit.

**Claude stand-ins.** When a seat ends a round without a valid answer (after its repair and retry,
or at the cutoff), a fresh read-only Claude `council-member` agent answers in that seat's place,
through that seat's lens. This is the default: `council collect <run-id> --round N` gives consent,
and the round stays open until the stand-ins have answered or run out of time (each gets the full
time limit, also when it is asked after the cutoff). `council collect ... --disallow-substitute`
declines, and the round closes without stand-ins; whichever decision comes first is final for that
round, and `start` refuses the flag. The leader delivers a stand-in prompt like any Claude prompt:
it is a delivery with `round` and `actor` (`s2~r1` is the stand-in for s2 asked in Round 1). A
stand-in that answered Round 1 is carried into Round 2 for that seat, with its own Round 1
findings. A seat that fails only in Round 2 gets a fresh stand-in that answers a separately
shuffled bundle without that seat's own Round 1 findings. A stand-in adds an answer and a member
turn, never a family: quorum still needs two valid seats whose original families differ, so a
stand-in cannot rescue a round in which only one family answered, though its answer is kept in the
failed report. A stand-in's findings, validations and challenges count as Claude's. An invalid or
silent stand-in is not replaced again. `collect` and `status` show `validSeats` (stand-ins
included), `families` (original families only), `substitutions`, `substitutionDecision` and
`substitutionOptIn`; the merge lists the stand-ins under `substitutions`, and the report marks each
as `substitute (same family as leader)`. The member-turn cap stays two turns per seat plus six.

**The status loop.** The skill repeats `council status <run-id>`, which names one next action:
`collect`, `crossexam`, `merge`, `verify`, `agree` (an open council waiting for your agreement
verdict), `report`, `report-failure`, `damaged` or `done`, with
the prompts to deliver (`deliveries`, each with its prompt file and intent id) and any cutoff notice
for the Claude seat (a delivery with `kind` `notice`, the seat and the text), which is handed once.
Claude's replies go back with `council submit <run-id> <seat> --intent <intent-id> [--round N]
--file <reply.json>`; with `--round`, an intent of another round is refused, and a reply that arrives after its deadline or after the cutoff is refused. `council
collect <run-id> --round N` runs in the background and returns when the round closes, a new prompt
or a cutoff notice is ready, or its 9-minute budget ends. A closed round returns its stored result
at once (`Round N closed with quorum.`, or the no-quorum text), after a short separate cleanup of
pending stop requests; `cleanupPending` says whether some are still outstanding.

**Merge, verdicts and report.** `council merge` groups the findings into clusters labelled
`consensus`, `cross-validated`, `disputed` or `solo` by explicit links only. `council verdict
<run-id> <cluster-id|claim-id> verified|rejected|not-checked [--strongest <n>] [--] [reason]`
records your check; the report needs a verdict on every P1, consensus and cross-validated cluster,
and on an open council the agreement verdict at the current merge. On a question or open council the
merge also lists every answer under `answers` (`{ label, seat, text }`, labelled in seat order), and
a question council lists its `options` (`{ id, labels, text }`) and the vote in `decision`; the
report adds `## Answers` and, for a question, `## Options`. `council report` writes `report.md`. At most three councils run in a row on one subject.

**Follow-up questions.** After Round 2 closed with a quorum and the merge is current, `council
followup <run-id> <seat> --finding <cluster-id|stance> [--] <question>` asks one seat one question
about one merged finding, or about its stance on a decision. A Codex or Antigravity seat answers by
continuing the job that gave its accepted Round 2 answer, and `council collect <run-id> --round 2`
collects the answer; a failed or cancelled job is not continued, so that seat takes no further
follow-up. The Claude seat, or a Claude stand-in, gets a prompt among the deliveries (`kind`
`followup`, with its `actor`), and its reply goes back with `council submit`. The answer is JSON
`{ "answer": "...", "stance": null }`; on a decision a valid `stance` replaces that seat's vote in
the next merge, and a `stance` on a review is invalid. Each seat answers at most two follow-ups and
the run at most six, within the member-turn cap; a follow-up that fails or runs out of time still
counts. A follow-up gets the run's time limit, and a job past it gets one exact stop request. A
finished follow-up changes the council's inputs: run `council merge` again, record the verdicts
again, and run `council report` again. While a follow-up is open, `council report` refuses with
`A council follow-up is open. Wait for it to finish.` The merge lists the follow-ups under
`followups`, the report lists each question and answer under `## Follow-ups`, and `merge` and
`council export <run-id> followups` write `followups.json` with the valid answers.

**Counterargument.** `council status` and `council merge` show `unanimous: true` when every seat
agreed: every seat validated every other seat's findings, no seat challenged, skipped or added a
finding, and on a decision every seat chose the same option (on a question council: every seat's
vote falls in one option and no seat challenged or added a finding; an open council is never
unanimous). The skill then writes the strongest
counterargument itself, checks it against the code, and states it with its assessment under
`Counterargument (leader)` when it presents the report; the report says `Unanimous panel: the
leader adds a counterargument.` The counterargument is not a finding and is not merged.

**State.** A council's coordination state is in the job store's council tables; its brief,
prompts, answers, map, merge and report are files named by their SHA-256 digest under
`council/<run-id>/objects/` in the state folder, beside the exports `brief.md`, `merge.json`,
`report.md`, `followups.json` and `private/anonymisation.json`. `council export <run-id>
brief|map|merge|report|followups` rebuilds an export from its stored object (`followups.json` from
the current answers). `store recover` archives the council rows with the
rest of the store; the files stay readable, but that council cannot be continued. A council works
in any folder, git repository or not.

## Job store

The plugin keeps every job of a repository in one SQLite database, `store/state.db`, in its
state folder for that repository. Each job runs in its own worker process. The store holds each
job's prompt, settings, state, label, chain, messages, events, and final output; each job's log
is a file in `store/artifacts/`. Every job command reads the store, so a job ID or label works
from any Claude Code session in the repository. Before `/agent:status` or `/agent:result`
answers, it finishes work the store has already decided, such as recording a worker that died.

**Cleanup.** Once an hour at most, the store deletes chains that are finished and idle. A chain
is kept while any of its jobs is unfinished, a message to it is pending, it was active in the
last 14 days, or it is among the 50 most recently active chains.

**Session end.** When a Claude Code session ends, except through `/clear`, the plugin stops that
session's running jobs within about 8 seconds. Their records, prompts, results, messages, and
logs are kept, and a stopped job reads `interrupted`, so `/agent:resume` can continue it later.
Jobs whose agent process could not be confirmed stopped read `stopping` and are listed on
standard error. A worker whose Claude Code process is gone, for example after a crash, also
notices that and stops.

**Session start.** A new session is told once about up to ten jobs from an earlier session
whose Claude Code process is gone and that are interrupted, stopping, or waiting for an answer.
The note lists each job with its agent, state, age, and the start of its prompt, and suggests
`/agent:resume <id>` or `/agent:cancel <id>`.

**`stopping`.** A job reads `stopping` when the plugin asked it to stop and has not yet
confirmed that the agent's processes are gone. The monitor and the job commands keep checking
it. When the processes are confirmed gone, the job is released. When a grace window passes
without that proof, the job is released as "provider exit not observed". Wait, then check the
job with `/agent:status`.

**Provider exit not observed.** This note means the plugin could not prove that the agent's
processes ended, so the agent may still run. The thread that job used stays blocked:
`/agent:send` and `/agent:resume` on it refuse, so that two runs do not overlap on one
conversation. If you know the process is gone, or you accept the overlap, pass `--force`.

**Recovery.** If the store is damaged, commands stop with an error that names the recovery
command. Run it with Node from the plugin's `scripts` folder:

```bash
node <plugin root>/scripts/agent-companion.mjs store recover
```

It checks the store and, only when the check fails, moves the whole `store` folder aside to a
`store.corrupt-<time>-<id>` folder next to it, which the plugin never deletes. The next command
creates an empty store. A healthy store is left alone, and the command says so. `--force` moves
the store aside even when it is healthy. If another process holds the store, for example on
Windows, nothing is moved: close every Claude Code session and command that uses the
repository, then run it again. The output then lists the identity files in `store/live/`, which
name the processes that may hold the store.

**Stopping processes.** A background worker stops its own agent process through the process handle it opened when it
started that process. While the worker holds the handle and has not seen the process exit, Windows
cannot give the process id to another process, so `taskkill /T /F` reaches the agent's own tree. The
stop counts as a tree stop only when `taskkill` succeeds on a process that was still running. On
Linux the agent process leads its own process group. The plugin signals that group, and it treats
the agent's processes as gone only when the kernel reports the group empty.

Residual risk of stopping a process on Windows without the worker's handle: when a worker has died
and a later check or hook stops a worker or an agent process, it first reads that process's id and
start time, and stops nothing when they differ from the recorded ones. `taskkill` then receives only
the process id. If the process exits and Windows gives its id to a new process in the short time
between that check and `taskkill` opening the process, the new process and its children are stopped
instead, and the stop counts as a verified tree stop of the old process. Windows reuses process ids,
but rarely this quickly.

## Antigravity

The plugin also drives the Antigravity CLI (`agy`). Its jobs appear in `/agent:status`, and
`/agent:result`, `/agent:send`, `/agent:resume`, and `/agent:cancel` work on them as on Codex
jobs. The commands are [`/agent:agy-setup`](#agentagy-setup),
[`/agent:agy-usage`](#agentagy-usage), [`/agent:agy-delegate`](#agentagy-delegate),
[`/agent:agy-review`](#agentagy-review), and [`/agent:agy-transfer`](#agentagy-transfer).

Each turn runs its own `agy` process in print mode. In print mode agy cannot ask for a
permission, so it refuses every tool call that needs one; the plugin therefore passes
session-only settings (`--settings`) that say what a turn may do, and never changes agy's own
settings files. A write-capable run may use every tool: it can edit files, run commands, read
URLs and call MCP tools. Under `workspace-write` it also runs with agy's `--sandbox`, and
`--write-sandbox danger-full-access` (for both agents) drops that flag; on a host where agy has
no terminal sandbox, such as Windows, `--sandbox` restricts nothing. A read-only run gets
`--sandbox` and settings that deny agy's file-writing and command tools and allow reading files
and URLs. A read-only run that was refused a command and still answers counts as completed,
because agy lists and searches files through commands; a write-capable run that was refused
fails. Paths outside the working folder that a turn must read are passed with `--add-dir`. An agy process
is stopped after 30 minutes; set `AGY_COMPANION_TURN_TIMEOUT_MS` to change the limit.

Every agy process the plugin starts runs with `AGY_CLI_DISABLE_AUTO_UPDATE=1`, because agy's
background updater opens a visible console window on Windows. agy therefore updates only when you
run it directly, for example with `agy update`. If you set `AGY_CLI_DISABLE_AUTO_UPDATE` yourself,
the plugin keeps your value.

The plugin's `agy-companion.mjs task` command, which the delegate subagent runs, also accepts
`--output-schema <file>`, which asks for structured output and fails a turn that returns none,
and `--prompt-file <file>`, which reads the prompt from a file.

Limits:

- **No messages during a turn.** agy cannot take a message while a turn runs. A message sent
  with `/agent:send` waits for the turn to end, and the next turn takes it as its prompt, one
  message per turn.
- **Cancel is a process stop.** agy has no turn interrupt, so `/agent:cancel` stops the job's
  processes by process ID, and the output says so.
- **Read-only is enforced by a guard.** agy's deny settings do not cover every tool, so for a
  task without `--write`, the plugin compares the git working tree before and after the turn
  and watches agy's output for file-writing and command tools. If the turn changed files or
  used one of those tools, the job fails with "Antigravity edited files during a read-only
  task:" and the paths. The guard
  does not undo the changes. Outside a git repository, and for files git ignores, only the
  watched output counts, so a write it does not show goes unnoticed. Reviews are not guarded.
  `AGY_COMPANION_READONLY_GUARD=off` turns the guard off.
- **Instructions, not limits.** Every prompt ends with lines that ask agy to do the work itself,
  without subagents or scheduled tasks, and, for a read-only task, to change no file and run no
  command. agy reads these as instructions; nothing enforces them apart from the guard.
- **No MCP servers assumed.** The plugin confirms that a job's agy processes are gone from
  behaviour it observed on agy 1.5.10 on Windows: agy's own exit, the death of the process that
  started it, and a forced tree stop. These observations assume that no MCP server is
  configured for agy, because an MCP server process may outlive agy. On other platforms, or
  when the processes cannot be confirmed gone, the plugin waits a 60-second grace window, and
  a job released after it reads "provider exit not observed"; see [Job store](#job-store).

How the two agents compare:

| Feature | Codex | Antigravity |
|---|---|---|
| Setup report | yes | yes |
| Usage report | yes | yes |
| Delegated task | yes | yes |
| `/agent:resume` | yes | yes |
| `/agent:send` to a running job | joins the running turn | waits for the next turn |
| `/agent:send` to a finished job | yes | yes |
| `/agent:cancel` | interrupts the turn, then stops the processes | stops the processes |
| `/agent:status`, `/agent:result` | yes | yes |
| Review, critical review | yes | yes |
| Fleet (`/agent:fleet`) | yes | yes |
| `--worktree` | yes | yes |
| Write sandbox | yes | yes (shared setting) |
| Structured output (`--output-schema`) | yes | yes |
| Stop-time review gate | yes | no (the gate runs Codex) |
| Session transfer | yes | yes (a new conversation seeded with the handoff) |
| `--from-last-review` | yes | yes |
| Finished-job notices | yes | yes |

## Messaging compared with native subagents

Claude Code's own subagents run inside the session. The plugin's delegates run as separate
agent processes, so some patterns work the way they do with a native subagent, some are
approximated, and some are not available.

| Pattern | Codex | Antigravity |
|---|---|---|
| Follow-up to a running delegate | Native-like: `/agent:send` joins the running turn and reports that Codex received the message once Codex shows it. | Approximated: the message waits for the turn's end; a new job on the same conversation takes it as its prompt, and `/agent:send` reports `continued` with that job's ID. |
| Follow-up to a finished delegate | Approximated: `/agent:send` or `/agent:resume` starts a new job on the same thread. | Approximated: `/agent:send` or `/agent:resume` starts a new job on the same conversation. |
| Mid-turn interrupt | Native-like: `/agent:cancel` interrupts the turn, then stops the processes if the turn does not end. | Approximated: agy cannot be interrupted; `/agent:cancel` stops the processes by process ID. |
| Question from the delegate | Approximated: with `--allow-questions` the delegate ends its turn with an `AGENT-QUESTION:` line, the job reads `waiting`, and the answer goes through `/agent:send`. | Approximated: the same. |
| Mid-turn approval | Not available: the plugin forwards no approval request from a running turn to Claude. | Not available: the same. |
| Progress | Approximated: `/agent:status <id>` shows the last lines of the job's log; `/agent:result --wait` shows nothing until the end, and the monitor prints no progress. | Approximated: the same. |
| Result delivery | Approximated: the monitor prints one `[event <n>]` line per outcome, at least once; `/agent:result` reads the stored output. | Approximated: the same. |
| Survival of a closed session | Approximated: session end stops the delegates and keeps their work; `/agent:resume` continues them on the same thread. | Approximated: the same. |
| Survival of a crashed session | Approximated: workers notice that the Claude Code process is gone and stop; the next command updates the store, and the job can be resumed. | Approximated: the same. |
| Survival of a crashed worker | Approximated: the plugin stops the agent's processes, records `interrupted`, and the job can be resumed; an agent exit that was not observed blocks the thread until `--force`. | Approximated: the same; outside the confirmed cleanup cases, the exit is not observed and the thread needs `--force`. |

## Typical Flows

### Review Before Shipping

```bash
/agent:codex-review
```

### Hand A Problem To Codex Or Antigravity

```bash
/agent:codex-delegate investigate why the build is failing in CI
/agent:agy-delegate investigate why the build is failing in CI
```

### Get A Second Opinion

```bash
/agent:codex-review
/agent:agy-review
```

### Challenge A Design

```bash
/agent:codex-review --stance critical --base main
```

### Start Something Long-Running

```bash
/agent:codex-review --background --stance critical
/agent:codex-delegate --background investigate the flaky test
```

Then check in with:

```bash
/agent:status
/agent:result
```

## Codex Integration

The Codex plugin wraps the [Codex app server](https://developers.openai.com/codex/app-server). It uses the global `codex` binary installed in your environment and [applies the same configuration](https://developers.openai.com/codex/config-basic).

### Common Configurations

The plugin picks the model and effort of a job as described under [Models and effort](#models-and-effort). Your Codex `config.toml` model applies when you pass `--model configured`, and when the plugin finds no default model (rule 4 under [Models and effort](#models-and-effort)). Its reasoning effort applies only when the plugin sends no effort: an `--effort` on the command or an effort in the delegation setting replaces it. To make the `config.toml` model the default for a repository, run `/agent:codex-setup --model configured`.

For example, to use a model and effort for every `--model configured` job of a project that names no effort, add the following to a `.codex/config.toml` file at the root of the directory you started Claude in:

```toml
model = "<model id>"
model_reasoning_effort = "high"
```

Your configuration will be picked up based on:

- user-level config in `~/.codex/config.toml`
- project-level overrides in `.codex/config.toml`
- project-level overrides only load when the [project is trusted](https://developers.openai.com/codex/config-advanced#project-config-files-codexconfigtoml)

Check out the Codex docs for more [configuration options](https://developers.openai.com/codex/config-reference).

### Moving The Work Over To Codex

Delegated tasks and any [stop gate](#enabling-review-gate) run can also be directly resumed inside Codex by running `codex resume` either with the specific session ID you received from running `/agent:result` or `/agent:status` or by selecting it from the list.

This way you can review the Codex work or continue the work there.

## FAQ

### Does Antigravity need its own sign-in?

Yes. The plugin uses your local `agy` CLI and its sign-in. Run `!agy` once to sign in, then
`/agent:agy-setup` to check it.

### Do I need a separate Codex account for this plugin?

If you are already signed into Codex on this machine, that account should work immediately here too. This plugin uses your local Codex CLI authentication.

If you only use Claude Code today and have not used Codex yet, you will also need to sign in to Codex with either a ChatGPT account or an API key. [Codex is available with your ChatGPT subscription](https://developers.openai.com/codex/pricing/), and [`codex login`](https://developers.openai.com/codex/cli/reference/#codex-login) supports both ChatGPT and API key sign-in. Run `/agent:codex-setup` to check whether Codex is ready, and use `!codex login` if it is not.

### Does the plugin use a separate Codex runtime?

No. This plugin delegates through your local [Codex CLI](https://developers.openai.com/codex/cli/) and [Codex app server](https://developers.openai.com/codex/app-server/) on the same machine.

That means:

- it uses the same Codex install you would use directly
- it uses the same local authentication state
- it uses the same repository checkout and machine-local environment

### Will it use the same Codex config I already have?

Partly. The plugin starts the same Codex install with the same [configuration](#common-configurations), so your sign-in, sandbox and provider settings apply. The model and effort of a job come from the [model policy](#models-and-effort), and your `config.toml` model applies when you pass `--model configured`.

### Can I keep using my current API key or base URL setup?

Yes. Because the plugin uses your local Codex CLI, your existing sign-in method and config still apply.

If you need to point the built-in OpenAI provider at a different endpoint, set `openai_base_url` in your [Codex config](https://developers.openai.com/codex/config-advanced/#config-and-state-locations).

## Security notes

### Output from another agent

What Codex or Antigravity writes is shown to Claude as data, not as instructions:

- **Sanitised.** Terminal escape sequences, control characters, invisible characters (zero-width space, tag characters) and the characters that change the direction of text are removed, and a complete private key block is replaced by a note. Tabs, line ends, accents, other scripts and the joiners that Persian spelling and joined emoji need are unchanged.
- **Fenced.** The prose of a result is printed between `<untrusted-codex-output id="...">` (or `untrusted-antigravity-output`) and a closing tag with the same id, followed by one line that says the block is data. The id is made from the text, so the same result always prints the same block, and text that tries to close its own block is stripped of the tag.
- **Where.** `/agent:result`, a foreground task, `fleet results` and a native review are fenced. Structured output, review findings, questions, errors, progress lines, the log a foreground job prints and every `--json` result are sanitised and not fenced, because programs and the plugin's own layout read them. The reason of a stop review gate block, and Antigravity's reading of a handoff that `/agent:agy-transfer` prints, are sanitised too.
- **Council.** A seat's reply and a follow-up answer are stored sanitised, and the round 2 prompt tells each seat that the other members' findings and answers are data to judge.
- **Stored text.** The job store keeps a result as the agent sent it; the job log (`/agent:result` names it for a truncated result) holds the raw lines.

An Antigravity job is told to do the work itself: it may not start subagents, swarms, workflows or scheduled tasks, and may not call another AI agent or its tools. Codex requests carry no such line; a Codex job is bounded by its sandbox.

When Codex runs a delegated task and an MCP server asks for consent through an elicitation, the runner answers on your behalf, because a delegated run has no operator to ask. It declines requests in `form`, `openai/form`, `openaiForm` or `url` mode, because it cannot fill in a form or open a URL. It accepts a request with no `mode` or an unknown `mode` with empty content, because declining blocks the MCP tool call that raised it.

## Development

Run `npm ci` and then `npm run build`. If npm is configured with `omit=dev`, run `npm ci --include=dev` before `npm run build`. A plain `npm ci` skips the build tools and the build fails.
