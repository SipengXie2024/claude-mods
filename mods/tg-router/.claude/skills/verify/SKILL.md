---
name: verify
description: Verify changes to mods/tg-router — manifest validation, type check, hook tests, and a live claude-magpie Router session fed by a stand-in channel that checks replies reach the request's worker.
---

# Verify `mods/tg-router`

1. Manifest and hooks validation (the "plugin directory" LICENSE and icon notes are about submitting to the directory, not loading):
```bash
claude plugin validate /home/ubuntu/sipeng/claude-mods/mods/tg-router
```

2. Type check and hook tests:
```bash
cd /home/ubuntu/sipeng/claude-mods && bunx tsc -p mods/tg-router/tsconfig.json --noEmit && claude plugin test mods/tg-router
```

3. Live Router session (Haiku 5.5, about two minutes). `e2e/fake-channel.ts` stands in for tg-channel and pushes a request (878), a reply to it while its worker runs (879) and a reply after the worker answered (881):
```bash
cd /home/ubuntu/sipeng/claude-mods && mods/tg-router/e2e/reply-routing.sh mods/tg-router "$(mktemp -d)/run"
```
Passing output: one worker, `tg-<chat>-878`, with `follow-ups ['879', '881']` and `refused as the Router: False`, and one `router dispatch 878`. The bot token is one Telegram refuses, so worker answers are not posted and their completion notices reach the Router, which may then call the channel's reply tool; that is expected here.
