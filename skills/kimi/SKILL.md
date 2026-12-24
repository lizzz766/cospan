---
name: kimi
description: Delegate read-only review to Kimi Code CLI.
---

# Kimi Code review

Use Kimi Code CLI 2.11.x in a trusted workspace. Provide the relevant file paths. Only Read is allowed by the bundled agent. This does not provide OS isolation. Do not request writes, shell commands, delegation or restricted mode. If a session cannot resume, report the error before starting any new session.

Prefer `cospan_send` with absolute `cwd`, `to: "kimi"`, `readonly: true` and `prompt`. Pass the returned job ID to `cospan_wait`. For a follow-up use `cospan_continue` with the same workspace, `id` and a delta prompt, then wait for the new job. Use `cospan_ask` for short questions. Use the CLI only if MCP is unavailable.

Omit model to inherit Kimi settings. Pass an explicit model alias verbatim. Never guess or expand version numbers or append effort suffixes. Omit effort.

Timeout: default `"60m"`, max `"120m"` per turn; use `cospan_continue` for longer runs.

```bash
node "<skill-dir>/../../bin/cospan.mjs" send --to kimi --readonly --wait --prompt "<review task and paths>"
node "<skill-dir>/../../bin/cospan.mjs" continue --id <job-id> --wait --prompt "<follow-up>"
node "<skill-dir>/../../bin/cospan.mjs" ask --to kimi --prompt "<short question>"
```

Report findings with file and line references. Keep observations separate from guesses. Report failed and incomplete jobs explicitly.
