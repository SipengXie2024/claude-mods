export const DEFAULT_MAGPIE_GATEWAY = 'http://127.0.0.1:3425'
export const DEFAULT_TIMEOUT_MS = 120_000
export const MAX_TIMEOUT_MS = 600_000
export const OUTPUT_CHAR_CAP = 30_000

export const CODE_TOOL_SHORT = 'code'
export const CODE_TOOL = 'mcp__magpie-code-mode__code'
export const SECTION_ID = 'magpie-code-mode'

/**
 * Built-in tools replaced by the persistent JS REPL in Code Mode.
 * They are hidden from the model's top-level tool list via `tool.offer`
 * while remaining callable inside scripts through `$.agent.call`.
 */
export const HIDDEN_BUILTIN_TOOLS: ReadonlySet<string> = new Set([
  'Bash',
  'Read',
  'Write',
  'Edit',
  'Glob',
  'Grep',
  'NotebookEdit',
  'WebFetch',
  'WebSearch',
])

/**
 * MCP prefixes kept directly offered to the model (our own tool plus
 * context-memory, whose top-level `notes_write` tool_use blocks are
 * scanned in the transcript during compaction).
 */
const KEPT_MCP_PREFIXES: readonly string[] = [
  'mcp__magpie-code-mode__',
  'mcp__context-memory__',
  'mcp__problem-report__',
  'mcp__tg-router__',
  'mcp__tg-channel__',
  'mcp__plugin_telegram_',
]

function normalizeUrl(url: string): string {
  return url
    .trim()
    .replace(/\/+$/, '')
    .replace(/^http:\/\/localhost(?=[:/]|$)/i, 'http://127.0.0.1')
}

export function isMagpieGateway(
  baseUrl: string | undefined,
  gatewayUrl: string = DEFAULT_MAGPIE_GATEWAY,
): boolean {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') return false
  return normalizeUrl(baseUrl) === normalizeUrl(gatewayUrl)
}

export function isHiddenByCodeMode(toolName: string): boolean {
  if (HIDDEN_BUILTIN_TOOLS.has(toolName)) return true
  if (toolName.startsWith('mcp__')) {
    return !KEPT_MCP_PREFIXES.some(prefix => toolName.startsWith(prefix))
  }
  return false
}

export function clampTimeout(raw: unknown, fallback: number = DEFAULT_TIMEOUT_MS): number {
  const base = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback
  return Math.max(1000, Math.min(MAX_TIMEOUT_MS, base))
}

/** Claude Code's Bash timeout when a call gives none. */
export const BASH_DEFAULT_TIMEOUT_MS = 120_000

/** A script's Bash call gets a timeout that ends by the script's deadline. */
export function capBashInput(input: Record<string, unknown>, remainingMs: number): Record<string, unknown> {
  const limit = Math.max(1, Math.floor(remainingMs))
  const own = input['timeout']
  const effective = typeof own === 'number' && Number.isFinite(own) && own > 0 ? own : BASH_DEFAULT_TIMEOUT_MS
  return effective <= limit ? input : { ...input, timeout: limit }
}

export function summarizeCodeForUi(code: string): string {
  const firstNonEmpty = code
    .split('\n')
    .map(l => l.trim())
    .find(l => l.length > 0 && !l.startsWith('//'))
  if (!firstNonEmpty) return '(empty script)'
  return firstNonEmpty.length > 80 ? `${firstNonEmpty.slice(0, 79)}…` : firstNonEmpty
}

export const CODE_TOOL_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    code: {
      type: 'string',
      description: 'JavaScript code to execute in the persistent session REPL. Top-level await is supported; the last expression value and any log() calls are returned.',
    },
    description: {
      type: 'string',
      description: 'Clear, concise description of what this script does in active voice, 5-10 words (e.g. "Check which tests fail after the edit"). Shown to the user as the label of this call.',
    },
    timeoutMs: {
      type: 'number',
      description: 'Optional timeout in milliseconds (default 120000, max 600000).',
    },
  },
  required: ['code', 'description'],
  additionalProperties: false,
} as const

export function buildToolDescription(): string {
  return [
    'Execute JavaScript in a persistent session REPL that bridges Claude Code file, shell, search, web, and MCP tools.',
    'Batch multi-step reads, searches, edits, shell commands, and parallel Promise.all() calls into a single script; filter and summarise long outputs inside the script before returning.',
    'Variables and functions persist across calls in the same loop. The last expression value (with top-level Promise properties auto-awaited) and any log() calls are returned; console.* writes to an in-memory ring buffer.',
  ].join(' ')
}

