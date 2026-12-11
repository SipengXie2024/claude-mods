---
name: verify
description: Verify changes to mods/magpie-code-mode — manifest validation, hook tests, real Bun Unix-socket worker tests, and live claude-magpie sessions verifying tool hiding, parallel execution, cross-turn persistence, Esc, permission rules, worktree subagents, and clean shutdown.
---

# Verify `mods/magpie-code-mode`

Sessions load this mod from the repository folder when they start; a running session keeps the hooks module it loaded, while every worker it spawns runs the `src/` files on disk at that moment.

1. Manifest and hooks validation. `register.ts` itself has no warnings; the `TS2353 'kind' does not exist in type 'Origin'` warnings in `register.test.ts`, the missing Bun/node types in `tests/worker.spec.ts` (a Bun test the hooks type environment does not describe) and the plugin-directory LICENSE notice are expected:
```bash
/home/ubuntu/.local/bin/claude plugin validate /home/ubuntu/sipeng/claude-mods/mods/magpie-code-mode
```

2. Hook unit tests (protocol helpers, deadline capping of Bash timeouts, tool hiding, `/code-mode`):
```bash
/home/ubuntu/.local/bin/claude plugin test /home/ubuntu/sipeng/claude-mods/mods/magpie-code-mode
```

3. Real Bun worker tests over the Unix socket with a real filesystem and bash: persistence, batching, a synchronous loop after an await stopped at its timeout (only its loop reset), unhandled rejections failing the script, unawaited tool calls finishing, a raced sleep not holding a returned script, a returned script keeping its result when unawaited calls outlive its timeout, the exit-1 rule, `.cwd()`/`.env()` wrapping, `/abort`, a newer script superseding an unfinished one, SIGTERM during a spinning loop, and exit once the parent process is gone (about 12 s):
```bash
bun test /home/ubuntu/sipeng/claude-mods/mods/magpie-code-mode/tests/worker.spec.ts
```

4. Live `-p` parallel tool execution check on both Gemini and Astra:
```bash
for M in hakimi/gemini-4-neon codex/gpt-6.2-astra; do
  D=$(mktemp -d /tmp/cm-verify-XXXXXX)
  env -u CLAUDE_CODE_AUTO_COMPACT_WINDOW claude-magpie -p --model "$M" \
    "请用你的代码执行工具在 ${D} 里并行写入 a.txt（hello world）和 b.txt（42），用 edit 把 world 改成 magpie，再并行读取并返回结果。" < /dev/null
  grep -qx "hello magpie" "$D/a.txt" && grep -qx "42" "$D/b.txt" && echo "$M OK"
done
```

5. Live interactive tmux check: Esc keeps the worker, cross-turn persistence, `/code-mode status`, clean `/exit`. Send each prompt with `tmux send-keys -t "$SESS" "<text>"`, then `Enter` as a separate send-keys after a second (a long line sent with Enter in the same call can stay in the input box).
```bash
SESS="verify-codemode-$$"
mkdir -p /tmp/cm-verify-esc && rm -f /tmp/cm-verify-esc/after-sleep.txt
tmux new-session -d -s "$SESS" -x 160 -y 45 "cd /tmp/cm-verify-esc && env -u CLAUDE_CODE_AUTO_COMPACT_WINDOW claude-magpie --model hakimi/gemini-4-neon"
# Turn 1: "Call your code tool exactly once with this JavaScript: globalThis.marker = 7; log('start'); await sleep(40000); await $`touch /tmp/cm-verify-esc/after-sleep.txt`; 'finished'"
#   Once the code tool row shows, note the worker: pstree -p $(tmux list-panes -t "$SESS" -F '#{pane_pid}') | grep -o 'bun([0-9]*)'
#   Press Escape. Expect: the same bun PID still runs, and 40 s later /tmp/cm-verify-esc/after-sleep.txt does not exist.
# Turn 2: "Call your code tool exactly once with: typeof marker" -> `number` (the worker and its loop survived)
# /clear, then turn 3: "Call your code tool exactly once with: const secretNum = 20261126; secretNum"
# Turn 4: "Call your code tool exactly once with: secretNum * 2" -> `40522252` in <repl-output eval="2">
# Run `/code-mode status` -> running worker PID, eval count 2, `secretNum` in the variables
# Run `/exit` -> the worker PID is gone and its /tmp/magpie-cm-*.sock no longer exists
tmux kill-session -t "$SESS" 2>/dev/null || true
```

