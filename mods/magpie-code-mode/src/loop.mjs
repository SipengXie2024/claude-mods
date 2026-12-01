// One REPL loop (the main conversation or one subagent) in its own thread.
// worker.mjs owns the socket and can terminate this thread, so a script that
// never yields (a synchronous loop after an await) costs only this loop's
// variables, never the other loops or the worker.
import { parentPort } from 'node:worker_threads'
import * as vm from 'node:vm'
import * as path from 'node:path'
import { inspect } from 'node:util'
import * as acorn from 'acorn'
import { exit1IsNormal, posixQuote, wrapCommand } from './shell.mjs'

const OUTPUT_CHAR_CAP = 30_000
const CONSOLE_RING_MAX = 1000
const SLICE_WAIT_MS = 10_000

const BUILTIN_TOOL_NAMES = new Set([
  'Bash',
  'Read',
  'Write',
  'Edit',
  'Glob',
  'Grep',
  'NotebookEdit',
  'WebFetch',
  'WebSearch',
  'Agent',
  'Skill',
])

function truncateMiddle(text, cap = OUTPUT_CHAR_CAP) {
  if (typeof text !== 'string' || text.length <= cap) return text
  const half = Math.floor((cap - 80) / 2)
  const dropped = text.length - half * 2
  return `${text.slice(0, half)}\n… [${dropped.toLocaleString('en-US')} chars omitted] …\n${text.slice(-half)}`
}

function formatValue(val) {
  if (typeof val === 'string') return truncateMiddle(val)
  if (val === undefined) return 'undefined'
  if (val === null || typeof val === 'number' || typeof val === 'boolean') return String(val)
  try {
    return truncateMiddle(
      inspect(val, {
        depth: 6,
        maxArrayLength: 100,
        maxStringLength: 10_000,
        breakLength: 100,
        colors: false,
      }),
    )
  } catch {
    return truncateMiddle(String(val))
  }
}

function isPlainObject(v, vmObjectProto) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === null || proto === Object.prototype || (vmObjectProto !== undefined && proto === vmObjectProto)
}

function isThenable(v) {
  return v !== null && (typeof v === 'object' || typeof v === 'function') && typeof v.then === 'function'
}

// Collect bound identifier names from any JS binding pattern, optionally rewriting
// leaf identifiers to unique temp names so destructuring never shadows globals.
function rewritePattern(node, source, tempCounter, bindings) {
  switch (node.type) {
    case 'Identifier': {
      const tmp = `__cm_b${tempCounter.n++}`
      bindings.push([node.name, tmp])
      return tmp
    }
    case 'AssignmentPattern': {
      const left = rewritePattern(node.left, source, tempCounter, bindings)
      const right = source.slice(node.right.start, node.right.end)
      return `${left} = ${right}`
    }
    case 'RestElement': {
      return `...${rewritePattern(node.argument, source, tempCounter, bindings)}`
    }
    case 'ArrayPattern': {
      const parts = node.elements.map(el => (el ? rewritePattern(el, source, tempCounter, bindings) : ''))
      return `[${parts.join(', ')}]`
    }
    case 'ObjectPattern': {
      const parts = node.properties.map(prop => {
        if (prop.type === 'RestElement') {
          return `...${rewritePattern(prop.argument, source, tempCounter, bindings)}`
        }
        const keySrc = source.slice(prop.key.start, prop.key.end)
        const keyOut = prop.computed ? `[${keySrc}]` : keySrc
        const valOut = rewritePattern(prop.value, source, tempCounter, bindings)
        return `${keyOut}: ${valOut}`
      })
      return `{ ${parts.join(', ')} }`
    }
    default:
      return source.slice(node.start, node.end)
  }
}

/**
 * Transform user script into an async IIFE body that:
 * - Persists top-level const/let/var/function/class declarations onto globalThis
 *   (without creating shadowed local variables that would desync closures across calls)
 * - Hoists top-level function declarations
 * - Returns the value of the final ExpressionStatement (unless an explicit return is used)
 */