const SHELL_DECL = [
  '/** The shell. Tagged shell template (auto POSIX-quotes string interpolations; arrays expand to multiple args; {raw: s} splices unquoted) or plain string command $(cmd, timeoutMs?). Non-zero exit throws ShellError unless .nothrow() is chained; exit 1 is a normal outcome when the command the line ends with is grep/rg/find/diff/test/[/[[/git diff/git grep. .cwd() and .env() apply to the whole command line. Called right after $ with no await in between, .text()/.lines()/.json() read the whole output, up to 64 MiB, including spilled output files. */',
  'declare function $(strings: TemplateStringsArray, ...values: unknown[]): ShellPromise;',
  'declare function $(cmd: string, timeoutMs?: number): ShellPromise;',
  'declare namespace $ {',
  '  function escape(s: string): string;',
  '  const ShellError: new (out: ShellOutput) => ShellError;',
  '}',
  'interface ShellPromise extends Promise<ShellOutput> {',
  '  nothrow(): ShellPromise;',
  '  throws(on: boolean): ShellPromise;',
  '  quiet(): ShellPromise;',
  '  timeout(ms: number): ShellPromise;',
  '  cwd(dir: string): ShellPromise;',
  '  env(vars: Record<string, string>): ShellPromise;',
  '  text(): Promise<string>;',
  '  lines(): Promise<string[]>;',
  '  json(): Promise<unknown>;',
  '}',
  'interface ShellOutput {',
  '  stdout: string;',
  '  stderr: string;',
  '  exitCode: number | null;',
  '  output: string;',
  '  truncated: boolean;',
  '  whole: boolean;',
  '  file?: string;',
  '  bytes?: number;',
  '  running?: { taskId: string; outputPath: string };',
  '  note?: string;',
  '  error?: string;',
  '  text(): string;',
  '  lines(): string[];',
  '  json(): unknown;',
  '}',
  'interface ShellError extends Error {',
  '  stdout: string;',
  '  stderr: string;',
  '  exitCode: number | null;',
  '  truncated?: boolean;',
  '}',
].join('\n')

const EDIT_DECL = [
  '/** Exact-string file edit. Single form or batch [[old, next], ...] (batch validates all anchors before writing). Throws on zero or ambiguous matches unless {all: true} or {soft: true}. */',
  'declare function edit(path: string, old: string, next: string, opts?: { all?: boolean; soft?: boolean }): Promise<{ ok: boolean; replacements: number; error?: string }>;',
  'declare function edit(path: string, edits: [old: string, next: string][], opts?: { all?: boolean; soft?: boolean }): Promise<{ ok: boolean; replacements: number; error?: string }>;',
].join('\n')

const WRITE_DECL = [
  '/** Writes a whole file; resolves to UTF-8 byte count. */',
  'declare function write(path: string, content: string): Promise<number>;',
].join('\n')

const FILE_DECL = [
  '/** Lazy file handle; relative paths resolve from the session cwd. */',
  'declare function file(path: string): {',
  '  name: string;',
  '  text(): Promise<string>;',
  '  json(): Promise<unknown>;',
  '  lines(): Promise<string[]>;',
  '  exists(): Promise<boolean>;',
  '  /** lines from the 1-based line offset, at most limit */',
  '  slice(offset?: number, limit?: number): Promise<string>;',
  '};',
].join('\n')

const BUILTIN_TOOL_DECLS: ReadonlyArray<readonly [name: string, decl: string]> = [
  ['Read', "declare function Read(input: { file_path: string; offset?: number; limit?: number; pages?: string }): Promise<any>;"],
  ['Write', "declare function Write(input: { file_path: string; content: string }): Promise<any>;"],
  ['Edit', "declare function Edit(input: { file_path: string; old_string: string; new_string: string; replace_all?: boolean }): Promise<any>;"],
  ['Glob', "declare function Glob(input: { pattern: string; path?: string }): Promise<any>;"],
  ['Grep', "declare function Grep(input: { pattern: string; path?: string; glob?: string; type?: string; output_mode?: 'content' | 'files_with_matches' | 'count'; '-n'?: boolean; '-i'?: boolean; '-C'?: number; head_limit?: number; multiline?: boolean }): Promise<any>;"],
  ['Bash', "declare function Bash(input: { command: string; timeout?: number; description?: string; run_in_background?: boolean }): Promise<any>;"],
  ['WebFetch', "declare function WebFetch(input: { url: string; prompt: string }): Promise<any>;"],
  ['WebSearch', "declare function WebSearch(input: { query: string; allowed_domains?: string[]; blocked_domains?: string[] }): Promise<any>;"],
  ['NotebookEdit', "declare function NotebookEdit(input: Record<string, unknown>): Promise<any>;"],
]

