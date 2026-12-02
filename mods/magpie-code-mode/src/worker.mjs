// Code Mode worker: serves the host over a private Unix socket and runs each
// REPL loop (the main conversation, each subagent) in its own thread
// (loop.mjs). No script runs on this thread, so it always answers: it stops a
// loop's thread when a script runs synchronous code past its deadline or does
// not yield to an abort, and it handles SIGTERM.
import { Worker } from 'node:worker_threads'
import * as fs from 'node:fs'
import * as path from 'node:path'

process.stdout.write(`PID ${process.pid}\n`)

const [sockPath, authToken, uncutDirArg] = process.argv.slice(2)
const uncutDir = uncutDirArg || path.join(path.dirname(sockPath || '/tmp/x'), `magpie-cm-uncut-${process.pid}`)
if (!sockPath || !authToken) {
  console.error('usage: bun worker.mjs <socketPath> <authToken>')
  process.exit(2)
}

// The host spawns this worker directly, so the parent is the Claude Code
// process; once it is gone the worker is reparented and exits.
const parentPid = process.ppid
const IDLE_SHUTDOWN_MS = 4 * 60 * 60 * 1000
const WATCHDOG_INTERVAL_MS = 5_000
// loop.mjs answers a step within one slice (10 s) unless a script holds its thread.
const STEP_REPLY_WAIT_MS = 12_000
// Past a script's deadline, its thread gets this long to answer before it is stopped.
const DEADLINE_GRACE_MS = 2_000
const ABORT_REPLY_WAIT_MS = 1_000
const STATUS_REPLY_WAIT_MS = 2_000

const loopModule = new URL('./loop.mjs', import.meta.url)
/** loopId -> { thread, evalCount, replies: Map<reqId, resolve>, inflight: Map<execId, Promise> } */
const loops = new Map()
/** execId -> { loopId, evalNum, timeoutMs, deadline, notice } for executions not yet reported done. */
const executions = new Map()
/** loopId -> why its thread was stopped, told with the loop's next script. */
const resetNotices = new Map()
const evalCounts = new Map()
let nextReqId = 1
let lastActivityAt = Date.now()

function doneStep(execId, evalNum, error) {
  return {
    status: 'done',
    execId,
    evalNum,
    isError: true,
    output: `<repl-output${evalNum ? ` eval="${evalNum}"` : ''}>\n<error>\n${error}\n</error>\n</repl-output>`,
  }
}

function startLoop(loopId) {
  const thread = new Worker(loopModule, { workerData: { uncutDir } })
  const loop = { thread, replies: new Map(), inflight: new Map(), crash: undefined }
  thread.on('error', (err) => {
    loop.crash = err instanceof Error ? (err.stack || err.message) : String(err)
  })
  thread.on('message', (raw) => {
    const msg = JSON.parse(raw)
    const resolve = loop.replies.get(msg.reqId)
    loop.replies.delete(msg.reqId)
    resolve?.(msg)
  })
  thread.on('exit', (code) => {
    if (loops.get(loopId) !== loop) return
    loops.delete(loopId)
    const why = `its thread exited unexpectedly (code ${code}${loop.crash ? `: ${loop.crash}` : ''})`
    resetNotices.set(loopId, why)
    for (const resolve of loop.replies.values()) resolve({ failure: why })
    loop.replies.clear()
  })
  loops.set(loopId, loop)
  return loop
}

/** Stops a loop's thread; its executions end with `reason`, and its next script is told the context is new. */
function stopLoop(loopId, reason) {
  const loop = loops.get(loopId)
  if (!loop) return
  loops.delete(loopId)
  void loop.thread.terminate()
  if (reason) resetNotices.set(loopId, reason)
  for (const resolve of loop.replies.values()) resolve({ failure: reason || 'loop reset' })
  loop.replies.clear()
}