export function transformScript(code) {
  const ast = acorn.parse(code, {
    ecmaVersion: 'latest',
    sourceType: 'script',
    allowAwaitOutsideFunction: true,
    allowReturnOutsideFunction: true,
    locations: true,
  })

  const tempCounter = { n: 0 }
  const hoisted = []
  const bodyParts = []
  const stmts = ast.body

  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i]
    const isLast = i === stmts.length - 1
    const raw = code.slice(stmt.start, stmt.end)

    if (stmt.type === 'FunctionDeclaration' && stmt.id) {
      const name = stmt.id.name
      hoisted.push(`globalThis[${JSON.stringify(name)}] = (${raw});`)
      continue
    }

    if (stmt.type === 'ClassDeclaration' && stmt.id) {
      const name = stmt.id.name
      bodyParts.push(`globalThis[${JSON.stringify(name)}] = (${raw});`)
      continue
    }

    if (stmt.type === 'VariableDeclaration') {
      const pieces = []
      for (const decl of stmt.declarations) {
        if (decl.id.type === 'Identifier') {
          const name = decl.id.name
          if (decl.init) {
            const initSrc = code.slice(decl.init.start, decl.init.end)
            pieces.push(`globalThis[${JSON.stringify(name)}] = (${initSrc});`)
          } else {
            pieces.push(`if (!(${JSON.stringify(name)} in globalThis)) globalThis[${JSON.stringify(name)}] = undefined;`)
          }
        } else {
          const bindings = []
          const patSrc = rewritePattern(decl.id, code, tempCounter, bindings)
          const initSrc = decl.init ? code.slice(decl.init.start, decl.init.end) : 'undefined'
          const assigns = bindings.map(([orig, tmp]) => `globalThis[${JSON.stringify(orig)}] = ${tmp};`).join(' ')
          pieces.push(`{ const ${patSrc} = (${initSrc}); ${assigns} }`)
        }
      }
      bodyParts.push(pieces.join('\n'))
      continue
    }

    if (isLast && stmt.type === 'ExpressionStatement') {
      const exprSrc = code.slice(stmt.expression.start, stmt.expression.end)
      bodyParts.push(`return (${exprSrc});`)
      continue
    }

    bodyParts.push(raw)
  }

  return [
    '(async () => {',
    ...hoisted,
    ...bodyParts,
    '})()',
  ].join('\n')
}

function makeConsoleRing() {
  const lines = []
  let dropped = 0
  const push = (level, args) => {
    const text = args.map(a => (typeof a === 'string' ? a : formatValue(a))).join(' ')
    const entry = level === 'log' ? text : `[${level}] ${text}`
    for (const l of entry.split('\n')) {
      if (lines.length >= CONSOLE_RING_MAX) {
        lines.shift()
        dropped += 1
      }
      lines.push(l)
    }
  }
  return {
    log: (...a) => push('log', a),
    info: (...a) => push('info', a),
    debug: (...a) => push('debug', a),
    warn: (...a) => push('warn', a),
    error: (...a) => push('error', a),
    tail: (n = 20) => lines.slice(-Math.max(0, Number(n) || 0)).join('\n'),
    buffer: () => lines.join('\n'),
    dropped: () => dropped,
  }
}

function parseBashExitCode(text) {
  if (typeof text !== 'string') return 1
  const m = /(?:^|\n)Exit code\s+(-?\d+)/i.exec(text)
  return m ? Number(m[1]) : 1
}

function stripExitCodeLine(text) {
  if (typeof text !== 'string') return ''
  return text.replace(/(?:^|\n)Exit code\s+-?\d+\s*/i, '').trimStart()
}

function makeShellError(out) {
  const err = new Error(
    out.error
      ? out.error
      : `Command failed with exit code ${out.exitCode}: ${(out.stderr || out.stdout || '').slice(0, 400)}`,
  )
  err.name = 'ShellError'
  err.stdout = out.stdout
  err.stderr = out.stderr
  err.exitCode = out.exitCode
  err.output = out.output
  err.truncated = out.truncated
  return err
}

