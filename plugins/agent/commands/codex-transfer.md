---
description: Transfer the current Claude Code session into a resumable Codex thread
argument-hint: '[--source <claude-jsonl>] [--json] [--no-map]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" transfer "$ARGUMENTS"`

Present the command output to the user exactly as returned. Preserve the Codex thread ID, the `Codex home` path, the `Codex session file` path, the session map path and the `codex resume <session-id>` command exactly, each in full. Always tell the user which Codex home the thread was created in: the thread can be resumed only where Codex uses that home.
