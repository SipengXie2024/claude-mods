#!/usr/bin/env bash
# E23: a Router's worker keeps the native tools while magpie-code-mode is on. Code Mode runs a
# script's tools with $.tool.call, which carries no agentId, so in a Router session tg-router took a
# worker's Bash and Read inside a script for the Router's own and refused them (2026-11-27, a PDF a
# worker could not read). magpie-tasks now publishes that it routes the session's subagents, and
# magpie-code-mode keeps the code tool from them: the worker runs Bash natively and it is not refused.
source "$(dirname "$0")/lib.sh"
claude plugin install magpie-code-mode@sipeng-mods --scope user >/dev/null
dbg="$E/e23.log"
SENTINEL=E23-NATIVE-BASH-7731
# Every tool call of the session's worker transcripts as "<tool name>\t<result text>", one per line.
worker_tools() {
  python3 -I -c '
import glob, json, os, sys
for path in glob.glob(os.path.join(sys.argv[1], "*", "*", "subagents", "agent-*.jsonl")):
    used = {}
    for line in open(path):
        m = json.loads(line).get("message")
        if not isinstance(m, dict) or not isinstance(m.get("content"), list): continue
        for b in m["content"]:
            if not isinstance(b, dict): continue
            if b.get("type") == "tool_use": used[b["id"]] = b["name"]
            if b.get("type") == "tool_result" and b.get("tool_use_id") in used:
                c = b.get("content")
                text = c if isinstance(c, str) else " ".join(x.get("text", "") for x in c if isinstance(x, dict))
                print(used.pop(b["tool_use_id"]) + "\t" + text.replace("\n", " "))' "$E/cfg/projects"
}
ran_bash() { worker_tools | grep -qP "^Bash\t.*$SENTINEL"; }

start e23 "$E" env MAGPIE_TASKS_ROLE=router TG_ROUTER_STATE_DIR="$E/tg" claude-magpie --model "'claude/claude-opus-5-5[1m]'" --plugin-dir "$REPO/mods/tg-router" --debug-file "$dbg"
wait_ready e23
check 'the Router session has role router' wait_for 60 debug_has "$dbg" 'magpie-tasks: role router'
type_line e23 '/code-mode status'
check 'Code Mode is on in this session' wait_for 30 pane_has e23 '已开启'
type_line e23 "运行 shell 命令 echo $SENTINEL，只回复它的输出"
check 'the worker ran the command with the native Bash tool' wait_for 600 ran_bash
worker_tools > "$E/.tools"
check 'the worker made no code-mode call' bash -c "! grep -qP '^mcp__magpie-code-mode__code\t' '$E/.tools'"
check 'no call of the worker was refused as the Router'"'"'s' bash -c "! grep -qF 'Router 不做具体工作' '$E/.tools'"
echo "worker tools:"; cat "$E/.tools"
cleanup e23
finish