function createLoopContext() {
  const consoleRing = makeConsoleRing()
  let activeExec = null
  let currentCwd = process.cwd()
  let knownToolNames = new Set()

  const requestHost = (kind, payload) => {
    const exec = activeExec
    if (!exec || exec.done) {
      return Promise.reject(new Error('REPL script has already finished; await all operations before returning.'))
    }
    const id = ++exec.nextCallId
    return new Promise((resolve, reject) => {
      exec.resolvers.set(id, { resolve, reject, name: payload.tool ?? kind })
      exec.pendingCalls.push({ id, kind, ...payload })
      exec.notify?.()
    })
  }

  const resolveFilePath = (p) => {
    const s = String(p)
    return path.isAbsolute(s) ? s : path.resolve(currentCwd, s)
  }

  const invokeTool = async (toolName, input = {}) => {
    const res = await requestHost('tool', { tool: toolName, input })
    if (res.deny) {
      throw new Error(`${toolName} denied: ${res.deny}`)
    }
    if (res.isError) {
      if (toolName.startsWith('mcp__')) {
        throw new Error(res.text || `${toolName} failed`)
      }
      return { error: res.text || `${toolName} failed`, ...(res.result && typeof res.result === 'object' ? res.result : {}) }
    }
    if (toolName.startsWith('mcp__')) {
      if (typeof res.text === 'string') {
        try {
          return JSON.parse(res.text)
        } catch {
          return res.text
        }
      }
      return res.result ?? res.text ?? null
    }
    if (res.result !== undefined) return res.result
    return res.text !== undefined ? { text: res.text } : {}
  }

  const readWholeFile = async (filePath) => {
    const abs = resolveFilePath(filePath)
    let offset = 1
    const chunks = []
    let totalBytes = 0
    const MAX_BYTES = 16 * 1024 * 1024
    while (totalBytes < MAX_BYTES) {
      const res = await requestHost('tool', {
        tool: 'Read',
        input: { file_path: abs, offset, limit: 2000 },
      })
      if (res.deny) throw new Error(`Read denied: ${res.deny}`)
      if (res.isError) throw new Error(res.text || `Failed to read ${filePath}`)
      const fileObj = res.result && typeof res.result === 'object' ? res.result.file : undefined
      if (fileObj && typeof fileObj.content === 'string') {
        chunks.push(fileObj.content)
        totalBytes += fileObj.content.length
        const startLine = typeof fileObj.startLine === 'number' ? fileObj.startLine : offset
        const numLines = typeof fileObj.numLines === 'number' ? fileObj.numLines : 0
        const totalLines = typeof fileObj.totalLines === 'number' ? fileObj.totalLines : startLine + numLines - 1
        if (numLines <= 0 || startLine + numLines - 1 >= totalLines) break
        offset = startLine + numLines
      } else {
        chunks.push(typeof res.text === 'string' ? res.text : '')
        break
      }
    }
    return chunks.join('\n')
  }

  const readSliceFile = async (filePath, offset, limit) => {
    const abs = resolveFilePath(filePath)
    const input = { file_path: abs }
    if (offset !== undefined) input.offset = Number(offset)
    if (limit !== undefined) input.limit = Number(limit)
    const res = await requestHost('tool', { tool: 'Read', input })
    if (res.deny) throw new Error(`Read denied: ${res.deny}`)
    if (res.isError) throw new Error(res.text || `Failed to read ${filePath}`)
    const fileObj = res.result && typeof res.result === 'object' ? res.result.file : undefined
    if (fileObj && typeof fileObj.content === 'string') return fileObj.content
    return typeof res.text === 'string' ? res.text : ''
  }

  const runShell = (cmd, opts) => {
    const cfg = {
      cmd,
      throws: true,
      quiet: false,
      timeoutMs: opts?.timeoutMs,
      cwd: undefined,
      env: undefined,
    }

    let startedPromise = null
    const start = () => {
      if (startedPromise) return startedPromise
      startedPromise = (async () => {
        const fullCmd = wrapCommand(cfg.cmd, {
          cwd: cfg.cwd ? resolveFilePath(cfg.cwd) : undefined,
          env: cfg.env,
        })
        const input = { command: fullCmd }
        if (typeof cfg.timeoutMs === 'number' && Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs > 0) {
          input.timeout = Math.min(600_000, Math.floor(cfg.timeoutMs))
        }

        const res = await requestHost('tool', { tool: 'Bash', input })
        if (res.deny) {
          const out = {
            stdout: '',
            stderr: res.deny,
            exitCode: 1,
            output: `[error] ${res.deny}`,
            truncated: false,
            error: res.deny,
            text: () => '',
            lines: () => [''],
            json: () => { throw new Error(res.deny) },
          }
          if (cfg.throws) throw makeShellError(out)
          return out
        }

        const r = res.result && typeof res.result === 'object' ? res.result : {}
        let stdout = typeof r.stdout === 'string' ? r.stdout : ''
        let stderr = typeof r.stderr === 'string' ? r.stderr : ''
        let exitCode = 0
        let note
        let error

        if (!res.isError && typeof r.returnCodeInterpretation === 'string') {
          // Claude Code's Bash reads exit 1 of a line ending in grep, rg, find, diff,
          // test, `[`, git diff or git grep as no error, and names it here alone.
          exitCode = 1
          note = r.returnCodeInterpretation
        } else if (res.isError) {
          exitCode = parseBashExitCode(res.text)
          if (!stdout && !stderr && typeof res.text === 'string') {
            stdout = stripExitCodeLine(res.text)
          }
          if (exitCode === 1 && exit1IsNormal(cfg.cmd)) {
            note = 'exit 1 treated as normal command outcome'
          } else {
            error = res.text || `Command failed with exit code ${exitCode}`
          }
        }

        const merged = stderr ? (stdout ? `${stdout}\n${stderr}` : stderr) : stdout
        const out = {
          stdout,
          stderr,
          exitCode,
          output: merged,
          truncated: Boolean(r.rawOutputPath),
          whole: !r.rawOutputPath,
          ...(r.rawOutputPath ? { file: r.rawOutputPath } : {}),
          ...(r.backgroundTaskId ? { running: { taskId: r.backgroundTaskId, outputPath: r.backgroundOutputPath || '' } } : {}),
          ...(note ? { note } : {}),
          ...(error ? { error } : {}),
          text() { return stdout },
          lines() { return stdout.split('\n') },
          json() { return JSON.parse(stdout) },
        }

        if (exitCode !== 0 && !note && cfg.throws) {
          throw makeShellError(out)
        }
        return out
      })()
      return startedPromise
    }

    // Queue start on next microtask so synchronous method chaining (.nothrow().cwd(...)) applies first.
    queueMicrotask(() => { void start() })

    const shellPromise = {
      then(onFulfilled, onRejected) {
        return start().then(onFulfilled, onRejected)
      },
      catch(onRejected) {
        return start().catch(onRejected)
      },
      finally(onFinally) {
        return start().finally(onFinally)
      },
      nothrow() { cfg.throws = false; return shellPromise },
      throws(on) { cfg.throws = Boolean(on); return shellPromise },
      quiet() { cfg.quiet = true; return shellPromise },
      timeout(ms) { cfg.timeoutMs = Number(ms); return shellPromise },
      cwd(dir) { cfg.cwd = String(dir); return shellPromise },
      env(vars) { cfg.env = { ...(cfg.env || {}), ...vars }; return shellPromise },
      text() { return start().then(o => o.stdout) },
      lines() { return start().then(o => o.stdout.split('\n')) },
      json() { return start().then(o => JSON.parse(o.stdout)) },
    }
    return shellPromise
  }

  function $(first, ...values) {
    if (Array.isArray(first) && Array.isArray(first.raw)) {
      let cmd = ''
      for (let i = 0; i < first.length; i++) {
        cmd += first[i]
        if (i < values.length) {
          const v = values[i]
          if (v !== null && typeof v === 'object' && typeof v.raw === 'string') {
            cmd += v.raw
          } else if (Array.isArray(v)) {
            cmd += v.map(item => posixQuote(item)).join(' ')
          } else {
            cmd += posixQuote(v)
          }
        }
      }
      return runShell(cmd)
    }
    const timeoutMs = typeof values[0] === 'number' ? values[0] : undefined
    return runShell(String(first), { timeoutMs })
  }
  $.escape = posixQuote
  $.ShellError = function ShellError(out) { return makeShellError(out) }

  function file(filePath) {
    const p = String(filePath)
    return Object.freeze({
      name: p,
      text: () => readWholeFile(p),
      json: async () => JSON.parse(await readWholeFile(p)),
      lines: async () => (await readWholeFile(p)).split('\n'),
      exists: async () => {
        const res = await requestHost('fs_exists', { path: resolveFilePath(p) })
        return Boolean(res.exists)
      },
      slice: (offset, limit) => readSliceFile(p, offset, limit),
    })
  }

  const countMatches = (hay, needle) => {
    if (!needle) return 0
    let n = 0
    let at = hay.indexOf(needle)
    while (at !== -1) {
      n += 1
      at = hay.indexOf(needle, at + needle.length)
    }
    return n
  }

  async function edit(filePath, a, b, c) {
    const abs = resolveFilePath(filePath)
    const fail = (soft, message, replacements = 0) => {
      if (soft) return { ok: false, replacements, error: message }
      throw new Error(message)
    }
    if (Array.isArray(a)) {
      const opts = b && typeof b === 'object' ? b : {}
      const all = opts.all === true
      const soft = opts.soft === true
      let text
      try {
        text = await readWholeFile(abs)
      } catch (err) {
        return fail(soft, `edit: ${filePath}: ${err.message}`)
      }
      const pairs = []
      for (let i = 0; i < a.length; i++) {
        const pair = a[i]
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') {
          return fail(soft, `edit ${i + 1}: must be [oldString, newString]`)
        }
        const [oldStr, newStr] = pair
        if (oldStr.length === 0) return fail(soft, `edit ${i + 1}: old text is empty; file untouched`)
        if (oldStr === newStr) {
          pairs.push([oldStr, newStr, 0])
          continue
        }
        const m = countMatches(text, oldStr)
        if (m === 0) return fail(soft, `edit ${i + 1}: text not found in ${filePath}; file untouched`)
        if (m > 1 && !all) return fail(soft, `edit ${i + 1}: found ${m} matches in ${filePath}; pass {all: true} or more context`)
        text = all ? text.split(oldStr).join(newStr) : text.replace(oldStr, () => newStr)
        pairs.push([oldStr, newStr, m])
      }
      let total = 0
      for (let i = 0; i < pairs.length; i++) {
        const [oldStr, newStr, m] = pairs[i]
        if (m === 0) continue
        const res = await requestHost('tool', {
          tool: 'Edit',
          input: { file_path: abs, old_string: oldStr, new_string: newStr, replace_all: all },
        })
        if (res.deny || res.isError) {
          return fail(soft, res.deny || res.text || `edit ${i + 1} failed`, total)
        }
        total += m
      }
      return { ok: true, replacements: total }
    }

    const opts = c && typeof c === 'object' ? c : {}
    const all = opts.all === true
    const soft = opts.soft === true
    if (typeof a !== 'string' || typeof b !== 'string') {
      return fail(soft, 'edit: old and new text must be strings')
    }
    if (a === b) return { ok: true, replacements: 0 }
    const res = await requestHost('tool', {
      tool: 'Edit',
      input: { file_path: abs, old_string: a, new_string: b, replace_all: all },
    })
    if (res.deny || res.isError) {
      return fail(soft, res.deny || res.text || 'edit failed')
    }
    return { ok: true, replacements: all ? -1 : 1 }
  }

  async function write(filePath, content) {
    if (typeof filePath !== 'string' || typeof content !== 'string') {
      throw new Error('write: path and content must be strings')
    }
    const abs = resolveFilePath(filePath)
    const res = await requestHost('tool', {
      tool: 'Write',
      input: { file_path: abs, content },
    })
    if (res.deny) throw new Error(`Write denied: ${res.deny}`)
    if (res.isError) throw new Error(res.text || `Write failed for ${filePath}`)
    return Buffer.byteLength(content, 'utf8')
  }

  function preview(value, n = 200) {
    const cap = Math.max(20, Number(n) || 200)
    if (value && typeof value === 'object' && typeof value.stdout === 'string' && 'exitCode' in value) {
      const prefix = value.file ? `[saved to ${value.file}, ${value.stdout.length} chars shown]\n` : ''
      const body = value.stdout
      if (body.length <= cap) return `${prefix}${body}`
      return `${prefix}${body.slice(0, cap)}… [+${body.length - cap} chars]`
    }
    const str = typeof value === 'string' ? value : formatValue(value)
    if (str.length <= cap) return str
    return `${str.slice(0, cap)}… [+${str.length - cap} chars]`
  }

  function log(...args) {
    if (!activeExec) return
    const line = args.map(a => (typeof a === 'string' ? a : formatValue(a))).join(' ')
    activeExec.logs.push(truncateMiddle(line))
  }

  // A sleep waits in this thread: the host is asked only for tool calls. A
  // script's timers end when its body settles, so a sleep nothing awaits any
  // more (the loser of a Promise.race timeout) does not hold the script.
  function sleep(ms) {
    const duration = Math.max(0, Math.min(600_000, Number(ms) || 0))
    return new Promise(resolve => { setTimeoutSandboxed(() => resolve(undefined), duration) })
  }

  function searchTools(query, max = 10) {
    if (typeof query !== 'string' || query.trim() === '') {
      return Promise.resolve({ error: 'searchTools: query must be a non-empty string' })
    }
    return requestHost('search_tools', { query: query.trim(), max: Math.max(1, Math.min(50, Number(max) || 10)) })
  }

  function describeTool(name) {
    if (typeof name !== 'string' || name.trim() === '') {
      return Promise.resolve({ error: 'describeTool: name must be a non-empty string' })
    }
    return requestHost('describe_tool', { name: name.trim() })
  }

  const setTimeoutSandboxed = (fn, ms) => {
    const exec = activeExec
    const id = setTimeout(() => {
      exec?.timerIds.delete(id)
      try {
        fn()
      } catch (err) {
        consoleRing.error('setTimeout error:', err)
      }
      exec?.notify?.()
    }, Math.max(0, Number(ms) || 0))
    exec?.timerIds.add(id)
    return id
  }

  const clearTimeoutSandboxed = (id) => {
    activeExec?.timerIds.delete(id)
    clearTimeout(id)
  }

  const setIntervalSandboxed = (fn, ms) => {
    const exec = activeExec
    const id = setInterval(() => {
      try {
        fn()
      } catch (err) {
        consoleRing.error('setInterval error:', err)
      }
      exec?.notify?.()
    }, Math.max(10, Number(ms) || 10))
    exec?.timerIds.add(id)
    return id
  }

  const clearIntervalSandboxed = (id) => {
    activeExec?.timerIds.delete(id)
    clearInterval(id)
  }

  // Proxy `tools.<name>(input)` so any tool name works dynamically.
  const toolsProxy = new Proxy(Object.create(null), {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined
      return (input = {}) => invokeTool(prop, input)
    },
    has(_target, prop) {
      return typeof prop === 'string' && (BUILTIN_TOOL_NAMES.has(prop) || knownToolNames.has(prop))
    },
    ownKeys() {
      return [...new Set([...BUILTIN_TOOL_NAMES, ...knownToolNames])]
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop === 'string') {
        return { configurable: true, enumerable: true, value: (input = {}) => invokeTool(prop, input) }
      }
      return undefined
    },
  })

  const sandbox = {
    $,
    file,
    edit,
    write,
    preview,
    log,
    sleep,
    searchTools,
    describeTool,
    tools: toolsProxy,
    console: consoleRing,
    setTimeout: setTimeoutSandboxed,
    clearTimeout: clearTimeoutSandboxed,
    setInterval: setIntervalSandboxed,
    clearInterval: clearIntervalSandboxed,
    atob,
    btoa,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    structuredClone,
  }

  for (const name of BUILTIN_TOOL_NAMES) {
    sandbox[name] = (input = {}) => invokeTool(name, input)
  }

  const context = vm.createContext(sandbox)
  vm.runInContext('globalThis.self = globalThis;', context)
  const vmObjectProto = vm.runInContext('Object.prototype', context)

  const builtinGlobalKeys = new Set(Object.getOwnPropertyNames(vm.runInContext('globalThis', context)))

  const syncToolGlobals = (toolNames) => {
    if (!Array.isArray(toolNames)) return
    knownToolNames = new Set(toolNames)
    for (const name of toolNames) {
      if (
        typeof name === 'string' &&
        /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) &&
        !builtinGlobalKeys.has(name) &&
        !(name in sandbox)
      ) {
        sandbox[name] = (input = {}) => invokeTool(name, input)
        builtinGlobalKeys.add(name)
      }
    }
  }

  const userGlobalNames = () => {
    const keys = Object.getOwnPropertyNames(vm.runInContext('globalThis', context))
    return keys.filter(k => !builtinGlobalKeys.has(k) && !k.startsWith('__cm_'))
  }

  return {
    context,
    vmObjectProto,
    getActiveExec: () => activeExec,
    setActiveExec: (e) => { activeExec = e },
    setCwd: (cwd) => { if (typeof cwd === 'string' && cwd) currentCwd = cwd },
    syncToolGlobals,
    userGlobalNames,
  }
}