function ask(loop, msg) {
  const reqId = nextReqId++
  return new Promise((resolve) => {
    loop.replies.set(reqId, resolve)
    loop.thread.postMessage({ ...msg, reqId })
  })
}

const TIMEOUT = Symbol('timeout')
function within(promise, ms) {
  let timer
  return Promise.race([
    promise,
    new Promise(resolve => { timer = setTimeout(() => resolve(TIMEOUT), Math.max(0, ms)) }),
  ]).finally(() => clearTimeout(timer))
}

function finishStep(entry, step) {
  if (step.status !== 'done') return step
  executions.delete(step.execId)
  return entry.notice ? { ...step, output: `${entry.notice}\n${step.output}` } : step
}

/**
 * Sends an eval or resume to the loop's thread, or joins the one still in
 * flight for this execution, and answers within STEP_REPLY_WAIT_MS: a thread
 * busy with synchronous code within its deadline answers `continue`, one
 * past its deadline is stopped.
 */
async function driveStep(loopId, execId, send) {
  const entry = executions.get(execId)
  const loop = loops.get(loopId)
  let pending = loop.inflight.get(execId)
  if (!pending) {
    pending = send(loop)
    loop.inflight.set(execId, pending)
    void pending.then(() => { if (loop.inflight.get(execId) === pending) loop.inflight.delete(execId) })
  }
  const stopAt = entry.deadline + DEADLINE_GRACE_MS
  const reply = await within(pending, Math.min(STEP_REPLY_WAIT_MS, stopAt - Date.now()))
  if (reply !== TIMEOUT) {
    if (reply.failure !== undefined) {
      executions.delete(execId)
      return doneStep(execId, entry.evalNum, reply.failure)
    }
    return finishStep(entry, reply.step)
  }
  if (Date.now() < stopAt) return { status: 'continue', execId }
  const reason = `eval ${entry.evalNum} was still running synchronous code at its ${entry.timeoutMs} ms timeout`
  stopLoop(loopId, reason)
  executions.delete(execId)
  return doneStep(execId, entry.evalNum, `REPL script timed out after ${entry.timeoutMs} ms while running synchronous code; this loop's REPL context was reset.`)
}

async function handleEval(body) {
  const loopId = typeof body.loopId === 'string' && body.loopId ? body.loopId : 'main'
  // The host names an execution so it can abort it before the first answer;
  // one that names none gets an id here and cannot abort it.
  const execId = typeof body.execId === 'string' && body.execId !== '' ? body.execId : `exec_${crypto.randomUUID()}`
  if (executions.has(execId)) throw new Error(`execId ${execId} is already in use`)
  const timeoutMs = typeof body.timeoutMs === 'number' && body.timeoutMs > 0 ? body.timeoutMs : 120_000
  const evalNum = (evalCounts.get(loopId) ?? 0) + 1
  evalCounts.set(loopId, evalNum)
  const reset = resetNotices.get(loopId)
  resetNotices.delete(loopId)
  const entry = {
    loopId,
    evalNum,
    timeoutMs,
    deadline: Date.now() + timeoutMs,
    notice: reset
      ? `⚠ This REPL context is new: ${reset}, so its thread was stopped; variables, functions and timers from earlier scripts in this loop don't exist in it.`
      : undefined,
  }
  executions.set(execId, entry)
  if (!loops.has(loopId)) startLoop(loopId)
  return driveStep(loopId, execId, loop => ask(loop, {
    type: 'eval',
    execId,
    evalNum,
    code: typeof body.code === 'string' ? body.code : '',
    timeoutMs,
    deadline: entry.deadline,
    cwd: body.cwd,
    toolNames: body.toolNames,
  }))
}

function goneExec(execId) {
  return doneStep(execId, undefined, 'Unknown or expired execution ID.')
}

