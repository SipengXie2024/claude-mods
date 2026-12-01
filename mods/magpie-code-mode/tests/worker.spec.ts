import { describe, test, expect, afterAll } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { exit1IsNormal, wrapCommand } from '../src/shell.mjs'

const workerPath = path.resolve(import.meta.dir, '../src/worker.mjs')
const sockPath = path.join(os.tmpdir(), `magpie-cm-test-${process.pid}-${Date.now()}.sock`)
const token = `tok-${crypto.randomUUID()}`
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-cm-work-'))

let proc: ReturnType<typeof Bun.spawn> | null = null

async function startWorker() {
  proc = Bun.spawn(['bun', workerPath, sockPath, token], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
  const decoder = new TextDecoder()
  let buf = ''
  while (!buf.includes('READY')) {
    const { value, done } = await reader.read()
    if (done) throw new Error('worker exited before READY')
    buf += decoder.decode(value)
  }
  reader.releaseLock()
}

async function req<T>(endpoint: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
  const res = await fetch(`http://localhost${endpoint}`, {
    method,
    unix: sockPath,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  } as RequestInit)
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`)
  return (await res.json()) as T
}

// Real host bridge backed by real filesystem and real Bun.spawnSync for Bash.
async function runWithRealHost(code: string, loopId = 'main', timeoutMs = 15_000) {
  let step: any = await req('/eval', 'POST', {
    loopId,
    execId: crypto.randomUUID(),
    code,
    timeoutMs,
    cwd: workDir,
    toolNames: ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep'],
  })
  let toolRounds = 0
  let maxBatch = 0
  while (step.status !== 'done') {
    const calls: any[] = step.calls ?? []
    if (calls.length > 0) {
      toolRounds += 1
      if (calls.length > maxBatch) maxBatch = calls.length
    }
    const results = await Promise.all(
      calls.map(async (c: any) => {
        if (c.kind === 'fs_exists') {
          return { id: c.id, value: { exists: fs.existsSync(c.path) } }
        }
        if (c.kind === 'tool' && c.tool === 'Read') {
          const fp = c.input.file_path
          if (!fs.existsSync(fp)) return { id: c.id, value: { isError: true, text: `ENOENT: ${fp}` } }
          const allLines = fs.readFileSync(fp, 'utf8').split('\n')
          const start = Math.max(1, c.input.offset ?? 1)
          const limit = c.input.limit ?? 2000
          const slice = allLines.slice(start - 1, start - 1 + limit)
          return {
            id: c.id,
            value: {
              result: {
                type: 'text',
                file: {
                  filePath: fp,
                  content: slice.join('\n'),
                  startLine: start,
                  numLines: slice.length,
                  totalLines: allLines.length,
                },
              },
            },
          }
        }
        if (c.kind === 'tool' && c.tool === 'Write') {
          fs.mkdirSync(path.dirname(c.input.file_path), { recursive: true })
          fs.writeFileSync(c.input.file_path, c.input.content, 'utf8')
          return { id: c.id, value: { result: { filePath: c.input.file_path } } }
        }
        if (c.kind === 'tool' && c.tool === 'Edit') {
          const cur = fs.readFileSync(c.input.file_path, 'utf8')
          if (!cur.includes(c.input.old_string)) {
            return { id: c.id, value: { isError: true, text: 'old_string not found' } }
          }
          const next = c.input.replace_all
            ? cur.split(c.input.old_string).join(c.input.new_string)
            : cur.replace(c.input.old_string, () => c.input.new_string)
          fs.writeFileSync(c.input.file_path, next, 'utf8')
          return { id: c.id, value: { result: { filePath: c.input.file_path } } }
        }
        if (c.kind === 'tool' && c.tool === 'Bash') {
          const r = Bun.spawnSync(['bash', '-c', c.input.command], { cwd: workDir })
          const stdout = new TextDecoder().decode(r.stdout)
          const stderr = new TextDecoder().decode(r.stderr)
          if (r.exitCode !== 0) {
            return {
              id: c.id,
              value: {
                isError: true,
                text: `Exit code ${r.exitCode}\n${stdout}${stderr}`,
                result: { stdout, stderr },
              },
            }
          }
          return { id: c.id, value: { result: { stdout, stderr } } }
        }
        return { id: c.id, error: `unhandled call ${c.kind}/${c.tool}` }
      }),
    )
    step = await req('/resume', 'POST', { execId: step.execId, results })
  }
  return { ...step, toolRounds, maxBatch }
}

afterAll(async () => {
  try {
    await req('/shutdown', 'POST', {})
  } catch {}
  try {
    proc?.kill()
  } catch {}
  try {
    fs.rmSync(workDir, { recursive: true, force: true })
  } catch {}
  try {
    fs.unlinkSync(sockPath)
  } catch {}
})

describe('magpie-code-mode worker', () => {
  test('starts over Unix socket and persists const/let/destructuring/functions across calls', async () => {
    await startWorker()
    const health = await req<{ ok: boolean }>('/health', 'GET')
    expect(health.ok).toBe(true)

    const r1 = await runWithRealHost(`
      const base = 10;
      let count = 0;
      const { a, b: renamed } = { a: 3, b: 4 };
      function inc(step) { count += step; return count + base; }
      log('init done');
      inc(a + renamed);
    `)
    expect(r1.isError).toBe(false)
    expect(r1.output).toContain('<log>\ninit done\n</log>')
    expect(r1.output).toContain('<result>\n17\n</result>')

    // Second call mutates shared global `count` through closure `inc` without desync!
    const r2 = await runWithRealHost(`
      const after = inc(5);
      ({ count, after, a, renamed });
    `)
    expect(r2.isError).toBe(false)
    expect(r2.output).toContain('count: 12')
    expect(r2.output).toContain('after: 22')
    expect(r2.output).toContain('a: 3')
    expect(r2.output).toContain('renamed: 4')
  })

  test('batches parallel Promise.all calls, supports $, file, write, edit (single & atomic batch), and auto-awaited object properties', async () => {
    const r = await runWithRealHost(`
      await Promise.all([
        write('a.txt', 'alpha 1\\nbeta 2\\n'),
        write('b.txt', JSON.stringify({ ok: true, n: 42 })),
      ]);
      const [aExists, cExists, bJson] = await Promise.all([
        file('a.txt').exists(),
        file('missing.txt').exists(),
        file('b.txt').json(),
      ]);
      // Atomic batch edit rejects missing anchor without modifying a.txt
      const bad = await edit('a.txt', [['alpha 1', 'ALPHA 1'], ['nope', 'x']], { soft: true });
      const stillOriginal = await file('a.txt').text();
      await edit('a.txt', [['alpha 1', 'ALPHA 1'], ['beta 2', 'BETA 2']]);
      const afterEdit = await file('a.txt').lines();
      ({
        aExists,
        cExists,
        bJson,
        badOk: bad.ok,
        stillOriginal,
        afterEdit,
        shellOut: $\`printf %s \${"hello 'world'"}\`.text(),
        grepNoMatch: $\`grep -q ZZZZ a.txt\`,
      });
    `)
    expect(r.isError).toBe(false)
    expect(r.maxBatch).toBeGreaterThanOrEqual(2)
    expect(r.output).toContain('aExists: true')
    expect(r.output).toContain('cExists: false')
    expect(r.output).toContain('badOk: false')
    expect(r.output).toContain('ALPHA 1')
    expect(r.output).toContain('BETA 2')
    expect(r.output).toContain("hello 'world'")
    expect(r.output).toContain('exitCode: 1')
  })

  test('isolates subagent loops, supports console ring buffer & preview, and resets cleanly', async () => {
    const sub = await runWithRealHost(`
      const subOnly = 'isolated';
      console.log('line-1');
      console.warn('line-2');
      ({ hasMainCount: typeof count !== 'undefined', tail: console.tail(2), prev: preview('abcdefghij', 5), subOnly });
    `, 'agent-sub-1')
    expect(sub.isError).toBe(false)
    expect(sub.output).toContain('hasMainCount: false')
    expect(sub.output).toContain('line-1')
    expect(sub.output).toContain('[warn] line-2')
    expect(sub.output).toContain('abcde')

    await req('/reset', 'POST', { loopId: 'main' })
    const afterReset = await runWithRealHost(`typeof count`)
    expect(afterReset.output).toContain('undefined')
  })

  test('a script stuck in synchronous code after an await is stopped at its timeout; only its own loop loses its variables', async () => {
    await runWithRealHost(`const keep = 5`, 'sync-other')
    await runWithRealHost(`const lost = 1`, 'sync-stuck')
    const started = Date.now()
    const stuck = await runWithRealHost(`await null; while (true) {}`, 'sync-stuck', 1500)
    expect(Date.now() - started).toBeLessThan(6000)
    expect(stuck.isError).toBe(true)
    expect(stuck.output).toContain('timed out after 1500 ms while running synchronous code')
    expect((await req<{ ok: boolean }>('/health', 'GET')).ok).toBe(true)

    const after = await runWithRealHost(`typeof lost`, 'sync-stuck')
    expect(after.output).toContain('This REPL context is new')
    expect(after.output).toContain('<result>\nundefined\n</result>')
    const other = await runWithRealHost(`keep`, 'sync-other')
    expect(other.output).toContain('<result>\n5\n</result>')
  }, 15_000)

  test('a rejection nobody handles fails the script and the worker keeps serving', async () => {
    const shell = await runWithRealHost("$`exit 3`; await sleep(50); 'after'", 'reject')
    expect(shell.isError).toBe(true)
    expect(shell.output).toContain('Unhandled promise rejection: ShellError: Exit code 3')

    const bare = await runWithRealHost("Promise.reject(new Error('bare')); 'sync-after'", 'reject')
    expect(bare.isError).toBe(true)
    expect(bare.output).toContain('Unhandled promise rejection: Error: bare')

    const handledLater = await runWithRealHost("const p = $`exit 3`; await sleep(50); await p.catch(e => 'caught ' + e.exitCode)", 'reject')
    expect(handledLater.isError).toBe(false)
    expect(handledLater.output).toContain('caught 3')
    expect((await req<{ ok: boolean }>('/health', 'GET')).ok).toBe(true)
  })

  test('tool calls a script starts without awaiting still run before it reports done', async () => {
    const target = path.join(workDir, 'unawaited.txt')
    const r = await runWithRealHost(`write(${JSON.stringify(target)}, 'hi'); log('done')`, 'unawaited')
    expect(r.isError).toBe(false)
    expect(r.output).toContain('<log>\ndone\n</log>')
    expect(fs.readFileSync(target, 'utf8')).toBe('hi')
  })

  test('a returned script is not held by a sleep it raced, and keeps its result when unawaited calls outlive its timeout', async () => {
    const started = Date.now()
    const raced = await runWithRealHost('await Promise.race([sleep(60000), Promise.resolve(1)])', 'race', 5000)
    expect(Date.now() - started).toBeLessThan(2000)
    expect(raced.isError).toBe(false)
    expect(raced.output).toContain('<result>\n1\n</result>')

    const execId = crypto.randomUUID()
    const first: any = await req('/eval', 'POST', {
      loopId: 'outlive', execId, code: `write(${JSON.stringify(path.join(workDir, 'late.txt'))}, 'x'); 'kept'`, timeoutMs: 1000, cwd: workDir,
    })
    expect(first.status).toBe('need_tools')
    await Bun.sleep(1200)
    const done: any = await req('/resume', 'POST', { execId, results: [] })
    expect(done.status).toBe('done')
    expect(done.output).toContain('<result>\nkept\n</result>')
    expect(done.output).toContain('1 call(s) it started without awaiting (Write) had not finished at its 1000 ms timeout')
  })

  test('exit 1 is a normal outcome only when the command the line ends with is grep-like', async () => {
    expect(exit1IsNormal('[ -f x ]')).toBe(true)
    expect(exit1IsNormal('[[ -n "$x" ]]')).toBe(true)
    expect(exit1IsNormal('cat f | grep -q zz')).toBe(true)
    expect(exit1IsNormal('cd d && git -C repo diff --quiet')).toBe(true)
    expect(exit1IsNormal('FOO=1 env -i A=b grep x f # note')).toBe(true)
    expect(exit1IsNormal('rg -q expect tests && bun test ./tests/fail.test.ts')).toBe(false)
    expect(exit1IsNormal('grep x f; echo done')).toBe(false)
    expect(exit1IsNormal("echo 'a && grep'")).toBe(false)
    expect(exit1IsNormal('ls 2>&1 | grep -c x')).toBe(true)

    const r = await runWithRealHost(`({
      bracket: (await $\`[ -f /nonexistent ]\`).exitCode,
      chained: await $\`grep -q ALPHA a.txt && bash -c 'echo FAILED; exit 1'\`.then(() => 'no throw', e => 'threw ' + e.exitCode),
    })`, 'exit1')
    expect(r.isError).toBe(false)
    expect(r.output).toContain('bracket: 1')
    expect(r.output).toContain("chained: 'threw 1'")
  })

  test('.cwd() and .env() apply to the whole command, comments and compound commands included', async () => {
    expect(wrapCommand('ls', {})).toBe('ls')
    const r = await runWithRealHost(`({
      comment: (await $\`pwd # where\`.cwd('/tmp').text()).trim(),
      env: (await $\`echo A=$A; bash -c 'echo B=$A'\`.env({ A: 'x y' }).text()).trim(),
      compound: (await $\`for i in 1 2; do echo $i$A; done\`.cwd('/tmp').env({ A: 'z' }).text()).trim(),
    })`, 'wrap')
    expect(r.isError).toBe(false)
    expect(r.output).toContain("comment: '/tmp'")
    expect(r.output).toContain("env: 'A=x y\\nB=x y'")
    expect(r.output).toContain("compound: '1z\\n2z'")
  })

  test('an abort ends a waiting script at once and one stuck in synchronous code resets only its loop', async () => {
    const execId = crypto.randomUUID()
    // The test never answers the Bash call, so the script waits on the host.
    const first: any = await req('/eval', 'POST', {
      loopId: 'abort-wait', execId, code: "globalThis.before = 1; await Bash({ command: 'true' }); globalThis.after = 1", timeoutMs: 60_000, cwd: workDir,
    })
    expect(first.status).toBe('need_tools')
    expect(first.remainingMs).toBeGreaterThan(50_000)
    expect(first.remainingMs).toBeLessThanOrEqual(60_000)
    const aborted: any = await req('/abort', 'POST', { execId })
    expect(aborted.status).toBe('done')
    expect(aborted.output).toContain('REPL script aborted.')
    const kept = await runWithRealHost('[typeof before, typeof after]', 'abort-wait')
    expect(kept.output).toContain("[ 'number', 'undefined' ]")

    const spinId = crypto.randomUUID()
    const spinning = req<any>('/eval', 'POST', { loopId: 'abort-spin', execId: spinId, code: 'await null; while (true) {}', timeoutMs: 60_000, cwd: workDir })
    await Bun.sleep(300)
    const started = Date.now()
    const stopped: any = await req('/abort', 'POST', { execId: spinId })
    expect(Date.now() - started).toBeLessThan(3000)
    expect(stopped.output).toContain('aborted while running synchronous code')
    expect((await spinning).status).toBe('done')
    const fresh = await runWithRealHost('1 + 1', 'abort-spin')
    expect(fresh.output).toContain('This REPL context is new')
  })

  test('a newer script in a loop ends the unfinished one', async () => {
    const execId = crypto.randomUUID()
    const first: any = await req('/eval', 'POST', { loopId: 'supersede', execId, code: "await Bash({ command: 'true' }); 1", timeoutMs: 60_000, cwd: workDir })
    expect(first.status).toBe('need_tools')
    const second = await runWithRealHost('2 + 2', 'supersede')
    expect(second.output).toContain('<result>\n4\n</result>')
    const resumed: any = await req('/resume', 'POST', { execId, results: [{ id: first.calls[0].id, value: { result: { stdout: '', stderr: '' } } }] })
    expect(resumed.status).toBe('done')
    expect(resumed.output).toContain('started in this loop before it finished')
  })
})