function errorText(err) {
  if (err !== null && typeof err === 'object') {
    if (typeof err.stack === 'string' && err.stack !== '') return err.stack
    if (typeof err.message === 'string') return `${err.name ?? 'Error'}: ${err.message}`
  }
  return String(err)
}

function formatExecOutput(exec) {
  const parts = [...exec.notices, `<repl-output eval="${exec.evalNum}">`]
  if (exec.logs.length > 0) {
    parts.push(`<log>\n${truncateMiddle(exec.logs.join('\n'))}\n</log>`)
  }
  if (exec.error !== undefined) {
    parts.push(`<error>\n${truncateMiddle(exec.error)}\n</error>`)
  } else if (exec.result !== undefined) {
    parts.push(`<result>\n${formatValue(exec.result)}\n</result>`)
  } else if (exec.logs.length === 0) {
    parts.push('<result>undefined</result>')
  }
  parts.push('</repl-output>')
  return parts.join('\n')
}

async function resolveTopLevelPromises(value, vmObjectProto) {
  if (isThenable(value)) return await value
  if (!isPlainObject(value, vmObjectProto)) return value
  const entries = Object.entries(value)
  if (!entries.some(([, v]) => isThenable(v))) return value
  const resolved = await Promise.all(entries.map(async ([k, v]) => [k, isThenable(v) ? await v : v]))
  return Object.fromEntries(resolved)
}

