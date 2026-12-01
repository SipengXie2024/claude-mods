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
Confirm the result is `{"astra":"ASTRA_OK","haiku":"HAIKU_OK"}` and the subagent rows show `codex/gpt-6.2-astra <effort> <sub-id> 200` (a Workflow `agent()`'s `[effort ...]` line has no effect on a Codex model, so this is Claude Code's own level, not necessarily `low`) and `claude/claude-haiku-5-5 <effort> <sub-id> 200`. Rows of other sessions running at the same time can appear too; match the `session` field to `session_id` in `run.json` when unsure.

5. Live `SendMessage` check: a subagent on a Codex model must neither list nor load `SendMessage`, while a Claude subagent keeps it:
```bash
mkdir -p /tmp/msm-e2e && cd /tmp/msm-e2e && claude-magpie -p --model claude/claude-sonnet-5-5 --permission-mode bypassPermissions --output-format json \
"Spawn two Agent subagents in parallel (foreground, general-purpose). Give each this exact prompt, with its first line as shown:
Subagent A prompt first line: [model codex/gpt-6-luna]
Subagent B prompt first line: [model claude/claude-haiku-5-5]
Rest of each prompt: 'Look at your own tool list and any deferred tools list. Then call ToolSearch with query \"select:SendMessage\". Report in one line: LISTED=<yes|no> (whether SendMessage appears anywhere in your tool list or deferred tools list) LOADED=<yes|no> (whether ToolSearch returned its schema). If it loaded, call SendMessage with to=\"main\" and message=\"PING\" and add CALL=<result>.'
When both finish, reply with their two report lines verbatim, labelled A and B." < /dev/null > sm.json
python3 -c "import json; print(json.load(open('sm.json'))['result'])"
```
Confirm `A: LISTED=no LOADED=no` and `B: LISTED=yes LOADED=yes CALL=...`.

A fork shows its parent's exact tool list, so check a fork of a Codex main loop and Workflow `agent()` calls on Codex too:
```bash
cd /tmp/msm-e2e && timeout 600 claude-magpie -p --model codex/gpt-6.2-astra "Call the Agent tool once with subagent_type \"fork\" and this prompt: 'Call the SendMessage tool with to=\"main\" and message=\"PING\" (load it with ToolSearch select:SendMessage first if needed). Then reply with the exact text of the tool result you got, verbatim, and nothing else.' Then reply with the fork's reply verbatim." < /dev/null > fork.out 2>&1; tail -2 fork.out
cat > /tmp/msm-e2e/sm-wf.js <<'JS'
export const meta = { name: 'sendmessage-list-check', description: 'Check whether Workflow agent() calls on Codex models are listed SendMessage', phases: [{ title: 'Check' }] }
const ask = 'Look at your own tool list and any deferred tools list. Then call ToolSearch with query "select:SendMessage". Reply in one line: LISTED=<yes|no> (whether SendMessage appears anywhere in your tool list or deferred tools list) LOADED=<yes|no> (whether ToolSearch returned its schema). Do nothing else.'
const [sol, astra, sonnet] = await parallel([
  () => agent('[model codex/gpt-6.1-sol]\n' + ask, { label: 'sol', phase: 'Check' }),
  () => agent('[model codex/gpt-6.2-astra]\n' + ask, { label: 'astra', phase: 'Check' }),
  () => agent('[model claude/claude-sonnet-5-5]\n' + ask, { label: 'sonnet', phase: 'Check' }),
])
return { sol, astra, sonnet }
JS
timeout 600 claude-magpie -p --model hakimi/gemini-4-neon --permission-mode bypassPermissions "Run a workflow now: call the Workflow tool once with scriptPath \"/tmp/msm-e2e/sm-wf.js\" (do not edit or inline the script). When it finishes, reply with the workflow's returned JSON and nothing else." < /dev/null > wf.out 2>&1; tail -1 wf.out
```
Confirm the fork's reply is the refusal "A subagent on a Codex model does not send messages: put what you would send in your final report, …" and the workflow returns `{"sol":"LISTED=no LOADED=no","astra":"LISTED=no LOADED=no","sonnet":"LISTED=yes LOADED=yes"}` (measured 2026-12-01).

6. Live check that an Agent call's `[effort ...]` line becomes the call's `effort` parameter, so each subagent and Claude Code's progress-summary forks of it (every 30 s; `CLAUDE_CODE_AGENT_PROGRESS_SUMMARIES=1` turns them on in `-p` mode) share one level, and a Codex subagent's summaries read its conversation from the cache:
```bash
SID=$(python3 -c 'import uuid; print(uuid.uuid4())')
T="Run these Bash commands one at a time, each as its own tool call, and report their outputs: sleep 15; echo one, then sleep 15; echo two, then sleep 15; echo three, then sleep 15; echo four, then sleep 15; echo five."
mkdir -p /tmp/msm-e2e && cd /tmp/msm-e2e && CLAUDE_CODE_AGENT_PROGRESS_SUMMARIES=1 timeout 600 claude-magpie -p --session-id "$SID" --model hakimi/gemini-4-neon "Spawn two Agent subagents in parallel in one message (subagent_type general-purpose, foreground). Do not set the Agent tool's effort or model parameters. Pass each prompt verbatim, first two lines included.
Subagent A prompt:
[model codex/gpt-6.2-astra]
[effort xhigh]
$T
Subagent B prompt:
[model claude/claude-sonnet-5-5]
[effort low]
$T
When both finish, reply with their reports." < /dev/null > effort.out 2>&1
grep "$SID" ~/.config/magpie/usage.jsonl | python3 -c "
import json, sys
for l in sys.stdin:
    d = json.loads(l)
    if not d.get('subagent'): continue
    tot = d['in'] + d['cache_read'] + d['cache_write']
    print(d['t'][11:19], d['subagent'][:8], d.get('served'), d.get('effort'), 'out', d['out'], 'read', d['cache_read'], '/', tot, d['status'])"
```
Confirm every `gpt-6.2-astra` row is `xhigh` and every `claude-sonnet-5-5` row `low`, the short summary rows (`out` around 10–20) included, and that the Astra summaries read nearly their whole prompt from the cache. Check the transcript's Agent calls carry no `effort` of their own, so the level came from the line. Measured 2026-12-01: Astra all `xhigh` with summaries 91–99% read, Sonnet all `low`. A last summary cut off when a subagent ends shows `499`.
