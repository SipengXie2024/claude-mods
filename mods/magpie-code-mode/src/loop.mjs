// One REPL loop (the main conversation or one subagent) in its own thread.
// worker.mjs owns the socket and can terminate this thread, so a script that
// never yields (a synchronous loop after an await) costs only this loop's
// variables, never the other loops or the worker.
import { parentPort, workerData } from 'node:worker_threads'
import * as vm from 'node:vm'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { inspect } from 'node:util'
import * as acorn from 'acorn'
import { exit1IsNormal, posixQuote, wrapCommand } from './shell.mjs'

const OUTPUT_CHAR_CAP = 30_000
const UNCUT_MAX_BYTES = 64 * 1024 * 1024
const SPILL_MAX_BYTES = 64 * 1024 * 1024
const PREVIEW_DEFAULT_CHARS = 200
const MAX_INSPECT_DEPTH = 10
const MAX_INSPECT_ARRAY_LENGTH = 1000
const CONSOLE_RING_MAX = 1000
const SLICE_WAIT_MS = 10_000

const UNCUT_DIR = typeof workerData?.uncutDir === 'string' && workerData.uncutDir !== ''
  ? workerData.uncutDir
  : path.join('/tmp', `magpie-cm-uncut-${process.pid}`)

const RESERVED_RESULT_KEYS = new Set(['stdout', 'stderr', 'error', 'result'])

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

function headBudget(n) {
  return Math.floor(n * 0.6)
}

function sliceHead(text, n) {
  if (n <= 0) return ''
  if (text.length <= n) return text
  const s = text.slice(0, n)
  const last = s.charCodeAt(n - 1)
  return last >= 0xD800 && last <= 0xDBFF ? s.slice(0, -1) : s
}

function sliceTail(text, n) {
  if (n <= 0) return ''
  if (text.length <= n) return text
  const s = text.slice(-n)
  const first = s.charCodeAt(0)
  return first >= 0xDC00 && first <= 0xDFFF ? s.slice(1) : s
}

function trimIncompleteUtf8Tail(buf) {
  if (buf.length === 0) return buf
  let i = buf.length - 1
  const floor = Math.max(0, buf.length - 4)
  while (i > floor && (buf[i] & 0xC0) === 0x80) i--
  const lead = buf[i]
  let expected = 1
  if ((lead & 0x80) === 0) expected = 1
  else if ((lead & 0xE0) === 0xC0) expected = 2
  else if ((lead & 0xF0) === 0xE0) expected = 3
  else if ((lead & 0xF8) === 0xF0) expected = 4
  else return buf
  return buf.length - i < expected ? buf.subarray(0, i) : buf
}

