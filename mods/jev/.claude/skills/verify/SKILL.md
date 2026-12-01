---
name: verify
description: Verify changes to mods/jev — manifest validation, unit tests, and a live claude-magpie run that shows which loops Jev routes (its journal) and that a GPT subagent's steps and Claude Code's progress-summary forks share one effort and read from the prompt cache (Magpie's usage log).
---

# Verify `mods/jev`

1. Manifest and hooks validation (the direct binary, since `claude` may be aliased with flags):
```bash
/home/ubuntu/.local/bin/claude plugin validate /home/ubuntu/sipeng/claude-mods/mods/jev
```

2. Unit tests:
```bash
/home/ubuntu/.local/bin/claude plugin test /home/ubuntu/sipeng/claude-mods/mods/jev
```

3. Live run under `claude-magpie` with a GPT main loop and a GPT subagent that runs long enough for Claude Code's progress summary (every 30 s; `CLAUDE_CODE_AGENT_PROGRESS_SUMMARIES=1` turns it on in `-p` mode):
```bash
SID=$(python3 -c 'import uuid; print(uuid.uuid4())')
mkdir -p /tmp/jev-e2e && cd /tmp/jev-e2e
CLAUDE_CODE_AGENT_PROGRESS_SUMMARIES=1 timeout 600 claude-magpie -p --session-id "$SID" --model codex/gpt-6.2-astra \
  "Use the Agent tool exactly once (subagent_type general-purpose) with this task: 'Run these Bash commands one at a time, each as its own tool call, and report their outputs: sleep 15; echo one, then sleep 15; echo two, then sleep 15; echo three, then sleep 15; echo four, then sleep 15; echo five, then sleep 15; echo six.' Then reply with the subagent's report." \
  < /dev/null > run.out 2>&1
grep -c "$SID" ~/.config/jev-opus/mod-journal-$(date -u +%F).jsonl
grep "$SID" ~/.config/magpie/usage.jsonl | python3 -c "
import json, sys
for l in sys.stdin:
    d = json.loads(l); tot = d['in'] + d['cache_read'] + d['cache_write']
    print(d['t'][11:19], (d.get('subagent') or 'main')[:8], d.get('served'), d.get('effort'), 'out', d['out'], 'read', d['cache_read'], '/', tot)"
```
Expect journal count `0` (Jev leaves GPT loops alone), every row at the same effort, and the subagent's short summary rows (`out` around 10–20) reading nearly their whole prompt from the cache. Measured 2026-12-01: all rows `high`, summary rows 91–99% read; before the change Jev set the subagent to `low` while the summaries went at the session's `xhigh`, and each summary read 0.