const loop = createLoopContext()
// Executions not yet reported done to the host, by host-given id.
const executions = new Map()
// Rejections nobody handled while no script was running; the next script reports them.
const lateRejections = new Map()
let lastEvalNum = 0

// A rejected promise nobody handles fails the running script. A rejection
// handled later (an await after a sleep) is taken back by `rejectionHandled`.
process.on('unhandledRejection', (reason, promise) => {
  const exec = loop.getActiveExec()
  if (exec && !exec.done) {
    exec.rejections.set(promise, reason)
    exec.notify?.()
  } else {
    lateRejections.set(promise, { reason, afterEval: lastEvalNum })
  }
})
process.on('rejectionHandled', (promise) => {
  for (const exec of executions.values()) exec.rejections.delete(promise)
  lateRejections.delete(promise)
})

function clearExecTimers(exec) {
  for (const id of exec.timerIds) {
    clearTimeout(id)
    clearInterval(id)
  }
  exec.timerIds.clear()
}

/** Ends an execution; host calls it still waits on are dropped unanswered. */
function finishExec(exec, error) {
  if (exec.done) return
  exec.done = true
  if (error !== undefined) exec.error = error
  clearExecTimers(exec)
  exec.pendingCalls.length = 0
  exec.resolvers.clear()
  if (loop.getActiveExec() === exec) loop.setActiveExec(null)
  exec.notify?.()
}

