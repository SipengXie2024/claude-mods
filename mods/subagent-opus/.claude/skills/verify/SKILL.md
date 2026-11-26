---
name: verify
description: Verify changes to mods/subagent-opus — manifest validation, unit tests, and the live claude-magpie Fable check showing that an Agent subagent with no model inherits the session model there (the rewrite is off under claude-magpie).
---

# Verify `mods/subagent-opus`

1. Manifest and unit tests (the direct binary, because `claude` may be aliased with flags):
```bash
/home/ubuntu/.local/bin/claude plugin validate /home/ubuntu/sipeng/claude-mods/mods/subagent-opus
/home/ubuntu/.local/bin/claude plugin test /home/ubuntu/sipeng/claude-mods/mods/subagent-opus
```

2. Live claude-magpie check: run step 2 of `mods/workflow-opus-guard/.claude/skills/verify/SKILL.md`, which also starts one Agent subagent with no model. Its routing row must show `claude/claude-fable-5-2`. A row on `hakimi/gemini-4-neon` (what `opus` resolves to in claude-magpie) means the rewrite to `opus` is still active.

The rewrite outside claude-magpie (a plain `claude` session on a Fable or Mythos main model, where the subagent must start on Opus) is covered by the unit tests; a live run of that path needs a premium main turn on the Claude subscription.
