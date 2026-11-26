---
name: verify
description: Verify changes to mods/workflow-opus-guard — manifest validation, unit tests, and a live claude-magpie Fable session showing that an agent() without model 'opus' runs there (the guard is off under claude-magpie).
---

# Verify `mods/workflow-opus-guard`

1. Manifest and unit tests (the direct binary, because `claude` may be aliased with flags):
```bash
/home/ubuntu/.local/bin/claude plugin validate /home/ubuntu/sipeng/claude-mods/mods/workflow-opus-guard
/home/ubuntu/.local/bin/claude plugin test /home/ubuntu/sipeng/claude-mods/mods/workflow-opus-guard
```

2. Live claude-magpie check, shared with `subagent-opus` (one Fable main turn; the workflow agent runs on Haiku):
```bash
mkdir -p /tmp/msm-e2e && cat > /tmp/msm-e2e/unpinned.js <<'JS'
export const meta = {
  name: 'magpie-unpinned-check',
  description: 'Check that a Fable claude-magpie session runs an unpinned agent()',
  phases: [{ title: 'Check' }],
}
const r = await agent('[model claude/claude-haiku-5-5]\nReply with exactly WF_OK and nothing else. Use no tools.', { label: 'unpinned', phase: 'Check' })
return { r }
JS
LOG="/home/ubuntu/.config/magpie/routing/$(date -u +%Y-%m-%d).jsonl"
BEFORE=$(wc -l < "$LOG")
cd /tmp/msm-e2e && claude-magpie -p --model 'claude/claude-fable-5-2[1m]' --permission-mode bypassPermissions --output-format json \
  "Do exactly two things, in order. 1) Run a workflow now: call the Workflow tool once with scriptPath \"/tmp/msm-e2e/unpinned.js\" (do not edit or inline the script). 2) Call the Agent tool once with subagent_type general-purpose, no model parameter, and the prompt 'Reply with exactly AGENT_OK and nothing else. Use no tools.' Then reply with: the workflow result or the exact error text it returned, and the subagent's reply." \
  < /dev/null > run.json
python3 -c "import json; print(json.load(open('run.json'))['result'])"
SID=$(python3 -c "import json; print(json.load(open('run.json'))['session_id'])")
tail -n +"$((BEFORE + 1))" "$LOG" | python3 -c "import sys,json; [print(r.get('model'), r.get('effort'), r.get('sub'), r.get('status')) for r in (json.loads(l) for l in sys.stdin) if r.get('session')=='$SID' and r.get('sub')]"
```
Confirm the result shows `{"r":"WF_OK"}` and `AGENT_OK` (a denial would quote "Workflow subagents inherit the session model"), and the subagent rows show `claude/claude-haiku-5-5 … 200` for the workflow agent and `claude/claude-fable-5-2 … 200` for the Agent subagent.

The guard outside claude-magpie (a plain `claude` session on a Fable or Mythos main model, where an unpinned script must be denied) is covered by the unit tests; a live run of that path needs a premium main turn on the Claude subscription.