/** Ends a script whose body settled; a rejection still unhandled then fails it. */
function concludeSettled(exec) {
  const unhandled = [...exec.rejections.values()].map(r => `Unhandled promise rejection: ${errorText(r)}`)
  finishExec(exec, unhandled.length > 0 ? [exec.error, ...unhandled].filter(Boolean).join('\n') : exec.error)
}

/**
 * A script is complete once its body settled and every host call it started
 * has been answered, awaited or not.
 */
function completeIfFinished(exec) {
  if (exec.done || !exec.settled || exec.pendingCalls.length > 0 || exec.resolvers.size > 0) return
  concludeSettled(exec)
}

const timedOut = (exec) => `REPL script timed out after ${exec.timeoutMs} ms`

/**
 * The deadline passed. A script whose body already returned keeps its
 * result, and the calls it left running are named as stopped.
 */
function expire(exec) {
  if (!exec.settled) return finishExec(exec, timedOut(exec))
  const left = [...exec.resolvers.values()].map(r => r.name)
  exec.notices.push(`⚠ The script returned, but ${left.length} call(s) it started without awaiting (${left.join(', ')}) had not finished at its ${exec.timeoutMs} ms timeout and were stopped.`)
  concludeSettled(exec)
}

async function drain(exec) {
  // Let microtasks and rejection tracking run, so Promise.all([...]) queues every concurrent call together.
  for (let i = 0; i < 4 && !exec.done; i++) {
    await new Promise(r => setImmediate(r))
  }
}

