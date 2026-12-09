import type { EngineInterface, Register } from 'claude-code'

// An agent that works with nobody watching (a background worker, a subagent, a
// "claude -p" run) has no way to say that the task or its environment is broken,
// so such problems surface only as a worse answer. This mod gives every agent one
// tool for it. Each report is one appended row; /problems shows them to the
// person with the same problem counted once.

export const TOOL = 'mcp__problem-report__report_problem'
/** the same answer every time: the agent must not wait for help */
export const ACK = 'Recorded. Nobody will answer during this run.'
export const CATEGORIES = ['missing-file', 'credential', 'tool', 'instructions', 'environment'] as const

export type Row = { at: string; category: string; subject: string; summary: string; cwd: string; agentId?: string }
export type Group = { category: string; subject: string; summary: string; count: number; firstAt: string; lastAt: string; cwds: string[] }

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/** Reports of one broken thing share a key, however the sentence about it is worded. */
export const keyOf = (r: { category: string; subject: string }): string =>
  r.category + ':' + r.subject.trim().toLowerCase().replace(/\s+/g, ' ')

/** One group per broken thing, the most recently reported first, each with its latest sentence. */
export function group(rows: readonly Row[]): Group[] {
  const groups = new Map<string, Group>()
  for (const r of rows) {
    const g = groups.get(keyOf(r))
    if (!g) {
      groups.set(keyOf(r), { category: r.category, subject: r.subject, summary: r.summary, count: 1, firstAt: r.at, lastAt: r.at, cwds: [r.cwd] })
      continue
    }
    g.count++
    if (r.at >= g.lastAt) {
      g.lastAt = r.at
      g.summary = r.summary
    }
    if (r.at < g.firstAt) g.firstAt = r.at
    if (!g.cwds.includes(r.cwd)) g.cwds.push(r.cwd)
  }
  return [...groups.values()].sort((a, b) => (a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : 0))
}

export function render(groups: readonly Group[]): string {
  if (!groups.length) return '没有问题报告。'
  return groups
    .map((g) => {
      const when = g.count > 1 ? g.firstAt + ' 至 ' + g.lastAt : g.lastAt
      return '×' + g.count + ' [' + g.category + '] ' + g.subject + '\n  ' + g.summary + '\n  ' + when + ' · ' + g.cwds.join(', ')
    })
    .join('\n')
}

async function reportsFile($: EngineInterface): Promise<{ dir: string; path: string }> {
  const home = await $.env.get('HOME')
  if (!home) throw new Error('problem-report: HOME is not set')
  const dir = home + '/.config/problem-report'
  return { dir, path: dir + '/reports.jsonl' }
}

/** Appends through an O_APPEND descriptor (">>"), so rows from concurrent sessions never overwrite each other. */
async function append($: EngineInterface, row: Row): Promise<void> {
  const { dir, path } = await reportsFile($)
  const r = await $.process.run(['sh', '-c', 'mkdir -p "$1" && cat >> "$2"', 'sh', dir, path], { stdin: JSON.stringify(row) + '\n' })
  if (r.exitCode !== 0) throw new Error('problem-report: append exited ' + r.exitCode + ': ' + r.stderr)
}

async function readRows($: EngineInterface): Promise<Row[]> {
  const { path } = await reportsFile($)
  if (!(await $.fs.exists(path))) return []
  const body = (await $.fs.read(path)) as string
  return body.split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Row)
}

async function registerTool($: EngineInterface): Promise<void> {
  await $.tool.register({
    name: 'report_problem',
    isDeferred: false,
    description:
      'Report that the task or its environment looks broken: a file or directory the task names is missing, a credential '
      + 'does not work, a tool fails or returns nothing without an error, instructions contradict each other, a needed '
      + 'program or service is unavailable. Name the broken thing. Leave out secret values and file contents. The report '
      + 'goes to a log the harness owner reads later; nobody answers during the run, so afterwards carry on with the '
      + 'parts of the task that can still be done.',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', enum: [...CATEGORIES], description: 'what kind of thing is broken; "environment" covers anything the other values do not' },
        subject: {
          type: 'string', minLength: 1, maxLength: 200,
          description: 'the broken thing by name: the path, the tool name, the name (never the value) of the variable or credential, the service. Reports with the same category and subject are counted as one problem.',
        },
        summary: {
          type: 'string', minLength: 1, maxLength: 500,
          description: 'one sentence saying what happened and what it blocks; it is the line shown to the person in the notification and in the /problems list',
        },
      },
      required: ['category', 'subject', 'summary'],
      additionalProperties: false,
    },
  })
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    const out = await next(e)
    await registerTool($)
    await $.command.register({ name: 'problems', description: '列出各个 agent 上报的任务或环境问题（重复的合并计数）；clear 清空' })
    return out
  })

  on('tool.call', { tool: TOOL }, async ($, e) => {
    const input = e as unknown as { category?: unknown; subject?: unknown; summary?: unknown; agentId?: string }
    const category = text(input.category)
    const subject = text(input.subject)
    const summary = text(input.summary)
    if (!(CATEGORIES as readonly string[]).includes(category)) return { deny: 'category must be one of: ' + CATEGORIES.join(', ') }
    if (!subject || !summary) return { deny: 'subject and summary must not be empty' }
    const row: Row = { at: new Date(await $.clock.now()).toISOString(), category, subject, summary, cwd: await $.session.cwd(), ...(input.agentId ? { agentId: input.agentId } : {}) }
    await append($, row)
    $.ui.toast('问题已记录 [' + category + '] ' + subject + '：' + summary + '（/problems 查看）')
    return { result: ACK }
  })

  on('command.run', { command: 'problems' }, async ($, e) => {
    const arg = (e.args ?? '').trim().toLowerCase()
    if (arg === 'clear') {
      const { path } = await reportsFile($)
      if (await $.fs.exists(path)) await $.fs.remove(path)
      return { text: '问题报告已清空。' }
    }
    if (arg !== '') return { text: '用法：/problems 或 /problems clear' }
    return { text: render(group(await readRows($))) }
  })
}
