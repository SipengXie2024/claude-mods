import type { EngineInterface, PromptComposeSection, Register } from 'claude-code'
import {
  CODE_TOOL,
  CODE_TOOL_INPUT_SCHEMA,
  CODE_TOOL_SHORT,
  DEFAULT_MAGPIE_GATEWAY,
  DEFAULT_TIMEOUT_MS,
  SECTION_ID,
  buildSystemPromptSection,
  buildToolDescription,
  capBashInput,
  clampTimeout,
  isHiddenByCodeMode,
  isMagpieGateway,
  summarizeCodeForUi,
} from '../src/protocol'

// Under claude-magpie only, port Claude Code's Code Mode:
// - Hides fragmented file/shell/search/web/MCP tools via `tool.offer`
//   (while keeping them callable inside JS scripts through `$.agent.call`,
//   as the calling loop's own calls: its permission rules, folder and agentId)
// - Registers `mcp__magpie-code-mode__code` (isDeferred: false) backed by a
//   per-session persistent Bun VM worker over a private Unix domain socket
// - Injects Code Mode instructions and TypeScript declarations via `prompt.compose`
// Native Claude Code sessions are untouched.

interface StoredState {
  defaultEnabled: boolean
  sessions: Record<string, boolean>
}

interface WorkerHandle {
  sockPath: string
  token: string
  state: 'starting' | 'ready' | 'gone'
  /** Read from the worker's first output line; kills it when it stops answering. */
  pid?: number
  stderr: string
  ready: Promise<void>
}

type SupervisorJob =
  | { kind: 'spawn'; handle: WorkerHandle; argv: string[]; settle: (err?: Error) => void }
  | { kind: 'abort'; handle: WorkerHandle; execId: string }
  | { kind: 'kill'; handle: WorkerHandle }

interface WorkerStepResponse {
  status: 'done' | 'need_tools' | 'continue'
  execId?: string
  evalNum?: number
  /** On need_tools: how long the script has left; its calls end by then. */
  remainingMs?: number
  isError?: boolean
  output?: string
  calls?: Array<{
    id: number
    kind: 'tool' | 'fs_exists' | 'search_tools' | 'describe_tool'
    tool?: string
    input?: Record<string, unknown>
    path?: string
    query?: string
    max?: number
    name?: string
  }>
}

interface Runtime {
  gatewayUrl: string
  defaultTimeoutMs: number
  workers: Map<string, WorkerHandle>
  /** Where worker sockets go: $TMPDIR, read at session.start. */
  tmpDir: string
  supervisor: { running: boolean; jobs: SupervisorJob[]; wake?: () => void }
  registeredSessions: Set<string>
  // Per-session result of the history check, for sessions without an explicit
  // /code-mode choice: false = resumed from before Code Mode existed (skip it),
  // true = Code Mode era session (follow the global default).
  sessionDecisions: Map<string, boolean>
  /**
   * Page images of a script's Read of PDF pages, by file and page range. They
   * exist only inside the Read call, so the Read's own `tool.run` hook keeps them.
   */
  pdfPages: Map<string, unknown[][]>
}

