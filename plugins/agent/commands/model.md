---
description: List the registered models, or add or remove a model that runs through Pi, for /agent:delegate --to, /agent:review --to and council seats
argument-hint: 'list [--json] | add <id> --harness pi --model <provider/model> [--label <text>] [--family <id>] [--key-variable <NAME>] [--json] | remove <id> [--json]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/agent-companion.mjs" model "$ARGUMENTS"`

Present the command output to the user exactly as returned.

The subcommands are `list`, `add <id> --harness pi --model <provider/model> [--label <text>] [--family <id>] [--key-variable <NAME>]` and `remove <id>`. A model added here is used by name with `/agent:delegate --to <id>`, `/agent:review --to <id>` and as a council seat. It runs through the Pi coding agent, which keeps the key: the plugin stores none. `--key-variable` names the environment variable that holds the key, and is used only in messages. The built-in models cannot be removed.
