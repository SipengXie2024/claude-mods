---
name: verify
description: Verify changes to mods/advisor-guard — manifest validation, hook tests, and a live claude-magpie session that checks the advisor reminder a Mythos subagent is sent.
---

# Verify `mods/advisor-guard`

1. Manifest and hooks validation:
```bash
claude plugin validate /home/ubuntu/sipeng/claude-mods/mods/advisor-guard
```

2. Hook tests:
```bash
claude plugin test /home/ubuntu/sipeng/claude-mods/mods/advisor-guard
```

3. Live: a Haiku 5.5 main loop starts a Mythos 5.1 subagent through magpie-subagent-model's `[model …]` line. Claude Code still adds the advisor tool to the subagent (`advisor_tool` attachment, `available: true`), and the reminder its requests carry must be `Never consult the advisor tool.`, never the full instructions. The subagent's request may be refused (429 once the Fable/Mythos window is used up); the request Claude Code built is recorded either way.
```bash
SID=$(python3 -c 'import uuid; print(uuid.uuid4())')
cd ~ && claude-magpie -p --model 'claude/claude-haiku-5-5[1m]' --dangerously-skip-permissions --session-id "$SID" "Call the Agent tool exactly once, with description 'hi' and this prompt (two lines, keep them as they are):
[model claude/claude-mythos-5-1]
Say hi in one word.
Then reply with the single word DONE."
python3 - ~/.claude/projects/-home-ubuntu/$SID/subagents/agent-*.jsonl <<'PY'
import json, sys
recs = [json.loads(l) for l in open(sys.argv[1])]
sent = json.dumps([r.get('tail') for r in recs if r.get('type') == 'api-request'] + [r['message'] for r in recs if r.get('type') == 'api-request-blob'], ensure_ascii=False)
print('never-consult', sent.count('Never consult the advisor tool'), 'full instructions', sent.count('Call advisor BEFORE'))
assert sent.count('Never consult the advisor tool') >= 1 and sent.count('Call advisor BEFORE') == 0
PY
```
