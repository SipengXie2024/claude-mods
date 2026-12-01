// Pure helpers for the REPL's `$` shell template: quoting, the wrapper that
// applies `.cwd()` / `.env()`, and the rule that lets grep-like commands exit 1.

export function posixQuote(s) {
  return "'" + String(s).replaceAll("'", "'\\''") + "'"
}

/**
 * Wraps a command so `.cwd(dir)` and `.env(vars)` apply to all of it: the
 * whole command runs in a subshell after `cd` and `export`, inside a brace
 * group closed on its own line so a trailing `# comment` cannot swallow it.
 */
export function wrapCommand(cmd, { cwd, env } = {}) {
  const steps = []
  if (cwd) steps.push(`cd ${posixQuote(cwd)}`)
  const names = env ? Object.keys(env) : []
  if (names.length > 0) {
    for (const k of names) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
        throw new Error(`$ env: invalid variable name ${JSON.stringify(k)}`)
      }
    }
    steps.push(`export ${names.map(k => `${k}=${posixQuote(env[k])}`).join(' ')}`)
  }
  if (steps.length === 0) return cmd
  return `( ${steps.join(' && ')} && { ${cmd}\n} )`
}

const isWordStart = (prev) => prev === undefined || /[\s;&|()]/.test(prev)

/**
 * Splits a command line at its top-level list and pipeline operators
 * (`;`, `&`, `&&`, `||`, `|`, `|&`, newline), skipping quoted text, escapes,
 * comments and anything inside parentheses, and returns the last non-empty
 * piece: the command whose exit status the whole line returns.
 */
export function lastListSegment(cmd) {
  const segments = []
  let cur = ''
  let quote = null
  let depth = 0
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]
    if (quote === "'") {
      cur += ch
      if (ch === "'") quote = null
      continue
    }
    if (ch === '\\') {
      // A backslash-newline is a line continuation and joins the two lines.
      if (cmd[i + 1] !== '\n') cur += cmd.slice(i, i + 2)
      i += 1
      continue
    }
    if (quote === '"') {
      cur += ch
      if (ch === '"') quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      cur += ch
      continue
    }
    if (ch === '#' && isWordStart(cmd[i - 1])) {
      while (i + 1 < cmd.length && cmd[i + 1] !== '\n') i += 1
      continue
    }
    if (ch === '(') depth += 1
    if (ch === ')') depth = Math.max(0, depth - 1)
    if (depth === 0) {
      const isRedirect = ch === '&' && (cmd[i - 1] === '>' || cmd[i - 1] === '<' || cmd[i + 1] === '>')
      if (ch === '\n' || ch === ';' || ch === '|' || (ch === '&' && !isRedirect)) {
        segments.push(cur)
        cur = ''
        if ((ch === '&' || ch === '|') && (cmd[i + 1] === ch || (ch === '|' && cmd[i + 1] === '&'))) i += 1
        continue
      }
    }
    cur += ch
  }
  segments.push(cur)
  const last = segments.map(s => s.trim()).filter(Boolean).pop() ?? ''
  if (last.startsWith('(') && last.endsWith(')')) return lastListSegment(last.slice(1, -1))
  return last
}

function splitWords(segment) {
  const words = []
  let cur = ''
  let quote = null
  let has = false
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (quote) {
      if (ch === quote) quote = null
      else cur += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      has = true
      continue
    }
    if (ch === '\\') {
      cur += segment[i + 1] ?? ''
      i += 1
      has = true
      continue
    }
    if (/\s/.test(ch)) {
      if (has || cur) words.push(cur)
      cur = ''
      has = false
      continue
    }
    cur += ch
  }
  if (has || cur) words.push(cur)
  return words
}

const EXIT1_COMMANDS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'find', 'diff', 'test', '[', '[['])
const EXIT1_GIT_SUBCOMMANDS = new Set(['diff', 'grep'])
const GIT_OPTIONS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace'])

/**
 * Whether exit status 1 of `cmd` is a normal outcome (no match, files
 * differ, condition false): true when the command whose status the line
 * returns, its last list segment, is grep, rg, find, diff, test, `[`, `[[`,
 * git diff or git grep.
 */
export function exit1IsNormal(cmd) {
  const words = splitWords(lastListSegment(cmd))
  let i = 0
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i += 1
  if (words[i] === 'env') {
    i += 1
    while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || words[i].startsWith('-'))) i += 1
  }
  const name = words[i]
  if (name === undefined) return false
  if (EXIT1_COMMANDS.has(name)) return true
  if (name !== 'git') return false
  i += 1
  while (i < words.length && words[i].startsWith('-')) {
    i += GIT_OPTIONS_WITH_VALUE.has(words[i]) ? 2 : 1
  }
  return EXIT1_GIT_SUBCOMMANDS.has(words[i])
}
