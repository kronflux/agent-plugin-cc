---
description: Check whether Pi is installed and can run {{LABEL}}, and set the {{LABEL}} model, effort, Pi path and Pi agent folder
argument-hint: '[--scope project|user] [--model <provider/model|default>] [--effort <off|minimal|low|medium|high|xhigh|max>] [--pi-path <path|default>] [--agent-dir <path|default>] [--json]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/scripts/model-companion.mjs" --as {{ID}} setup "$ARGUMENTS"`

Present the command output to the user exactly as returned. {{LABEL}} runs through the Pi coding agent, and the plugin stores no key. If the output says Pi is not installed, tell the user to install it with `npm install -g @earendil-works/pi-coding-agent`. If it says {{LABEL}} has no key, tell the user to run `!pi auth` once and sign in, or to set the environment variable `{{KEY_VARIABLE}}` before starting Claude Code. `--write` on this model means full access, because Pi has no sandbox.