6. Live check that scripts' tool calls are the calling loop's own (`$.agent.call`): permission deny rules apply, a deadline cuts a running command, and a worktree subagent's shell runs in its worktree. claude-magpie's own `--settings` file carries the gateway, so a run with an extra rule uses a merged copy (it holds the gateway key: created with mode 600 and deleted at the end):
```bash
S=$(mktemp /tmp/cm-verify-settings-XXXXXX.json)
python3 -c "import json,sys; d=json.load(open('/home/ubuntu/.config/magpie/claude-launch/settings.json')); d.setdefault('permissions',{}).setdefault('deny',[]).append('Bash(touch:*)'); json.dump(d,open(sys.argv[1],'w'))" "$S"
R=$(mktemp -d /tmp/cm-verify-repo-XXXXXX) && git -C "$R" init -q && echo hi > "$R/a.txt" && git -C "$R" add a.txt && git -C "$R" -c user.email=v@v -c user.name=v commit -qm init
cd "$R" && env -u CLAUDE_CODE_AUTO_COMPACT_WINDOW /home/ubuntu/.local/bin/claude --settings "$S" -p --model hakimi/gemini-4-neon \
  "Do these in order and reply with every output verbatim. 1) Call your code tool with timeoutMs 30000 and: ({ denied: await \$\`touch $R/denied.txt\`.nothrow().then(o => o.error), bracket: (await \$\`[ -f /nonexistent ]\`).exitCode }) 2) Call your code tool with timeoutMs 4000 and: const t0 = Date.now(); await \$\`python3 -c 'import time; time.sleep(30)'\`.nothrow(); Date.now() - t0 3) Use the Agent tool once with subagent_type general-purpose and isolation worktree, prompt: \"Call your code tool (mcp__magpie-code-mode__code) once with: (await \$\`pwd\`.text()).trim() and reply with its output verbatim.\"" < /dev/null
rm -f "$S"
# Expect: 1) denied names 'Permission to use Bash with command touch' and $R/denied.txt does not exist; bracket: 1
#         2) <error>REPL script timed out after 4000 ms</error> (the python command is cut at the deadline, not after 30 s)
#         3) the subagent's pwd is $R/.claude/worktrees/agent-..., not $R
```

7. Live check that the worker ends with the Claude Code process that started it:
```bash
SESS="verify-codemode-kill-$$"
tmux new-session -d -s "$SESS" -x 160 -y 45 "cd /tmp && env -u CLAUDE_CODE_AUTO_COMPACT_WINDOW claude-magpie --model hakimi/gemini-4-neon; sleep 600"
# Send "Call your code tool exactly once with: 1 + 1" (then Enter), and once a bun child shows up:
PANE=$(tmux list-panes -t "$SESS" -F '#{pane_pid}')
C=$(pstree -p "$PANE" | grep -o 'claude([0-9]*)' | head -1 | tr -dc 0-9); W=$(pstree -p "$PANE" | grep -o 'bun([0-9]*)' | head -1 | tr -dc 0-9)
kill -9 "$C"   # this session's own Claude Code process only
# Expect: within about 5 s `kill -0 "$W"` fails (the worker saw its parent change and exited).
tmux kill-session -t "$SESS" 2>/dev/null || true
```

8. Live check that a script waiting longer than a hook's own 10 s budget finishes (its sleep waits in the worker, not in a host clock wait) and that a raced sleep does not hold it:
```bash
cd /tmp && env -u CLAUDE_CODE_AUTO_COMPACT_WINDOW claude-magpie -p --model hakimi/gemini-4-neon \
  "Make two calls of your code tool, one after the other. First: 1 + 1. Second, with timeoutMs 60000: const t0 = Date.now(); const raced = await Promise.race([sleep(60000), Promise.resolve('race-won')]); await sleep(15000); ({ raced, ms: Date.now() - t0 }). Reply with both outputs verbatim." < /dev/null
# Expect the second output `{ raced: 'race-won', ms: 15002 }` or so; `<error>timeout</error>` means a host clock wait ran into the hook budget.
```

9. Live check that images a script reads reach the model as images: a PNG, the page images of a PDF read with `pages`, and two PNGs read in parallel, labelled by path in call order. The model must answer each from the picture in one code call, without decoding pixels:
```bash
D=$(mktemp -d /tmp/cm-verify-img-XXXXXX)
python3 -c "
from PIL import Image, ImageDraw, ImageFont
import sys; d=sys.argv[1]; f=ImageFont.load_default(size=48)
def card(c, w, size=(500,200)):
    im=Image.new('RGB',size,'white'); g=ImageDraw.Draw(im); g.rectangle([10,10,190,190],fill=c); g.text((210,70),w,fill='black',font=f); return im
card('orange','LEMON 11').save(d+'/a.png'); card('purple','GRAPE 22').save(d+'/b.png')
card('blue','MANGO 18').save(d+'/t.pdf',save_all=True,append_images=[card('green','PEAR 64')])" "$D"
for M in 'auto/claude-opus-5-5[1m]' codex/gpt-6.2-sol; do
  claude-magpie -p --model "$M" "In ONE code tool call, read $D/a.png and $D/b.png in parallel with Promise.all, and pages 1-2 of $D/t.pdf. For each image and page, say the square's color and the text. Do not decode or convert with code or shell commands; if you cannot see one, say NO IMAGE." < /dev/null
done
# Expect: a.png orange LEMON 11, b.png purple GRAPE 22, page 1 blue MANGO 18, page 2 green PEAR 64, and no NO IMAGE.
```