async function waitForStep(exec) {
  if (exec.done) return
  if (!exec.settled && Date.now() >= exec.deadline) return finishExec(exec, timedOut(exec))
  await drain(exec)
  completeIfFinished(exec)
  if (exec.done) return
  if (Date.now() >= exec.deadline) return expire(exec)
  if (exec.pendingCalls.length > 0) return

  // Nothing to hand the host yet (a JS timer is pending): wait one slice.
  const sliceMs = Math.min(SLICE_WAIT_MS, Math.max(0, exec.deadline - Date.now()))
  await new Promise(resolve => {
    const timer = setTimeout(() => {
      exec.notify = null
      resolve()
    }, sliceMs)
    exec.notify = () => {
      clearTimeout(timer)
      exec.notify = null
      setImmediate(resolve)
    }
  })
  if (exec.done) return
  await drain(exec)
  completeIfFinished(exec)
  if (!exec.done && Date.now() >= exec.deadline) expire(exec)
}

function buildStepResponse(exec) {
  if (exec.done) {
    executions.delete(exec.id)
    return {
      status: 'done',
      execId: exec.id,
      evalNum: exec.evalNum,
      isError: exec.error !== undefined,
      output: formatExecOutput(exec),
    }
  }
  if (exec.pendingCalls.length > 0) {
    return {
      status: 'need_tools',
      execId: exec.id,
      calls: exec.pendingCalls.splice(0),
      remainingMs: Math.max(0, exec.deadline - Date.now()),
    }
  }
  return { status: 'continue', execId: exec.id }
}