const HELPER_TOOL_DEPS: ReadonlyArray<readonly [helper: string, tool: string]> = [
  ['$', 'Bash'],
  ['edit', 'Edit'],
  ['write', 'Write'],
  ['file', 'Read'],
]

export function unavailableHelpers(availableTools?: readonly string[]): string[] {
  if (!availableTools || availableTools.length === 0) return []
  const avail = new Set(availableTools)
  return HELPER_TOOL_DEPS.filter(([, tool]) => !avail.has(tool)).map(([helper]) => helper)
}

export function buildCodeModeDeclarations(availableTools?: readonly string[]): string {
  const hasFilter = Array.isArray(availableTools) && availableTools.length > 0
  const avail = hasFilter ? new Set(availableTools) : null
  const unavailable = unavailableHelpers(availableTools)

  const blocks: string[] = [
    '// The globals of a REPL script, as TypeScript declarations. Only tools available in this session are listed; check tools.list() or searchTools() for MCP and other tools.',
  ]
  if (unavailable.length > 0) {
    blocks.push(`// Not available to you, because you don't have the tools they call: ${unavailable.join(', ')}. Calling one fails.`)
  }
  if (!avail || avail.has('Bash')) blocks.push(SHELL_DECL)
  if (!avail || avail.has('Edit')) blocks.push(EDIT_DECL)
  if (!avail || avail.has('Write')) blocks.push(WRITE_DECL)
  if (!avail || avail.has('Read')) blocks.push(FILE_DECL)

  const toolDecls = BUILTIN_TOOL_DECLS
    .filter(([name]) => !avail || avail.has(name))
    .map(([, decl]) => decl)

  blocks.push([
    '/** Direct async bindings to available session tools (also via tools[name]; tools.list() returns every callable tool name). */',
    ...toolDecls,
    'declare var tools: { [name: string]: (input?: Record<string, unknown>) => Promise<unknown> } & { list(): string[] };',
  ].join('\n'))

  blocks.push([
    "/** Discover hidden or MCP tools by keyword and inspect a tool's description. */",
    'declare function searchTools(query: string, max?: number): Promise<{ name: string; about: string; mcp: boolean }[] | { error: string }>;',
    'declare function describeTool(name: string): Promise<{ name: string; description: string; mcp: boolean } | { error: string }>;',
  ].join('\n'))

  blocks.push([
    '/** Output & utility globals. */',
    '/** The output channel: each call is a line delivered with the result. */',
    'declare function log(...args: unknown[]): void;',
    '/** globalThis, so self.log is log. */',
    'declare const self: typeof globalThis;',
    '/** The first n chars (200 by default) of String(value), with a marker when it cuts; for a $ result that was saved to a file, its size and path first. */',
    'declare function preview(output: ShellOutput | string, n?: number): string;',
    'declare function preview(value: unknown, n?: number): string;',
    '/** Resolves after ms. */',
    'declare function sleep(ms: number): Promise<void>;',
    '/** Not delivered with the result; tail(n) reads the last n lines back. */',
    'declare var console: {',
    '  log(...args: unknown[]): void;',
    '  info(...args: unknown[]): void;',
    '  debug(...args: unknown[]): void;',
    '  warn(...args: unknown[]): void;',
    '  error(...args: unknown[]): void;',
    '  tail(n?: number): string;',
    '  buffer(): string;',
    '  dropped(): number;',
    '};',
    'declare function setTimeout(fn: () => void, ms?: number): number;',
    'declare function clearTimeout(id: number): void;',
    'declare function setInterval(fn: () => void, ms?: number): number;',
    'declare function clearInterval(id: number): void;',
    'declare function atob(data: string): string;',
    'declare function btoa(data: string): string;',
  ].join('\n'))

  return '```ts\n' + blocks.join('\n\n') + '\n```'
}

export const CODE_MODE_DECLARATIONS = buildCodeModeDeclarations()

