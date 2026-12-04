---
description: Transfer the current Claude Code session into a resumable Antigravity conversation
argument-hint: '[--source <claude-jsonl>] [--model <id>] [--effort <level>] [--json]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-companion.mjs" transfer "$ARGUMENTS"`

Present the command output to the user exactly as returned. Preserve the Antigravity conversation ID, the `Antigravity folder` path, the `Conversation file` path, the plugin job ID, the handoff path and the `agy --conversation <id> --add-dir "<folder>" --add-dir "<folder>"` command exactly, each in full. Always tell the user that the conversation exists only in that Antigravity folder, so it can be resumed only from the same account.
