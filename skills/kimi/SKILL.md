---
name: kimi
description: Kimi Code review, edits and shell commands.
---

# Kimi Code tasks

Use Kimi Code CLI 2.11.x only in a trusted workspace. Specify files and scope. Use `ask` or `--readonly` for review (Read only). Use `send --write` only if authorized to edit files or run commands. Read, Write, Edit and Bash run without interactive approval or OS isolation. Subagents are disabled. Do not pass `--restricted`, `--auto` or `--yolo`. Follow-ups keep the original tools. To change access, start a new job. If a session cannot resume, report the error before starting any new session.

Prefer `cospan_send` with absolute `cwd`, `to: "kimi"` and `prompt`. Use `readonly: true` for review. Set `readonly: false` only for authorized changes. Pass the returned job ID to `cospan_wait`. For a follow-up use `cospan_continue` with the same workspace, `id` and a delta prompt, then wait for the new job. Use `cospan_ask` for short questions. Use the CLI only if MCP is unavailable.

Omit model to inherit Kimi settings. Pass an explicit model alias verbatim. Never guess or expand version numbers or append effort suffixes. Omit effort.

Timeout: default `"60m"`, max `"120m"` per turn; use `cospan_continue` for longer runs.

```bash
node "<skill-dir>/../../bin/cospan.mjs" send --to kimi --readonly --wait --prompt "<review task and paths>"
node "<skill-dir>/../../bin/cospan.mjs" send --to kimi --write --wait --prompt "<authorized changes and tests>"
node "<skill-dir>/../../bin/cospan.mjs" continue --id <job-id> --wait --prompt "<follow-up>"
node "<skill-dir>/../../bin/cospan.mjs" ask --to kimi --prompt "<short question>"
```

Report findings with file and line references. Keep observations separate from guesses. Report failed and incomplete jobs explicitly.