export function buildSystemPromptSection(
  hiddenTools: readonly string[],
  availableTools?: readonly string[],
): string {
  const hiddenList = hiddenTools.length > 0
    ? hiddenTools.join(', ')
    : 'Bash, Read, Write, Edit, NotebookEdit, WebFetch, WebSearch, and MCP tools'
  const unavailable = unavailableHelpers(availableTools)
  const canShowExample = !unavailable.includes('$') && !unavailable.includes('file') && !unavailable.includes('edit')

  const lines: string[] = [
    '# Code Mode (magpie-code-mode)',
    '',
    `In this \`claude-magpie\` session, Code Mode is active. File, shell, search, web, and external MCP tools (${hiddenList}) are hidden from your top-level tool list and accessed as JavaScript inside \`${CODE_TOOL}\`.`,
    `Always invoke \`${CODE_TOOL}\` using native structured tool calling (function call) — never write \`<${CODE_TOOL}>...\` as raw XML text in your message body, because raw XML tags are not executed by the harness.`,
    'Interactive and orchestration tools that remain directly listed (such as `Agent`, `Skill`, `AskUserQuestion`, `Workflow`, and `mcp__context-memory__notes_write`) are still called directly as normal tools.',
    '',
    "The REPL is one persistent JavaScript context: variables and functions you define in one call are there in the next, so keep results in variables (`const out = await $`…`.text()`) instead of re-reading a file or re-running a command whose output you already hold. Those variables last between calls, but not across a restart, a resume, a fork or a wake: the first result after one of those says so. Top-level `await` works. There is no `import`, `require` or `process`: the context is sealed, and the globals below are how it reaches the machine. The REPL language is always JavaScript, whatever the codebase is written in — run the codebase's own tools (pytest, cargo, go test, …) with `$`.",
    '',
    `What a \`${CODE_TOOL}\` call costs: mostly what it returns, which stays in your context for every later step. About 150 lines of output cost as much as one more call. So search first and print ranges of long files, summarise data files and logs inside the script (counts, shapes, the odd rows), and after an edit return the failing tests and \`git diff --stat\` unless you mean to review the diff. This is about how much you print, not how much you check: write and run tests as you otherwise would.`,
    '',
    'Each call is also a full model round-trip — the whole conversation is re-read before your script runs, and you wait for the reply — while the work inside a script (shell commands, file reads, searches, tool calls) is comparatively free, and runs concurrently when you fan it out with `Promise.all`. So the expensive thing is coming back to decide, not doing more in one go: gather what a decision could plausibly need in the script you are already writing, and come back for another call when the next step depends on what this one shows you.',
    '',
    `A script's output is its last expression's value plus anything it \`self.log(...)\`s along the way. What it returns is added to your context and stays there; the value itself stays in the REPL whether you return it or not. So return what you want to read now, and keep the rest in variables to slice or search later. Each part of what a script returns (each key of a returned object, what it logged) is shown cut to about ${OUTPUT_CHAR_CAP.toLocaleString('en-US')} characters, head and tail kept, with a marker where the middle went; when anything is cut, the uncut text is saved to a file whose path is printed at the top of the output. Promise values inside a returned object are awaited for you (\`({status: $\`git status\`, branches: $\`git branch\`})\` needs no awaits); a promise used inline — concatenated, interpolated, passed to another call — needs \`await\`. \`console.*\` goes to a bounded in-memory ring rather than into your context; \`console.tail(n)\` reads it back.`,
    '',
    "To keep a long output out of your context, return `preview(out)` or `preview(out, 2000)` instead of the output itself: it gives the first characters, and when `out` is an awaited `$` result (not its `.text()` string) whose output the shell tool saved to a file, it starts with the output's size and the file's path.",
    '',
    'Tool calls run as your own calls: your permission rules and working directory apply. A tool call the script starts without awaiting still finishes before the script returns, and a promise rejection nothing handles fails the script.',
  ]

  if (canShowExample) {
    lines.push(
      '',
      'One script can look in several places at once and then act on what it found, for example:',
      '```js',
      'const [defs, uses] = await Promise.all([',
      '  $`rg -l "function retryPolicy" src`.text(),',
      '  $`rg -lF "retryPolicy(" src test`.text(),',
      ']);',
      "const target = defs.trim().split('\\n')[0];",
      "if (!target) throw new Error('nothing defines retryPolicy: not editing');",
      "await edit(target, 'maxAttempts: 3', 'maxAttempts: 5');",
      "({ edited: target, callers: uses.trim().split('\\n').filter(f => f !== target), test: $`bun test`.nothrow() });",
      '```',
    )
  }

  lines.push('', '## Declarations', buildCodeModeDeclarations(availableTools))
  return lines.join('\n')
}