describe('magpie-code-mode worker lifetime', () => {
  test('SIGTERM ends the worker while a loop spins', async () => {
    const sock = path.join(os.tmpdir(), `magpie-cm-term-${process.pid}-${Date.now()}.sock`)
    const child = Bun.spawn(['bun', workerPath, sock, token], { stdout: 'pipe', stderr: 'pipe' })
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader()
    let buf = ''
    while (!buf.includes('READY')) buf += new TextDecoder().decode((await reader.read()).value)
    void fetch('http://localhost/eval', {
      method: 'POST',
      unix: sock,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ loopId: 'main', execId: 'spin', code: 'await null; while (true) {}', timeoutMs: 60_000 }),
    } as RequestInit).catch(() => undefined)
    await Bun.sleep(500)
    child.kill('SIGTERM')
    expect(await Promise.race([child.exited, Bun.sleep(3000).then(() => 'still running')])).toBe(0)
    expect(fs.existsSync(sock)).toBe(false)
  })

  test('the worker exits once the process that started it is gone', async () => {
    const sock = path.join(os.tmpdir(), `magpie-cm-orphan-${process.pid}-${Date.now()}.sock`)
    const parent = Bun.spawn(['bash', '-c', `bun ${workerPath} ${sock} ${token} >/dev/null 2>&1 & echo $!; sleep 1`], { stdout: 'pipe' })
    const pid = Number((await new Response(parent.stdout).text()).trim())
    await parent.exited
    const alive = () => { try { process.kill(pid, 0); return true } catch { return false } }
    expect(alive()).toBe(true)
    const deadline = Date.now() + 9000
    while (alive() && Date.now() < deadline) await Bun.sleep(200)
    expect(alive()).toBe(false)
  }, 15_000)
})