/** An image a script's tool call returned, shown to the model after the code call's text. */
interface ImageAttachment {
  label: string
  block: { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
}

// A `tool.run` answer's `content` holds up to 15 images.
const MAX_ATTACHED_IMAGES = 15
const STORE_KEY = 'state'
const MAX_STORED_SESSIONS = 64
// Below the hook's own 10 s budget, which a clock wait counts against.
const WORKER_START_TIMEOUT_MS = 8_000
// The worker answers each eval or resume within about 12 s, whatever the script does.
const WORKER_STEP_TIMEOUT_MS = 30_000
const WORKER_ABORT_TIMEOUT_MS = 10_000

function parseState(raw: unknown): StoredState {
  const state: StoredState = { defaultEnabled: true, sessions: {} }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return state
  const obj = raw as Record<string, unknown>
  if (typeof obj['defaultEnabled'] === 'boolean') state.defaultEnabled = obj['defaultEnabled']
  else if (typeof obj['enabled'] === 'boolean') state.defaultEnabled = obj['enabled']
  const sessions = obj['sessions']
  if (typeof sessions === 'object' && sessions !== null && !Array.isArray(sessions)) {
    for (const [sid, value] of Object.entries(sessions)) {
      if (typeof value === 'boolean') state.sessions[sid] = value
    }
  }
  return state
}

/** Records a session choice as the most recent entry and keeps only the last MAX_STORED_SESSIONS. */
function setSessionChoice(state: StoredState, sid: string, enabled: boolean): void {
  delete state.sessions[sid]
  state.sessions[sid] = enabled
  const sids = Object.keys(state.sessions)
  for (const old of sids.slice(0, Math.max(0, sids.length - MAX_STORED_SESSIONS))) {
    delete state.sessions[old]
  }
}

/** Whether a transcript shows a session resumed from before Code Mode: earlier turns, none using the code tool. */
function isPreCodeModeHistory(messages: readonly unknown[]): boolean {
  let hasAssistantTurn = false
  for (const m of messages) {
    if (typeof m !== 'object' || m === null) continue
    const { role, content } = m as { role?: unknown; content?: unknown }
    if (role === 'assistant') hasAssistantTurn = true
    if (!Array.isArray(content)) continue
    for (const b of content) {
      if (typeof b === 'object' && b !== null
        && (b as { type?: unknown }).type === 'tool_use'
        && (b as { name?: unknown }).name === CODE_TOOL) {
        return false
      }
    }
  }
  // A fresh session's first request carries only the user's prompt; requiring an
  // assistant turn keeps that prompt from being read as resumed history.
  return hasAssistantTurn
}

async function isActive($: EngineInterface, gatewayUrl: string): Promise<boolean> {
  return isMagpieGateway(await $.env.get('ANTHROPIC_BASE_URL'), gatewayUrl)
}

async function loadState($: EngineInterface): Promise<StoredState> {
  return parseState(await $.store.get(STORE_KEY))
}

async function saveState($: EngineInterface, state: StoredState): Promise<void> {
  const entries = Object.entries(state.sessions).slice(-MAX_STORED_SESSIONS)
  await $.store.set(STORE_KEY, {
    defaultEnabled: state.defaultEnabled,
    sessions: Object.fromEntries(entries),
  })
}

async function readMainMessages($: EngineInterface): Promise<unknown[]> {
  try {
    const messages = await $.session.messages({ as: 'api' })
    return Array.isArray(messages) ? messages : []
  } catch {
    // An unreadable transcript is treated as a fresh session.
    return []
  }
}

/**
 * A session resumed from before Code Mode was installed gets the code tool only
 * through `deferred_tools_delta` while `tool.offer` already hides Bash/Read/Edit,
 * so the model calls the hidden tools and fails. Such sessions skip Code Mode
 * until the user runs `/code-mode on` in them. Decided once per session.
 */
async function isCodeModeEraSession($: EngineInterface, rt: Runtime, sid: string): Promise<boolean> {
  const cached = rt.sessionDecisions.get(sid)
  if (cached !== undefined) return cached
  const decision = !isPreCodeModeHistory(await readMainMessages($))
  rt.sessionDecisions.set(sid, decision)
  return decision
}

async function sessionEnabled($: EngineInterface, rt: Runtime, sid: string, state: StoredState): Promise<boolean> {
  if (Object.hasOwn(state.sessions, sid)) return state.sessions[sid]!
  return (await isCodeModeEraSession($, rt, sid)) && state.defaultEnabled
}

const CODE_MODE_SUBAGENT_TYPES: ReadonlySet<string> = new Set([
  'general-purpose',
  'claude',
])

function isCodeModeEligibleSubagent(agentId?: string, subagentType?: string): boolean {
  if (agentId === undefined) return true
  if (subagentType === undefined || subagentType === '') return true
  return CODE_MODE_SUBAGENT_TYPES.has(subagentType)
}

/**
 * Whether this is a claude-telegram Router session (tg-router publishes `gatesMainLoop`): the Router
 * and its workers keep their native and channel tools and get no Code Mode.
 */
async function isRouterSession($: EngineInterface): Promise<boolean> {
  return (await $.state.get({ plugin: 'tg-router', key: 'gatesMainLoop' })).value === true
}

async function isCodeModeEnabled(
  $: EngineInterface,
  rt: Runtime,
  agentId?: string,
  subagentType?: string,
): Promise<boolean> {
  if (!(await isActive($, rt.gatewayUrl))) return false
  if (await isRouterSession($)) return false
  if (!isCodeModeEligibleSubagent(agentId, subagentType)) return false
  return sessionEnabled($, rt, await $.session.id(), await loadState($))
}

/** The worker answered with an error status: it is up, and the request failed. */
class WorkerHttpError extends Error {}

async function workerFetch<T>(
  $: EngineInterface,
  worker: WorkerHandle,
  path: string,
  method: 'GET' | 'POST',
  body?: unknown,
  timeoutMs?: number,
): Promise<T> {
  const res = await $.http.fetch(`http://localhost${path}`, {
    method,
    socketPath: worker.sockPath,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    headers: {
      authorization: `Bearer ${worker.token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  if (!res.ok) {
    throw new WorkerHttpError(`magpie-code-mode worker HTTP ${res.status}: ${res.text.slice(0, 400)}`)
  }
  return JSON.parse(res.text) as T
}

function queueJob(rt: Runtime, job: SupervisorJob): void {
  if (!rt.supervisor.running) {
    throw new Error('Code Mode worker supervisor is not running: session.start has not run for this module.')
  }
  rt.supervisor.jobs.push(job)
  rt.supervisor.wake?.()
}

/**
 * Runs for the module's life from session.start, and spawns, aborts and kills
 * the session's workers: a process spawned in a code call's hook would end
 * when that call's `next.signal` aborts (Esc, a stopped subagent), taking every
 * loop's REPL with it, and that call's own `$` stops answering at the abort.
 */
async function supervise($: EngineInterface, rt: Runtime): Promise<void> {
  const sup = rt.supervisor
  for (;;) {
    const job = sup.jobs.shift()
    if (job === undefined) {
      await new Promise<void>(resolve => { sup.wake = resolve })
      sup.wake = undefined
      continue
    }
    if (job.kind === 'spawn') void runWorker($, job)
    else if (job.kind === 'abort') void abortExec($, job.handle, job.execId)
    else void killWorker($, job.handle)
  }
}

/** Owns one worker process: leaving the loop (a handle marked gone) ends it. */
async function runWorker($: EngineInterface, job: Extract<SupervisorJob, { kind: 'spawn' }>): Promise<void> {
  const { handle } = job
  let stdout = ''
  let failure: string | undefined
  try {
    for await (const chunk of $.process.spawn({ argv: job.argv })) {
      if (handle.state === 'gone') break
      if (chunk.stream === 'stderr') {
        handle.stderr = (handle.stderr + chunk.text).slice(-2000)
        continue
      }
      if (handle.state !== 'starting') continue
      stdout += chunk.text
      const pid = /^PID (\d+)$/m.exec(stdout)
      if (pid && handle.pid === undefined) handle.pid = Number(pid[1])
      if (/^READY$/m.test(stdout)) {
        handle.state = 'ready'
        job.settle()
      }
    }
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err)
  }
  const wasStarting = handle.state === 'starting'
  handle.state = 'gone'
  if (wasStarting) {
    job.settle(new Error(`Code Mode worker exited before it was ready: ${failure ?? (handle.stderr.trim() || 'no output')}`))
  } else if (failure !== undefined) {
    $.ui.log(`magpie-code-mode: worker stream failed: ${failure}`, { to: 'debug' })
  }
}

// An abort or kill has no caller left to answer: its failure goes to the debug log.
async function abortExec($: EngineInterface, worker: WorkerHandle, execId: string): Promise<void> {
  if (worker.state !== 'ready') return
  await workerFetch($, worker, '/abort', 'POST', { execId }, WORKER_ABORT_TIMEOUT_MS).then(
    () => undefined,
    err => $.ui.log(`magpie-code-mode: abort of ${execId} failed: ${String(err)}`, { to: 'debug' }),
  )
}

async function killWorker($: EngineInterface, worker: WorkerHandle): Promise<void> {
  if (worker.pid === undefined) return
  const ran = await $.process.run(['kill', '-KILL', String(worker.pid)])
  if (ran.exitCode !== 0) {
    $.ui.log(`magpie-code-mode: kill ${worker.pid} exited ${ran.exitCode}: ${ran.stderr.trim()}`, { to: 'debug' })
  }
}

/** Marks a worker unusable and has the supervisor kill its process. */
function discardWorker(rt: Runtime, worker: WorkerHandle): void {
  if (worker.state === 'gone') return
  worker.state = 'gone'
  queueJob(rt, { kind: 'kill', handle: worker })
}

async function ensureWorker($: EngineInterface, rt: Runtime, sid: string): Promise<{ worker: WorkerHandle; isFresh: boolean }> {
  const existing = rt.workers.get(sid)
  if (existing?.state === 'ready') return { worker: existing, isFresh: false }
  if (existing?.state === 'starting') {
    await awaitReady($, rt, existing)
    return { worker: existing, isFresh: false }
  }

  const rand = crypto.randomUUID().replaceAll('-', '').slice(0, 12)
  const sockPath = `${rt.tmpDir}/magpie-cm-${sid.slice(0, 8)}-${rand}.sock`
  const token = crypto.randomUUID()
  let settle!: (err?: Error) => void
  const handle: WorkerHandle = {
    sockPath,
    token,
    state: 'starting',
    stderr: '',
    ready: new Promise<void>((resolve, reject) => {
      settle = err => (err ? reject(err) : resolve())
    }),
  }
  rt.workers.set(sid, handle)
  const uncutDir = `${rt.tmpDir}/magpie-cm-uncut-${sid.slice(0, 8)}`
  queueJob(rt, { kind: 'spawn', handle, argv: ['bun', `${$.plugin.root}/src/worker.mjs`, sockPath, token, uncutDir], settle })
  await awaitReady($, rt, handle)
  return { worker: handle, isFresh: existing !== undefined }
}

async function awaitReady($: EngineInterface, rt: Runtime, worker: WorkerHandle): Promise<void> {
  // The timer ends once the worker is ready: a clock wait counts against the hook's own budget.
  const stop = new AbortController()
  const timer = $.clock.sleep(WORKER_START_TIMEOUT_MS, { signal: stop.signal }).then(
    () => false,
    (err: unknown) => {
      if (stop.signal.aborted) return false
      throw err
    },
  )
  const isReady = await Promise.race([worker.ready.then(() => true), timer]).finally(() => stop.abort())
  if (isReady) return
  discardWorker(rt, worker)
  throw new Error(`Code Mode worker did not start within ${WORKER_START_TIMEOUT_MS} ms: ${worker.stderr.trim() || 'no output'}`)
}

async function shutdownWorker($: EngineInterface, rt: Runtime, sid: string): Promise<void> {
  const worker = rt.workers.get(sid)
  rt.workers.delete(sid)
  if (!worker || worker.state !== 'ready') return
  worker.state = 'gone'
  try {
    await workerFetch($, worker, '/shutdown', 'POST', {})
  } catch {
    // Worker may already be gone.
  }
}

/**
 * One eval or resume. A worker that does not answer in time (or at all) is
 * discarded and killed; the next code call starts a new one. An error status
 * comes from a worker that is up and is thrown as it is.
 */
async function stepWorker(
  $: EngineInterface,
  rt: Runtime,
  worker: WorkerHandle,
  path: '/eval' | '/resume',
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<WorkerStepResponse> {
  try {
    return await workerFetch<WorkerStepResponse>($, worker, path, 'POST', body, WORKER_STEP_TIMEOUT_MS)
  } catch (err) {
    if (signal.aborted || err instanceof WorkerHttpError) throw err
    discardWorker(rt, worker)
    throw new Error(`Code Mode worker stopped answering (${err instanceof Error ? err.message : String(err)}); it was stopped, and the next call starts a new one.`)
  }
}

/** Runs one round of a script's host calls; each ends by the script's deadline or when the code call is stopped. */
async function runHostCalls(
  $: EngineInterface,
  calls: NonNullable<WorkerStepResponse['calls']>,
  agentId: string | undefined,
  signal: AbortSignal,
  remainingMs: number,
  context: string[],
  rt: Runtime,
  images: ImageAttachment[],
): Promise<Array<{ id: number; value?: unknown; error?: string }>> {
  const cut = new AbortController()
  const stop = (): void => cut.abort()
  signal.addEventListener('abort', stop)
  if (signal.aborted) cut.abort()
  // The deadline timer ends with this round (or when the code call stops): that rejection is its cancellation.
  const deadline = $.clock.sleep(remainingMs, { signal: cut.signal }).then(stop, () => undefined)
  try {
    const results = await Promise.all(calls.map(c => executeHostCall($, c, agentId, cut.signal, remainingMs, context, rt)))
    // Images follow the order the script made its calls in, whichever finished first.
    return results.map(({ images: shown, ...r }) => {
      if (shown) images.push(...shown)
      return r
    })
  } finally {
    signal.removeEventListener('abort', stop)
    cut.abort()
    await deadline
  }
}

/**
 * Moves the image bytes out of a script's Read result into `images`: the code
 * tool's answer carries them as image blocks after its text, and the script
 * gets a note in their place. A whole PDF has no image to show.
 */
function takeImages(path: string, result: unknown, images: ImageAttachment[]): unknown {
  if (typeof result !== 'object' || result === null) return result
  const r = result as { type?: unknown; file?: Record<string, unknown>; pages?: unknown; firstPage?: unknown }
  const file = r.file ?? {}
  const attach = (data: string, mediaType: string, label: string): string => {
    images.push({ label, block: { type: 'image', source: { type: 'base64', media_type: mediaType, data } } })
    return `[image: shown to you after this code call's output as "${label}"]`
  }
  if (r.type === 'image' && typeof file['base64'] === 'string') {
    const mediaType = typeof file['type'] === 'string' ? file['type'] : 'image/png'
    return { ...r, file: { ...file, base64: attach(file['base64'], mediaType, path) } }
  }
  if (r.type === 'parts' && Array.isArray(r.pages)) {
    const first = typeof r.firstPage === 'number' ? r.firstPage : 1
    const pages = (r.pages as Array<Record<string, unknown>>).map((p, i) =>
      typeof p['base64'] === 'string' && p['base64'] !== ''
        ? { ...p, base64: attach(p['base64'], String(p['mediaType']), `${path}, page ${first + i}`) }
        : p)
    return { ...r, pages }
  }
  if (r.type === 'pdf' && typeof file['base64'] === 'string') {
    return { ...r, file: { ...file, base64: "[PDF bytes not shown: call Read with pages: '1-5' (up to 20 pages) to see its pages as images]" } }
  }
  return result
}

/** Where a script's Read of PDF pages leaves its page images for `executeHostCall` to pick up. */
function pdfPagesKey(input: Record<string, unknown>): string {
  return `${String(input['file_path'])}\u0000${String(input['pages'] ?? '')}`
}

async function executeHostCall(
  $: EngineInterface,
  call: NonNullable<WorkerStepResponse['calls']>[number],
  agentId: string | undefined,
  signal: AbortSignal,
  remainingMs: number,
  context: string[],
  rt: Runtime,
): Promise<{ id: number; value?: unknown; error?: string; images?: ImageAttachment[] }> {
  if (signal.aborted) {
    return { id: call.id, error: 'Not run: the script reached its timeout or the code call was stopped.' }
  }
  try {
    if (call.kind === 'fs_exists') {
      const exists = typeof call.path === 'string' && call.path.length > 0 ? await $.fs.exists(call.path) : false
      return { id: call.id, value: { exists } }
    }

    if (call.kind === 'search_tools') {
      const query = (call.query ?? '').toLowerCase()
      const terms = query.split(/\s+/).filter(Boolean)
      const max = call.max ?? 10
      const listed = await $.tool.list()
      const scored: Array<{ score: number; name: string; about: string; mcp: boolean }> = []
      for (const t of listed) {
        if (t.name === CODE_TOOL) continue
        const hayName = t.name.toLowerCase()
        const hayDesc = (t.description ?? '').toLowerCase()
        let score = 0
        for (const term of terms) {
          if (hayName.includes(term)) score += 3
          else if (hayDesc.includes(term)) score += 1
        }
        if (score > 0) {
          const about = (t.description ?? '').split('\n')[0]?.slice(0, 200) ?? ''
          scored.push({ score, name: t.name, about, mcp: Boolean(t.mcp) })
        }
      }
      scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
      return {
        id: call.id,
        value: scored.slice(0, max).map(({ name, about, mcp }) => ({ name, about, mcp })),
      }
    }

    if (call.kind === 'describe_tool') {
      const name = call.name ?? ''
      const listed = await $.tool.list()
      const found = listed.find(t => t.name === name)
      if (!found) {
        return { id: call.id, value: { error: `No tool named "${name}". Call searchTools("...") to find tools.` } }
      }
      return {
        id: call.id,
        value: { name: found.name, description: found.description ?? '', mcp: Boolean(found.mcp) },
      }
    }

    if (call.kind === 'tool') {
      const toolName = call.tool ?? ''
      if (!toolName || toolName === CODE_TOOL) {
        return { id: call.id, value: { deny: `Cannot invoke ${toolName || 'empty tool'} recursively inside Code Mode.` } }
      }
      const args = (call.input && typeof call.input === 'object' && !Array.isArray(call.input))
        ? call.input
        : {}
      const input = toolName === 'Bash' ? capBashInput(args, remainingMs) : args
      const out = (await $.agent.call(
        { tool: toolName, input, ...(agentId !== undefined ? { agentId } : {}) },
        { signal },
      )) as Record<string, unknown>
      if (Array.isArray(out['context'])) context.push(...(out['context'] as string[]))
      const images: ImageAttachment[] = []
      let result = out['result']
      if (toolName === 'Read') {
        const key = pdfPagesKey(input)
        const pages = rt.pdfPages.get(key)?.shift()
        if (rt.pdfPages.get(key)?.length === 0) rt.pdfPages.delete(key)
        if (pages !== undefined && typeof result === 'object' && result !== null) result = { ...result, pages }
        result = takeImages(String(input['file_path']), result, images)
      }
      return {
        id: call.id,
        images,
        value: {
          ...(out['deny'] !== undefined ? { deny: out['deny'] } : {}),
          ...(out['isError'] === true ? { isError: true } : {}),
          ...(out['text'] !== undefined ? { text: out['text'] } : {}),
          ...(result !== undefined ? { result } : {}),
        },
      }
    }

    return { id: call.id, error: `Unknown host call kind: ${String(call.kind)}` }
  } catch (err) {
    if (signal.aborted) {
      return { id: call.id, error: 'Stopped: the script reached its timeout or the code call was stopped.' }
    }
    return { id: call.id, error: err instanceof Error ? err.message : String(err) }
  }
}

async function runCodeCall(
  $: EngineInterface,
  rt: Runtime,
  code: string,
  timeoutMs: number,
  agentId: string | undefined,
  signal: AbortSignal,
): Promise<{ output: string; context: string[]; images: ImageAttachment[] }> {
  const sid = await $.session.id()
  const loopId = agentId ?? 'main'
  const cwd = await $.session.cwd()
  const listedTools = await $.tool.list()
  const toolNames = listedTools.map(t => t.name).filter(n => n !== CODE_TOOL)

  const { worker, isFresh } = await ensureWorker($, rt, sid)
  const freshNotice = isFresh
    ? '⚠ This REPL context is new: variables, functions and timers from earlier scripts in this conversation don\'t exist in it.\n'
    : ''

  const execId = crypto.randomUUID()
  const abort = (): void => queueJob(rt, { kind: 'abort', handle: worker, execId })
  signal.addEventListener('abort', abort)
  try {
    const context: string[] = []
    const images: ImageAttachment[] = []
    let step = await stepWorker($, rt, worker, '/eval', { loopId, execId, code, timeoutMs, cwd, toolNames }, signal)
    while (step.status !== 'done') {
      const calls = step.status === 'need_tools' && Array.isArray(step.calls) ? step.calls : []
      const results = calls.length > 0
        ? await runHostCalls($, calls, agentId, signal, step.remainingMs ?? 0, context, rt, images)
        : []
      step = await stepWorker($, rt, worker, '/resume', { execId, results }, signal)
    }
    const shown = images.slice(0, MAX_ATTACHED_IMAGES)
    const left = images.slice(MAX_ATTACHED_IMAGES).map(img => img.label)
    const list = shown.length > 0
      ? `\n<images>\nThe images below, in this order:\n${shown.map((img, i) => `${i + 1}. ${img.label}`).join('\n')}${
        left.length > 0 ? `\nNot shown (a code call shows at most ${MAX_ATTACHED_IMAGES} images; read these in another call): ${left.join('; ')}` : ''
      }\n</images>`
      : ''
    return {
      output: `${freshNotice}${step.output ?? '<repl-output><result>undefined</result></repl-output>'}${list}`,
      context,
      images: shown,
    }
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

declare module 'claude-code' {
  interface PluginState {
    'tg-router': { gatesMainLoop: boolean }
  }
}

export const register: Register = (on, options) => {
  const rt: Runtime = {
    gatewayUrl: typeof options?.gatewayUrl === 'string' && options.gatewayUrl.trim() !== ''
      ? options.gatewayUrl.trim()
      : DEFAULT_MAGPIE_GATEWAY,
    defaultTimeoutMs: clampTimeout(options?.defaultTimeoutMs, DEFAULT_TIMEOUT_MS),
    workers: new Map(),
    tmpDir: '/tmp',
    supervisor: { running: false, jobs: [] },
    registeredSessions: new Set(),
    sessionDecisions: new Map(),
    pdfPages: new Map(),
  }

  on('session.start', async ($, e, next) => {
    const res = await next(e)
    if (await isActive($, rt.gatewayUrl)) {
      rt.tmpDir = ((await $.env.get('TMPDIR')) || '/tmp').replace(/\/+$/, '')
      if (!rt.supervisor.running) {
        rt.supervisor.running = true
        void supervise($, rt)
      }
      const sid = await $.session.id()
      if (!rt.registeredSessions.has(sid)) {
        rt.registeredSessions.add(sid)
        await $.tool.register({
          name: CODE_TOOL_SHORT,
          description: buildToolDescription(),
          inputSchema: CODE_TOOL_INPUT_SCHEMA as unknown as Record<string, unknown>,
          isDeferred: false,
        })
        await $.command.register({
          name: 'code-mode',
          description: 'Magpie Code Mode 开关与状态：status | on | off | reset（on/off 加 --global 改全局默认）',
        })
      }
    }
    return res
  }).catch(($, e, next) => next(e))

  on('tool.offer', async ($, e, next) => {
    if (!(await isActive($, rt.gatewayUrl))) return next(e)
    const enabled = await isCodeModeEnabled($, rt, e.agentId, e.subagentType)
    if (e.tool === CODE_TOOL) {
      return { isOffered: enabled, ...(e.for === 'list' ? { breakPromptCache: true } : {}) }
    }
    if (enabled && isHiddenByCodeMode(e.tool)) {
      return { isOffered: false, ...(e.for === 'list' ? { breakPromptCache: true } : {}) }
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('prompt.compose', async ($, e, next) => {
    const out = await next(e)
    if (!(await isActive($, rt.gatewayUrl))) return out
    if (!(await sessionEnabled($, rt, await $.session.id(), await loadState($)))) return out
    if (!e.tools.includes(CODE_TOOL)) return out
    if (out.sections.some(s => s.id === SECTION_ID)) return out
    const listed = await $.tool.list()
    const available = listed.map(t => t.name).filter(n => n !== CODE_TOOL)
    const hidden = available.filter(isHiddenByCodeMode)
    const section: PromptComposeSection = {
      id: SECTION_ID,
      text: buildSystemPromptSection(hidden, available),
      scope: 'session',
    }
    return { sections: [...out.sections, section] }
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: CODE_TOOL }, async ($, e, next) => {
    if (!(await isCodeModeEnabled($, rt, e.agentId))) {
      return { deny: 'Code Mode is currently disabled (/code-mode on to re-enable).' }
    }
    const raw = e as unknown as { code?: unknown }
    if (typeof raw.code !== 'string' || raw.code.trim() === '') {
      return { deny: 'code parameter must be a non-empty JavaScript string.' }
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // Each tool a script calls is checked on its own, so the code call itself is
  // not put to the person; a deny rule on it still holds.
  on('tool.check', { tool: CODE_TOOL }, async ($, e, next) => {
    const verdict = await next(e)
    return verdict.decision === 'ask'
      ? { decision: 'allow', reason: 'Code Mode checks each tool call its script makes.' }
      : verdict
  }).catch(($, e, next) => next(e))

  on('tool.run', { tool: 'Read' }, async ($, e, next) => {
    const out = await next(e)
    if (next.origin.plugin !== $.plugin.name) return out
    const r = out.result as { type?: unknown; pages?: unknown } | undefined
    if (r?.type === 'parts' && Array.isArray(r.pages)) {
      const key = pdfPagesKey(e as unknown as Record<string, unknown>)
      rt.pdfPages.set(key, [...(rt.pdfPages.get(key) ?? []), r.pages])
    }
    return out
  }).catch(($, e, next) => next(e))

  // Answered at `tool.run`, the one site whose answer may carry image blocks.
  on('tool.run', { tool: CODE_TOOL }, async ($, e, next) => {
    const raw = e as unknown as { code: string; timeoutMs?: unknown }
    const timeoutMs = clampTimeout(raw.timeoutMs, rt.defaultTimeoutMs)
    const { output, context, images } = await runCodeCall($, rt, raw.code, timeoutMs, e.agentId, next.signal)
    return {
      result: output,
      ...(images.length > 0 ? { content: [{ type: 'text' as const, text: output }, ...images.map(i => i.block)] } : {}),
      ...(context.length > 0 ? { context } : {}),
    }
  }).catch(($, e, next) => {
    const msg = next.error?.message ?? next.error?.kind ?? 'execution error'
    $.ui.log(`magpie-code-mode: ${msg}`, { to: 'debug' })
    return { result: `<repl-output>\n<error>\n${msg}\n</error>\n</repl-output>` }
  })

  on('ui.render', { component: 'ToolUse', props: { tool: CODE_TOOL } }, async ($, e, next) => {
    if (e.props.isExpanded) return next(e)
    const inp = (e.props.input ?? {}) as { description?: unknown; code?: unknown }
    const label = typeof inp.description === 'string' && inp.description.trim() !== ''
      ? inp.description.trim()
      : typeof inp.code === 'string'
        ? summarizeCodeForUi(inp.code)
        : ''
    return next({
      ...e,
      props: {
        ...e.props,
        input: label ? { summary: label } : {},
      },
    })
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'code-mode' }, async ($, e, next) => {
    if (!(await isActive($, rt.gatewayUrl))) return next(e)
    const words = (e.args ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean)
    const isGlobal = words.includes('--global')
    const arg = words.filter(w => w !== '--global').join(' ')
    const sid = await $.session.id()
    const st = await loadState($)

    if (arg === 'off' || arg === 'disable' || arg === 'on' || arg === 'enable') {
      const enabled = arg === 'on' || arg === 'enable'
      setSessionChoice(st, sid, enabled)
      if (isGlobal) st.defaultEnabled = enabled
      await saveState($, st)
      rt.sessionDecisions.delete(sid)
      if (!enabled) await shutdownWorker($, rt, sid)
      $.ui.invalidate('tool.offer')
      const scope = isGlobal ? '当前会话与全局默认' : '当前会话（其他会话不受影响；加 --global 改全局默认）'
      return {
        text: enabled
          ? `已开启：${scope}。下一轮起仅暴露持久 JS REPL 工具，隐藏零散文件/终端/搜索/MCP 工具。`
          : `已关闭：${scope}。原生文件/终端/搜索工具将在下一轮恢复；/code-mode on 可重新开启。`,
      }
    }

    if (arg === 'reset') {
      const worker = rt.workers.get(sid)
      if (worker && worker.state === 'ready') {
        await workerFetch($, worker, '/reset', 'POST', { loopId: 'main' })
        return { text: '已重置当前会话主线程的 Code Mode JS 上下文（所有已定义变量已清空）。' }
      }
      return { text: '当前会话尚未启动 Code Mode 工作进程，无需重置。' }
    }

    const worker = rt.workers.get(sid)
    let workerInfo = '未启动（首次调用时按需启动）'
    if (worker && worker.state === 'ready') {
      try {
        const ws = await workerFetch<{ evalCount: number; globals: string[] | null; pid: number }>(
          $,
          worker,
          '/status?loopId=main',
          'GET',
        )
        const globals = ws.globals === null
          ? '读不到（脚本正在运行同步代码）'
          : ws.globals.length > 0 ? ws.globals.join(', ') : '无'
        workerInfo = `运行中 (pid=${ws.pid}, 已执行 ${ws.evalCount} 次, 变量=${globals})`
      } catch {
        workerInfo = '不可达（下次调用将自动重启）'
      }
    }
    const current = await sessionEnabled($, rt, sid, st)
    const source = Object.hasOwn(st.sessions, sid)
      ? '本会话的 /code-mode 设置'
      : rt.sessionDecisions.get(sid) === false
        ? '自动跳过：恢复的会话创建于安装 Code Mode 之前，/code-mode on 可强制开启'
        : '跟随全局默认'
    return {
      text: [
        `当前会话: ${current ? '已开启' : '已关闭'}（${source}）`,
        `全局默认: ${st.defaultEnabled ? '已开启' : '已关闭'}`,
        `工具名: ${CODE_TOOL}`,
        `默认超时: ${rt.defaultTimeoutMs} ms`,
        `工作进程: ${workerInfo}`,
        '用法: /code-mode status | on | off | reset（加 --global 改全局默认）',
      ].join('\n'),
    }
  }).catch(($, e, next) => next(e))

  on('session.end', async ($, e, next) => {
    rt.registeredSessions.delete(e.sessionId)
    rt.sessionDecisions.delete(e.sessionId)
    await shutdownWorker($, rt, e.sessionId)
    return next(e)
  }).catch(($, e, next) => next(e))
}