function formatByteSize(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MiB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KiB`
  return `${bytes} B`
}

function elideMiddle(text, max = OUTPUT_CHAR_CAP, innerToken = undefined) {
  if (typeof text !== 'string' || text.length <= max) return text
  const hb = headBudget(max)
  let head = sliceHead(text, hb)
  let tail = sliceTail(text, max - hb)
  const joinTail = text[text.length - tail.length - 1] === '\n' ? '\n' : ' '
  let elided = text.length - head.length - tail.length
  if (innerToken !== undefined) {
    const markerRe = new RegExp(` \\.\\.\\. \\[(\\d+) chars elided ${innerToken}\\] \\.\\.\\. `, 'g')
    const middle = text.slice(head.length, text.length - tail.length)
    for (const m of middle.matchAll(markerRe)) {
      elided += Number(m[1]) - m[0].length
    }
    const cleanToken = ` ${innerToken}`
    head = head.replaceAll(cleanToken, '')
    tail = tail.replaceAll(cleanToken, '')
  }
  return `${head}\n... [${elided} chars elided] ...${joinTail}${tail}`
}

function elideField(key, text, max = OUTPUT_CHAR_CAP) {
  if (typeof text !== 'string' || text.length <= max) return text
  const hb = headBudget(max)
  return `${sliceHead(text, hb)}\n... [${key}: ${max} of ${text.length} chars shown. If a variable holds the whole value, slice or search it there instead of getting it again] ...\n${sliceTail(text, max - hb)}`
}

function extractShellText(val) {
  if (val === null || typeof val !== 'object') return undefined
  try {
    const ownVal = (k) => {
      const d = Object.getOwnPropertyDescriptor(val, k)
      return d !== undefined && 'value' in d ? d.value : undefined
    }
    const text = ownVal('output')
    const exitCode = ownVal('exitCode')
    return typeof text === 'string' && typeof ownVal('stdout') === 'string' && (typeof exitCode === 'number' || exitCode === null)
      ? text
      : undefined
  } catch {
    return undefined
  }
}

function extractStringRecord(val, vmObjectProto) {
  try {
    if (!isPlainObject(val, vmObjectProto)) return undefined
    const entries = []
    for (const [k, v] of Object.entries(val)) {
      const text = typeof v === 'string' ? v : extractShellText(v)
      if (text === undefined || RESERVED_RESULT_KEYS.has(k)) return undefined
      entries.push([k, text])
    }
    return entries.length === 0 ? undefined : entries
  } catch {
    return undefined
  }
}

function elideInline(str, state) {
  if (state.longTexts !== undefined) {
    if (str.length > state.max) {
      return `[see long text ${state.longTexts.push(str)} below]`
    }
    return str
  }
  if (str.length <= state.max) return str
  const hb = headBudget(state.max)
  const head = sliceHead(str, hb)
  const tail = sliceTail(str, state.max - hb)
  return `${head} ... [${str.length - head.length - tail.length} chars elided ${state.token}] ... ${tail}`
}

function cloneForInspect(val, depth, seen, state, vmObjectProto) {
  if (typeof val === 'string') return state === undefined ? val : elideInline(val, state)
  if (val === null || typeof val !== 'object') return val
  const shellText = extractShellText(val)
  if (shellText !== undefined) return state === undefined ? shellText : elideInline(shellText, state)
  const prev = seen.get(val)
  if (prev !== undefined && prev.depth >= depth) return prev.copy
  const isArr = Array.isArray(val)
  if (!isArr && !isPlainObject(val, vmObjectProto)) return val
  if (Object.getOwnPropertySymbols(val).length > 0) return val
  if (depth < 0) {
    return isArr ? (val.length > 0 ? [undefined] : []) : (Object.keys(val).length > 0 ? { _: undefined } : {})
  }
  const copy = isArr ? new Array(val.length) : {}
  seen.set(val, { depth, copy })
  if (isArr) {
    const limit = Math.min(val.length, MAX_INSPECT_ARRAY_LENGTH)
    for (let i = 0; i < limit; i++) {
      if (Object.prototype.hasOwnProperty.call(val, i)) {
        copy[i] = cloneForInspect(val[i], depth - 1, seen, state, vmObjectProto)
      }
    }
  } else {
    for (const [k, v] of Object.entries(val)) {
      copy[k] = cloneForInspect(v, depth - 1, seen, state, vmObjectProto)
    }
  }
  return copy
}

function inspectValue(val, depth, state, vmObjectProto, maxStringLength) {
  if (typeof val === 'string' && val.trim() !== '') return val
  const shellText = extractShellText(val)
  if (shellText !== undefined && shellText.trim() !== '') return shellText
  const rec = extractStringRecord(val, vmObjectProto)
  if (rec !== undefined) {
    return rec.map(([k, v]) => `${k}:\n${v}`).join('\n\n')
  }
  const effectiveMaxStringLength = maxStringLength ?? (state === undefined || state.longTexts !== undefined ? Infinity : 2 * state.max)
  try {
    let target = val
    try {
      target = cloneForInspect(val, depth, new Map(), state, vmObjectProto)
    } catch {
      // Fall back to direct inspect if cloning throws on exotic proxies/getters.
    }
    return inspect(target, {
      colors: false,
      depth,
      customInspect: false,
      maxStringLength: effectiveMaxStringLength,
      maxArrayLength: MAX_INSPECT_ARRAY_LENGTH,
    })
  } catch {
    return '[non-serializable value]'
  }
}

function formatResult(val, vmObjectProto, cap = OUTPUT_CHAR_CAP) {
  const rec = extractStringRecord(val, vmObjectProto)
  if (rec !== undefined) {
    const shown = rec.map(([k, v]) => `${k}:\n${elideField(k, v, cap)}`).join('\n\n')
    const anyCut = rec.some(([, v]) => v.length > cap)
    return anyCut ? { shown, uncut: rec.map(([label, text]) => ({ label, text })) } : { shown }
  }
  if (val === undefined) return { shown: 'undefined' }
  if (val === null || typeof val === 'number' || typeof val === 'boolean') return { shown: String(val) }
  const state = { max: cap, token: crypto.randomUUID().replaceAll('-', '') }
  const raw = inspectValue(val, MAX_INSPECT_DEPTH, state, vmObjectProto)
  const shown = elideMiddle(raw, cap, state.token)
  if (raw.length <= cap) return { shown }
  const longTexts = []
  const isDirectText = raw === val || raw === extractShellText(val)
  const summary = !isDirectText
    ? inspectValue(val, MAX_INSPECT_DEPTH, { ...state, longTexts }, vmObjectProto, Infinity)
    : raw
  return {
    shown,
    uncut: [
      { text: summary },
      ...longTexts.map((text, i) => ({ label: `long text ${i + 1}`, text })),
    ],
  }
}

function formatLogArg(val, vmObjectProto, maxStringLength = Infinity) {
  if (typeof val === 'string') return val
  if (val === undefined) return 'undefined'
  if (val === null || typeof val === 'number' || typeof val === 'boolean') return String(val)
  return inspectValue(val, MAX_INSPECT_DEPTH, undefined, vmObjectProto, maxStringLength)
}

function saveUncutOutput(rawLog, rawError, formattedResult) {
  const prefixParts = [
    { label: 'log', text: rawLog },
    { label: 'error', text: rawError ?? '' },
  ].filter(p => p.text !== '')
  const resultParts = formattedResult?.uncut ?? (rawError !== undefined || formattedResult === undefined ? [] : [{ text: formattedResult.shown }])
  const allParts = [...prefixParts, ...resultParts]
  const chunks = []
  let totalBytes = 0
  let truncatedAtBytes
  for (let i = 0; i < allParts.length; i++) {
    const { label, text } = allParts[i]
    const sep = i === 0 ? '' : '\n\n'
    const resHead = i > 0 && i === prefixParts.length ? 'result:\n' : ''
    const lblHead = label === undefined ? '' : `${label}:\n`
    const pieceBuf = Buffer.from(sep + resHead + lblHead + text, 'utf8')
    if (totalBytes + pieceBuf.length > UNCUT_MAX_BYTES) {
      const remaining = UNCUT_MAX_BYTES - totalBytes
      if (remaining > 0) {
        const sliced = trimIncompleteUtf8Tail(pieceBuf.subarray(0, remaining))
        chunks.push(sliced)
        totalBytes += sliced.length
      }
      truncatedAtBytes = totalBytes
      break
    }
    chunks.push(pieceBuf)
    totalBytes += pieceBuf.length
  }
  try {
    fs.mkdirSync(UNCUT_DIR, { recursive: true, mode: 0o700 })
    const filepath = path.join(UNCUT_DIR, `uncut-${crypto.randomUUID().slice(0, 8)}.txt`)
    fs.writeFileSync(filepath, Buffer.concat(chunks, totalBytes), { mode: 0o600 })
    return `Part of this output was cut. ${truncatedAtBytes === undefined ? 'The uncut text is' : `The first ${formatByteSize(truncatedAtBytes)} of the uncut text are`} saved to: ${filepath}`
  } catch {
    return undefined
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

function makeConsoleRing(onLines, getVmObjectProto) {
  const lines = []
  let dropped = 0
  const push = (level, args) => {
    const proto = getVmObjectProto?.()
    const text = args.map(a => (typeof a === 'string' ? a : formatLogArg(a, proto, OUTPUT_CHAR_CAP))).join(' ')
    const entry = level === 'log' ? text : `[${level}] ${text}`
    const splitLines = entry.split('\n')
    for (const l of splitLines) {
      if (lines.length >= CONSOLE_RING_MAX) {
        lines.shift()
        dropped += 1
      }
      lines.push(l)
    }
    onLines?.(splitLines.length)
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

function attachShellOutputProps(out, output, after) {
  Object.defineProperties(out, {
    _after: { value: after, enumerable: false },
    toString: { value() { return output }, enumerable: false },
    toJSON: { value() { return output }, enumerable: false },
    [Symbol.toPrimitive]: { value() { return output }, enumerable: false },
  })
  return out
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
  let activeExec = null
  let currentCwd = process.cwd()
  let knownToolNames = new Set()
  let hasToolList = false
  let vmObjectProto
  const consoleRing = makeConsoleRing(
    (count) => { if (activeExec) activeExec.consoleLines += count },
    () => vmObjectProto,
  )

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
          const output = `[error] ${res.deny}`
          const out = attachShellOutputProps({
            stdout: '',
            stderr: res.deny,
            exitCode: 1,
            output,
            truncated: false,
            whole: true,
            error: res.deny,
            text: () => '',
            lines: () => [''],
            json: () => { throw new Error(res.deny) },
          }, output, output)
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

        const spillPath = typeof r.persistedOutputPath === 'string' && r.persistedOutputPath !== ''
          ? r.persistedOutputPath
          : (typeof r.rawOutputPath === 'string' && r.rawOutputPath !== '' ? r.rawOutputPath : undefined)
        const persistedBytes = typeof r.persistedOutputSize === 'number'
          ? r.persistedOutputSize
          : (spillPath && fs.existsSync(spillPath) ? fs.statSync(spillPath).size : undefined)
        const truncated = Boolean(spillPath) || r.stdoutTruncated === true
        const isEmpty = !stdout && !stderr && !error
        const exitTag = r.backgroundTaskId
          ? ''
          : note !== undefined
            ? `[exit 1] ${note}`
            : (exitCode !== 0 || isEmpty)
              ? `[exit ${exitCode}]`
              : ''
        const after = [
          stderr && `[stderr]\n${stderr}`,
          error && `[error] ${error}`,
          exitTag,
        ].filter(Boolean).join('\n')
        const cutNote = spillPath && truncated
          ? `... [output cut at ${stdout.length} chars; the whole of it is in ${spillPath}]`
          : ''
        const output = [stdout, cutNote, after].filter(Boolean).join('\n')
        const out = {
          stdout,
          stderr,
          exitCode,
          output,
          truncated,
          whole: !truncated,
          ...(spillPath ? { file: spillPath } : {}),
          ...(persistedBytes !== undefined ? { bytes: persistedBytes } : {}),
          ...(r.backgroundTaskId ? { running: { taskId: r.backgroundTaskId, outputPath: r.backgroundOutputPath || '' } } : {}),
          ...(note ? { note } : {}),
          ...(error ? { error } : {}),
          text() { return stdout },
          lines() { return stdout.split('\n') },
          json() { return JSON.parse(stdout) },
        }
        attachShellOutputProps(out, output, after)

        if (exitCode !== 0 && !note && cfg.throws) {
          throw makeShellError(out)
        }
        return out
      })()
      return startedPromise
    }

    const readFullShellStdout = (o) => {
      if (o.file && o.truncated) {
        const stat = fs.statSync(o.file)
        const toRead = Math.min(stat.size, SPILL_MAX_BYTES)
        const buf = Buffer.allocUnsafe(toRead)
        const fd = fs.openSync(o.file, 'r')
        let offset = 0
        try {
          while (offset < toRead) {
            const n = fs.readSync(fd, buf, offset, toRead - offset, offset)
            if (n === 0) break
            offset += n
          }
        } finally {
          fs.closeSync(fd)
        }
        const raw = buf.subarray(0, offset)
        const slice = offset < stat.size ? trimIncompleteUtf8Tail(raw) : raw
        return slice.toString('utf8')
      }
      return o.stdout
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
      text() { return start().then(readFullShellStdout) },
      lines() { return start().then(o => readFullShellStdout(o).split('\n')) },
      json() { return start().then(o => JSON.parse(readFullShellStdout(o))) },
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

  function preview(value, n) {
    const rawLimit = n === undefined ? PREVIEW_DEFAULT_CHARS : Number(n)
    const limit = Number.isNaN(rawLimit) || rawLimit < 0 ? PREVIEW_DEFAULT_CHARS : Math.floor(rawLimit)
    if (value && typeof value === 'object' && typeof value.stdout === 'string' && 'exitCode' in value && typeof value.file === 'string') {
      const sizeBytes = typeof value.bytes === 'number'
        ? value.bytes
        : (fs.existsSync(value.file) ? fs.statSync(value.file).size : Buffer.byteLength(value.stdout, 'utf8'))
      const header = `Output too large (${formatByteSize(sizeBytes)}). Full output saved to: ${value.file}`
      let head = value.stdout.trimEnd()
      const leading = head.length - head.trimStart().length
      const lastLeadingBreak = head.slice(0, leading).lastIndexOf('\n')
      if (lastLeadingBreak >= 0) head = head.slice(lastLeadingBreak + 1)
      let cut = false
      if (head.length > limit) {
        const win = sliceHead(head, limit)
        const lastBreak = win.lastIndexOf('\n')
        head = lastBreak > limit * 0.5 ? win.slice(0, lastBreak) : win
        cut = true
      }
      const after = typeof value._after === 'string' ? value._after : ''
      return header + '\n\n' + head + (cut || value.truncated ? '\n...' : '') + (after ? '\n' + after : '')
    }
    if (value === undefined || value === null) return ''
    const shellText = extractShellText(value)
    const text = shellText !== undefined ? shellText : (typeof value === 'string' ? value : formatLogArg(value, vmObjectProto))
    if (text.length <= limit) return text
    const head = sliceHead(text, limit)
    return `${head}…[+${text.length - head.length} chars]`
  }

  function log(...args) {
    if (!activeExec) return
    const line = args.map(a => (typeof a === 'string' ? a : formatLogArg(a, vmObjectProto))).join(' ')
    activeExec.logs.push(line)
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

  const activeToolSet = () => (hasToolList ? knownToolNames : BUILTIN_TOOL_NAMES)
  const listTools = () => [...activeToolSet()]

  // Proxy `tools.<name>(input)` with native `tools.list()` reflecting available session tools.
  const toolsProxy = new Proxy(Object.create(null), {
    get(_target, prop) {
      if (prop === 'list') return listTools
      if (typeof prop !== 'string') return undefined
      return (input = {}) => invokeTool(prop, input)
    },
    has(_target, prop) {
      if (prop === 'list') return true
      return typeof prop === 'string' && activeToolSet().has(prop)
    },
    ownKeys() {
      return listTools()
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (prop === 'list') {
        return { configurable: true, enumerable: false, value: listTools }
      }
      if (typeof prop === 'string' && activeToolSet().has(prop)) {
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

  const installedToolGlobals = new Map()
  for (const name of BUILTIN_TOOL_NAMES) {
    const fn = (input = {}) => invokeTool(name, input)
    sandbox[name] = fn
    installedToolGlobals.set(name, fn)
  }

  const context = vm.createContext(sandbox)
  vm.runInContext('globalThis.self = globalThis;', context)
  vmObjectProto = vm.runInContext('Object.prototype', context)

  const builtinGlobalKeys = new Set(Object.getOwnPropertyNames(vm.runInContext('globalThis', context)))

  const syncToolGlobals = (toolNames) => {
    if (!Array.isArray(toolNames) || toolNames.length === 0) return
    hasToolList = true
    knownToolNames = new Set(toolNames.filter(n => typeof n === 'string'))
    for (const [name, fn] of [...installedToolGlobals]) {
      if (!knownToolNames.has(name)) {
        if (sandbox[name] === fn) {
          delete sandbox[name]
          builtinGlobalKeys.delete(name)
        }
        installedToolGlobals.delete(name)
      }
    }
    for (const name of knownToolNames) {
      if (
        /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) &&
        !builtinGlobalKeys.has(name) &&
        !(name in sandbox)
      ) {
        const fn = (input = {}) => invokeTool(name, input)
        sandbox[name] = fn
        installedToolGlobals.set(name, fn)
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
  const hasLogs = exec.logs.length > 0
  const rawLog = exec.logs.join('\n')
  const consoleNote = !hasLogs && exec.consoleLines > 0
    ? `[console.log wrote ${exec.consoleLines} ${exec.consoleLines === 1 ? 'line' : 'lines'} to the console ring, not to this output — use self.log(...) for output you want to see, or read the ring with console.tail()]`
    : undefined
  const formattedResult = exec.error === undefined && exec.result !== undefined
    ? formatResult(exec.result, loop.vmObjectProto)
    : undefined

  const anyCut = rawLog.length > OUTPUT_CHAR_CAP
    || (exec.error !== undefined && exec.error.length > OUTPUT_CHAR_CAP)
    || formattedResult?.uncut !== undefined
  const uncutNote = anyCut ? saveUncutOutput(rawLog, exec.error, formattedResult) : undefined

  const parts = [...exec.notices, `<repl-output eval="${exec.evalNum}">`]
  const logLines = []
  if (uncutNote !== undefined) logLines.push(uncutNote)
  if (hasLogs) logLines.push(elideMiddle(rawLog))
  else if (consoleNote !== undefined) logLines.push(consoleNote)
  if (logLines.length > 0) {
    parts.push(`<log>\n${logLines.join('\n')}\n</log>`)
  }
  if (exec.error !== undefined) {
    parts.push(`<error>\n${elideMiddle(exec.error)}\n</error>`)
  } else if (formattedResult !== undefined) {
    parts.push(`<result>\n${formattedResult.shown}\n</result>`)
  } else if (logLines.length === 0) {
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
    consoleLines: 0,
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
