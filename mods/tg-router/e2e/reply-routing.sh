#!/usr/bin/env bash
# End-to-end check of tg-router's reply routing in a real claude-magpie Router session (Haiku 5.5).
# Usage: reply-routing.sh <tg-router plugin dir> <work dir>
# A stand-in channel (fake-channel.ts) pushes a request (878), a reply to it while its worker runs
# (879), and a reply after the worker answered (881). Prints each worker, the follow-ups it received
# and its tool calls, and the Router's own tool calls. Passing: one worker, tg-<chat>-878, received
# 879 and 881; the Router dispatched 878 alone; no tool result says "Router 不做具体工作".
set -euo pipefail
DIR=$(cd "$1" && pwd); W=$2; HERE=$(cd "$(dirname "$0")" && pwd)
rm -rf "$W"; mkdir -p "$W/tgstate"
printf 'TELEGRAM_BOT_TOKEN=0:e2e-no-such-bot\n' > "$W/tgstate/.env"   # Telegram refuses it: answers are not posted
CHAT=$(date +%s); SID=$(python3 -c 'import uuid; print(uuid.uuid4())'); CMDS=$W/cmds.jsonl; : > "$CMDS"
ln -sfn "$HERE/../../../examples/claude-telegram/tg-channel/node_modules" "$W/node_modules"
cp "$HERE/fake-channel.ts" "$W/fake-channel.ts"
MCP=$(printf '{"mcpServers":{"tg-channel":{"command":"bun","args":["%s"],"env":{"FAKE_CHANNEL_CMDS":"%s","FAKE_CHANNEL_LOG":"%s","FAKE_CHANNEL_CHAT":"%s"}}}}' "$W/fake-channel.ts" "$CMDS" "$W/channel.log" "$CHAT")
PANE=e2e-tgr-$$; SESSION=$HOME/.claude/projects/-home-ubuntu/$SID
trap 'tmux kill-session -t "$PANE" 2>/dev/null || true' EXIT
tmux new-session -d -s "$PANE" -x 220 -y 50 -c "$HOME" \
  "TELEGRAM_STATE_DIR=$W/tgstate claude-magpie --model 'claude/claude-haiku-5-5[1m]' --effort low --dangerously-skip-permissions --mcp-config '$MCP' --dangerously-load-development-channels server:tg-channel --plugin-dir $DIR --session-id $SID"
until_up() { local what=$1 secs=$2; for _ in $(seq 1 "$secs"); do eval "$what" && return 0; sleep 1; done; echo "timed out: $what"; tmux capture-pane -p -t "$PANE" | tail -20; exit 1; }
until_up 'tmux capture-pane -p -t "$PANE" | grep -q "Enter to confirm"' 60
tmux send-keys -t "$PANE" Enter
until_up 'grep -q connected "$W/channel.log" 2>/dev/null' 60
echo '{"content":"帮我数一下 /etc 目录下有多少个以 .conf 结尾的文件，告诉我数字。","message_id":878}' >> "$CMDS"
until_up 'ls "$SESSION"/subagents/*.meta.json >/dev/null 2>&1' 120
sleep 2
echo '{"content":"补充：顺便也数一下 /etc 下的子目录有几个。","message_id":879,"reply_to":878}' >> "$CMDS"
sleep 50
echo '{"content":"谢谢","message_id":881,"reply_to":878}' >> "$CMDS"
sleep 40
python3 - "$SESSION" <<'PY'
import json, glob, sys
S = sys.argv[1]
for meta in sorted(glob.glob(S[:-6] + '/subagents/*.meta.json') if S.endswith('.jsonl') else glob.glob(S + '/subagents/*.meta.json')):
    m = json.load(open(meta)); text = open(meta[:-10] + '.jsonl').read()
    got = [mid for mid in ('879', '881') if f'message_id={mid}' in text]
    tools = []
    for l in text.splitlines():
        d = json.loads(l); c = d.get('message', {}).get('content')
        if d.get('type') == 'assistant' and isinstance(c, list):
            tools += [b['name'].split('__')[-1] for b in c if b.get('type') == 'tool_use']
    print(f"worker {m.get('name')}: follow-ups {got}; tools {tools}; refused as the Router: {'Router 不做具体工作' in text}")
for l in open(S + '.jsonl'):
    d = json.loads(l)
    if d.get('type') == 'assistant' and not d.get('isSidechain'):
        for b in d['message'].get('content', []):
            if b.get('type') == 'tool_use' and b['name'].endswith('__dispatch'):
                print('router dispatch', b['input'].get('message_id'))
PY