async function handleResume(body) {
  const entry = executions.get(body.execId)
  if (!entry) return goneExec(body.execId)
  if (!loops.has(entry.loopId)) {
    executions.delete(body.execId)
    return doneStep(body.execId, entry.evalNum, 'This loop\'s REPL context was reset while the script ran.')
  }
  return driveStep(entry.loopId, body.execId, loop => ask(loop, {
    type: 'resume',
    execId: body.execId,
    results: Array.isArray(body.results) ? body.results : [],
  }))
}

async function handleAbort(body) {
  const entry = executions.get(body.execId)
  if (!entry) return goneExec(body.execId)
  const loop = loops.get(entry.loopId)
  executions.delete(body.execId)
  if (!loop) return doneStep(body.execId, entry.evalNum, 'REPL script aborted.')
  const reply = await within(ask(loop, { type: 'abort', execId: body.execId }), ABORT_REPLY_WAIT_MS)
  if (reply !== TIMEOUT && reply.failure === undefined) return finishStep(entry, reply.step)
  stopLoop(entry.loopId, `eval ${entry.evalNum} was aborted while running synchronous code`)
  return doneStep(body.execId, entry.evalNum, 'REPL script aborted while running synchronous code; this loop\'s REPL context was reset.')
}

async function handleStatus(loopId) {
  const loop = loops.get(loopId)
  const base = { ok: true, pid: process.pid, loopId, evalCount: evalCounts.get(loopId) ?? 0 }
  if (!loop) return { ...base, globals: [] }
  const reply = await within(ask(loop, { type: 'status' }), STATUS_REPLY_WAIT_MS)
  if (reply === TIMEOUT) return { ...base, globals: null, busy: true }
  if (reply.failure !== undefined) throw new Error(reply.failure)
  return { ...base, globals: reply.globals }
}

function cleanupAndExit(code = 0) {
  for (const loopId of [...loops.keys()]) stopLoop(loopId, '')
  server.stop(true)
  if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath)
  process.exit(code)
}

if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath)

const server = Bun.serve({
  unix: sockPath,
  async fetch(req) {
    lastActivityAt = Date.now()
    if (req.headers.get('authorization') !== `Bearer ${authToken}`) {
      return new Response('Unauthorized', { status: 401 })
    }
    const url = new URL(req.url)
    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        return Response.json({ ok: true, pid: process.pid, loops: loops.size })
      }
      if (req.method === 'POST' && url.pathname === '/eval') {
        return Response.json(await handleEval(await req.json()))
      }
      if (req.method === 'POST' && url.pathname === '/resume') {
        return Response.json(await handleResume(await req.json()))
      }
      if (req.method === 'POST' && url.pathname === '/abort') {
        return Response.json(await handleAbort(await req.json()))
      }
      if (req.method === 'POST' && url.pathname === '/reset') {
        const body = await req.json()
        const loopId = typeof body.loopId === 'string' && body.loopId ? body.loopId : 'main'
        stopLoop(loopId, '')
        evalCounts.delete(loopId)
        for (const [execId, entry] of executions) if (entry.loopId === loopId) executions.delete(execId)
        return Response.json({ ok: true, reset: loopId })
      }
      if (req.method === 'GET' && url.pathname === '/status') {
        return Response.json(await handleStatus(url.searchParams.get('loopId') || 'main'))
      }
      if (req.method === 'POST' && url.pathname === '/shutdown') {
        setTimeout(() => cleanupAndExit(0), 20)
        return Response.json({ ok: true })
      }
      return new Response('Not Found', { status: 404 })
    } catch (err) {
      return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 })
    }
  },
})

fs.chmodSync(sockPath, 0o600)

// Exit once the parent Claude Code is gone or the worker sat idle for hours.
setInterval(() => {
  if (process.ppid !== parentPid || Date.now() - lastActivityAt > IDLE_SHUTDOWN_MS) {
    cleanupAndExit(0)
  }
}, WATCHDOG_INTERVAL_MS).unref()

process.on('SIGINT', () => cleanupAndExit(0))
process.on('SIGTERM', () => cleanupAndExit(0))

process.stdout.write('READY\n')
