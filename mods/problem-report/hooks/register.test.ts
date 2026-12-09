import { test, expect, mock } from 'claude-code/testing'
import { ACK, TOOL, group, keyOf, render, type Row } from './register'

const FILE = '/home/u/.config/problem-report/reports.jsonl'

type World = { files: Map<string, string>; toasts: string[]; clock: ReturnType<typeof mock.clock> }

/** The engine beneath the mod: a home folder, a clock, and a file system that "sh -c 'cat >>'" appends to. */
function world(on: any): World {
  const w: World = { files: new Map(), toasts: [], clock: mock.clock(on, { now: Date.UTC(2026, 11, 9, 8, 0, 0) }) }
  mock.env(on, { HOME: '/home/u' })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('tool.register', (_: any, e: any) => ({ value: { tool: 'mcp__problem-report__' + e.name } }))
  on('command.register', (_: any, e: any) => ({ value: { command: e.name } }))
  on('fs.exists', (_: any, e: any) => ({ value: w.files.has(e.path) }))
  on('fs.read', (_: any, e: any) => (w.files.has(e.path) ? { value: w.files.get(e.path)! } : { deny: 'ENOENT ' + e.path }))
  on('fs.remove', (_: any, e: any) => (w.files.delete(e.path), { value: undefined }))
  on('process.run', (_: any, e: any) => {
    const path = e.argv[5] as string
    w.files.set(path, (w.files.get(path) ?? '') + (e.init?.stdin ?? ''))
    return { value: { exitCode: 0, stdout: '', stderr: '' } }
  })
  on('ui.toast', (_: any, e: any) => (w.toasts.push(e.text), { value: undefined }))
  return w
}

const start = ($: any) => $.session.start({ cwd: '/repo', surface: null, isInteractive: true })
const report = ($: any, input: Record<string, unknown>) => $.tool.call({ tool: TOOL, ...input })
const rowsOf = (w: World): Row[] => (w.files.get(FILE) ?? '').split('\n').filter(Boolean).map((l) => JSON.parse(l))

test('a report is appended as one row, shown to the person, and answered with the fixed acknowledgment', async ($, on) => {
  const w = world(on)
  await start($)
  const r = await report($, { category: 'credential', subject: 'GITHUB_TOKEN', summary: 'gh api returns 401, so the PR cannot be opened' })
  expect(r.result).toBe(ACK)
  expect(rowsOf(w)).toEqual([{ at: '2026-12-09T08:00:00.000Z', category: 'credential', subject: 'GITHUB_TOKEN', summary: 'gh api returns 401, so the PR cannot be opened', cwd: '/repo' }])
  expect(w.toasts).toHaveLength(1)
  expect(w.toasts[0]).toContain('GITHUB_TOKEN')
})

test("a subagent's report carries its agent id", async ($, on) => {
  const w = world(on)
  await start($)
  await report($, { category: 'tool', subject: 'WebFetch', summary: 'returns an empty body with no error', agentId: 'a1' })
  expect(rowsOf(w)[0]!.agentId).toBe('a1')
})

test('every report gets the same acknowledgment, a repeated one included', async ($, on) => {
  const w = world(on)
  await start($)
  const input = { category: 'missing-file', subject: '/data/in.csv', summary: 'the input file the task names does not exist' }
  const first = await report($, input)
  await w.clock.advance(60_000)
  const second = await report($, input)
  expect(first.result).toBe(ACK)
  expect(second.result).toBe(ACK)
  expect(rowsOf(w)).toHaveLength(2)
})

test('a report without a known category, a subject or a summary is refused and writes nothing', async ($, on) => {
  const w = world(on)
  await start($)
  for (const input of [
    { category: 'other', subject: 'x', summary: 'y' },
    { category: 'tool', subject: '  ', summary: 'y' },
    { category: 'tool', subject: 'x', summary: '' },
  ]) {
    const r = await report($, input)
    expect(r.result).not.toBe(ACK)
  }
  expect(w.files.has(FILE)).toBe(false)
  expect(w.toasts).toHaveLength(0)
})

test('/problems lists one entry per broken thing with its count and latest sentence, newest first; clear empties it', async ($, on) => {
  const w = world(on)
  await start($)
  await report($, { category: 'tool', subject: 'WebFetch', summary: 'empty body' })
  await w.clock.advance(60_000)
  await report($, { category: 'credential', subject: 'GITHUB_TOKEN', summary: '401' })
  await w.clock.advance(60_000)
  await report($, { category: 'tool', subject: ' webfetch ', summary: 'empty body again on docs.rs' })
  const { text } = await $.command.run({ command: 'problems' })
  expect(text).toBe(
    '×2 [tool] WebFetch\n  empty body again on docs.rs\n  2026-12-09T08:00:00.000Z 至 2026-12-09T08:02:00.000Z · /repo\n'
    + '×1 [credential] GITHUB_TOKEN\n  401\n  2026-12-09T08:01:00.000Z · /repo',
  )
  expect((await $.command.run({ command: 'problems', args: 'clear' })).text).toBe('问题报告已清空。')
  expect((await $.command.run({ command: 'problems' })).text).toBe('没有问题报告。')
})

test('grouping ignores case and spacing of the subject and keeps categories apart', () => {
  const row = (category: string, subject: string, at: string, cwd = '/a'): Row => ({ at, category, subject, summary: at, cwd })
  expect(keyOf(row('tool', '  Web  Fetch', '1'))).toBe(keyOf(row('tool', 'web fetch', '2')))
  const g = group([row('tool', 'X', '1'), row('credential', 'X', '2'), row('tool', 'x', '3', '/b')])
  expect(g.map((x) => [x.category, x.count, x.summary, x.cwds])).toEqual([['tool', 2, '3', ['/a', '/b']], ['credential', 1, '2', ['/a']]])
  expect(render([])).toBe('没有问题报告。')
})