function unknownExec(execId) {
  return {
    status: 'done',
    execId,
    isError: true,
    output: '<repl-output>\n<error>\nUnknown or expired execution ID.\n</error>\n</repl-output>',
  }
}

async function handleEval(msg) {
  const prev = loop.getActiveExec()
  if (prev && !prev.done) {
    finishExec(prev, `REPL script aborted: eval ${msg.evalNum} started in this loop before it finished.`)
  }
  loop.setCwd(msg.cwd)
  loop.syncToolGlobals(msg.toolNames)
  const exec = {
    id: msg.execId,
    evalNum: msg.evalNum,
    timeoutMs: msg.timeoutMs,
    deadline: msg.deadline,
    nextCallId: 0,
    pendingCalls: [],
    resolvers: new Map(),
    logs: [],
    timerIds: new Set(),
    rejections: new Map(),
    notices: [...lateRejections.values()].map(({ reason, afterEval }) =>
      `⚠ After eval ${afterEval} finished, a promise it created was rejected and never handled: ${errorText(reason)}`),
    settled: false,
    done: false,
    result: undefined,
    error: undefined,
    notify: null,
  }
  lateRejections.clear()
  lastEvalNum = msg.evalNum
  executions.set(exec.id, exec)

  let transformed
  try {
    transformed = transformScript(msg.code)
  } catch (err) {
    finishExec(exec, `SyntaxError: ${err.message}`)
    return buildStepResponse(exec)
  }

  loop.setActiveExec(exec)
  let promise
  try {
    const script = new vm.Script(transformed, { filename: 'repl-script.js' })
    promise = script.runInContext(loop.context, { timeout: Math.max(1, Math.floor(exec.deadline - Date.now())) })
  } catch (err) {
    finishExec(exec, errorText(err))
    return buildStepResponse(exec)
  }

  const settle = (fields) => {
    if (exec.done || exec.settled) return
    Object.assign(exec, fields, { settled: true })
    clearExecTimers(exec)
    exec.notify?.()
  }
  Promise.resolve(promise)
    .then(val => resolveTopLevelPromises(val, loop.vmObjectProto))
    .then(val => settle({ result: val }), err => settle({ error: errorText(err) }))

  await waitForStep(exec)
  return buildStepResponse(exec)
}

async function handleResume(msg) {
  const exec = executions.get(msg.execId)
  if (!exec) return unknownExec(msg.execId)
  if (!exec.done) {
    for (const item of Array.isArray(msg.results) ? msg.results : []) {
      const entry = exec.resolvers.get(item.id)
      if (!entry) continue
      exec.resolvers.delete(item.id)
      if (item.error) entry.reject(new Error(String(item.error)))
      else entry.resolve(item.value)
    }
    await waitForStep(exec)
  }
  return buildStepResponse(exec)
}

function handleAbort(msg) {
  const exec = executions.get(msg.execId)
  if (!exec) return unknownExec(msg.execId)
  finishExec(exec, 'REPL script aborted.')
  return buildStepResponse(exec)
}

async function respond(msg) {
  switch (msg.type) {
    case 'eval': return { step: await handleEval(msg) }
    case 'resume': return { step: await handleResume(msg) }
    case 'abort': return { step: handleAbort(msg) }
    case 'status': return { globals: loop.userGlobalNames() }
    default: throw new Error(`unknown loop message type ${String(msg.type)}`)
  }
}

// Replies travel as JSON, the shape the host reads over HTTP.
parentPort.on('message', (msg) => {
  respond(msg).then(
    reply => parentPort.postMessage(JSON.stringify({ reqId: msg.reqId, ...reply })),
    err => parentPort.postMessage(JSON.stringify({ reqId: msg.reqId, failure: errorText(err) })),
  )
})
