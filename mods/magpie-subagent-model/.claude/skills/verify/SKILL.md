---
name: verify
description: Verify changes to mods/magpie-subagent-model — manifest validation, unit tests, and live claude-magpie checks that an Agent subagent and Workflow agent() calls follow their [model]/[effort] lines in Magpie's routing log.
---

# Verify `mods/magpie-subagent-model`

1. Manifest and hooks validation (use the direct binary because `claude` may be aliased with flags):
```bash
/home/ubuntu/.local/bin/claude plugin validate /home/ubuntu/sipeng/claude-mods/mods/magpie-subagent-model
```

2. Unit tests:
```bash
/home/ubuntu/.local/bin/claude plugin test /home/ubuntu/sipeng/claude-mods/mods/magpie-subagent-model
```

3. Live end-to-end check under `claude-magpie` (verify routing table visibility and real `[model]` + `[effort]` routing in Magpie's routing log):
```bash
LOG="/home/ubuntu/.config/magpie/routing/$(date -u +%Y-%m-%d).jsonl"
BEFORE=$(wc -l < "$LOG")
claude-magpie -p --model hakimi/gemini-4-neon \
  "1) From your Task routing table, name the model and effort for machine-ops and gpu-kernel. 2) Spawn one Agent subagent with [model claude/claude-sonnet-5-5] and [effort max] that replies with exactly SONNET_OK (no tools)." \
  < /dev/null
tail -n +"$((BEFORE + 1))" "$LOG" | python3 -c "import sys,json; [print(r.get('model'), r.get('effort'), r.get('sub'), r.get('status')) for r in (json.loads(l) for l in sys.stdin)]"
```
Confirm a subagent row shows `claude/claude-sonnet-5-5 max <sub-id> 200`.

4. Live Workflow check: two parallel `agent()` calls name models that no alias (`opus`, `sonnet`, `haiku`, `fable`) maps to, so they can only reach those models through their `[model ...]` lines. The first also carries `model: 'opus'` (the pin `workflow-opus-guard` asks for), which its `[model ...]` line must override:
```bash
mkdir -p /tmp/msm-e2e && cat > /tmp/msm-e2e/route-check.js <<'JS'
export const meta = {
  name: 'magpie-route-check',
  description: 'Check that agent() calls follow [model] and [effort] lines under claude-magpie',
  phases: [{ title: 'Check' }],
}
const [astra, haiku] = await parallel([
  () => agent('[model codex/gpt-6.2-astra]\n[effort low]\nReply with exactly ASTRA_OK and nothing else. Use no tools.', { label: 'astra', phase: 'Check', model: 'opus' }),
  () => agent('[model claude/claude-haiku-5-5]\nReply with exactly HAIKU_OK and nothing else. Use no tools.', { label: 'haiku', phase: 'Check' }),
])
return { astra, haiku }
JS
LOG="/home/ubuntu/.config/magpie/routing/$(date -u +%Y-%m-%d).jsonl"
BEFORE=$(wc -l < "$LOG")
cd /tmp/msm-e2e && claude-magpie -p --model hakimi/gemini-4-neon --permission-mode bypassPermissions --output-format json \
  "Run a workflow now: call the Workflow tool once with scriptPath \"/tmp/msm-e2e/route-check.js\" (do not edit or inline the script). When it finishes, reply with the workflow's returned JSON and nothing else." \
  < /dev/null > run.json
python3 -c "import json; print(json.load(open('run.json'))['result'])"
tail -n +"$((BEFORE + 1))" "$LOG" | python3 -c "import sys,json; [print(r.get('model'), r.get('effort'), r.get('sub'), r.get('status')) for r in (json.loads(l) for l in sys.stdin) if r.get('sub')]"
```
Confirm the result is `{"astra":"ASTRA_OK","haiku":"HAIKU_OK"}` and the subagent rows show `codex/gpt-6.2-astra low <sub-id> 200` and `claude/claude-haiku-5-5 <effort> <sub-id> 200`. Rows of other sessions running at the same time can appear too; match the `session` field to `session_id` in `run.json` when unsure.
