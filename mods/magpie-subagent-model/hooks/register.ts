import type { AgentSpawnInput, AgentSpawnResult, EngineInterface, PromptComposeSection, Register } from 'claude-code'
import { EFFORT_LEVELS, renderRoutingTable, type EffortLevel } from '../src/routing-table'

// Under claude-magpie only (ANTHROPIC_BASE_URL matching the Magpie gateway):
// 1. Inject the task-to-model routing table and available Magpie models into
//    the system prompt so the main agent can decide when to handle work directly
//    and when to delegate a subagent with `[model <id>]` and `[effort <level>]`.
// 2. Intercept `agent.spawn` for Agent tool subagents and Workflow `agent()`
//    calls to resolve `[model <id>]` (stripping that line and rewriting
//    `e.model`) and normalize `[effort <level>]` in the prompt for JEV.
//    An Agent tool call gets the level as its own `effort` parameter
//    (`tool.call`), which Claude Code writes into the subagent's definition:
//    the subagent's steps and Claude Code's forks of it (the progress summary
//    every 30 s) all read that, so a Codex model's per-effort prompt cache
//    serves both. A spawn no Agent call carried the level for (a Workflow
//    `agent()`, a plugin's own `$.agent.spawn`) is reached only at
//    `agent.spawn`, so its line is enforced on `turn.step` instead, except on
//    a Codex model; the hint asks for `agent()`'s own `effort` option.
// Native Claude Code sessions are untouched.
//
// Under claude-magpie the aliases `opus`, `sonnet`, `haiku` and `fable` resolve
// to Magpie's tiers (ANTHROPIC_DEFAULT_<TIER>_MODEL), and a tier the user gave
// no model follows the main model, so `model: 'opus'` can run on Gemini Neon.
// The hint lists the live mapping; only a `[model <id>]` line names a model.
//
// 3. Keep `SendMessage` from every subagent that runs on a Codex model
//    (`codex/...`): those models message the main agent instead of putting the
//    result in their final report. Teammates keep it, since messages are how a
//    team works. A fork shows its parent's exact tool list, so a fork of a
//    Codex main loop can call it; that call is refused with where the result
//    goes instead.

export const SECTION_ID = 'magpie-subagent-model'
export const DEFAULT_MAGPIE_GATEWAY = 'http://127.0.0.1:3425'

const MODEL_LINE = /^[ \t]*\[model(?::|\s+)\s*([A-Za-z0-9][A-Za-z0-9._/-]*(?:\[1m\])?)\s*\][ \t]*$/m
const EFFORT_LINE = /^[ \t]*\[effort(?::|\s+)\s*([A-Za-z0-9._-]+)\s*\][ \t]*$/mi
const MODEL_LINE_ALONE = new RegExp(MODEL_LINE.source)
const EFFORT_LINE_ALONE = new RegExp(EFFORT_LINE.source, 'i')
const ONE_M = /\[1m\]$/i
const CODEX_MODEL = /^codex\//i
export const SEND_MESSAGE_TOOL = 'SendMessage'
export const AGENT_TOOL = 'Agent'
export const CODEX_SEND_MESSAGE_DENIAL =
  'A subagent on a Codex model does not send messages: put what you would send in your final report, which is what the agent that started you reads.'
const TIERS = ['opus', 'sonnet', 'haiku', 'fable'] as const
export type TierMap = Partial<Record<(typeof TIERS)[number], string>>

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').replace(/^http:\/\/localhost(?=[:/]|$)/i, 'http://127.0.0.1')
}

export function isMagpieGateway(baseUrl: string | undefined, gatewayUrl: string = DEFAULT_MAGPIE_GATEWAY): boolean {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') return false
  return normalizeUrl(baseUrl) === normalizeUrl(gatewayUrl)
}

export interface ParsedModelDirective {
  model: string
  prompt: string
}

/**
 * Where a prompt's head ends: the run of `[model ...]` and `[effort ...]` lines
 * it opens with, blank lines among them included. Only these are directives: a
 * brief can quote a person's message further down (tg-router appends the
 * Telegram text as it came), and a line there is that person's text.
 */
function headEnd(prompt: string): number {
  let pos = 0
  while (pos < prompt.length) {
    const nl = prompt.indexOf('\n', pos)
    const line = prompt.slice(pos, nl === -1 ? prompt.length : nl).replace(/\r$/, '')
    if (line.trim() !== '' && !MODEL_LINE_ALONE.test(line) && !EFFORT_LINE_ALONE.test(line)) break
    pos = nl === -1 ? prompt.length : nl + 1
  }
  return pos
}

/** Extract a `[model <id>]` or `[model: <id>]` line of the prompt's head and return the cleaned prompt. */
export function parseModelDirective(prompt: string): ParsedModelDirective | null {
  const m = MODEL_LINE.exec(prompt.slice(0, headEnd(prompt)))
  if (!m) return null
  const model = m[1]!.trim()
  const before = prompt.slice(0, m.index)
  let after = prompt.slice(m.index + m[0].length)
  if (after.startsWith('\r\n')) after = after.slice(2)
  else if (after.startsWith('\n')) after = after.slice(1)
  const cleaned = (before + after).replace(/^\n+/, '')
  return { model, prompt: cleaned }
}

export type ParsedEffortDirective =
  | { ok: true; effort: EffortLevel; rawLine: string; index: number }
  | { ok: false; raw: string }

/** Parse an `[effort <level>]` or `[effort: <level>]` line of the prompt's head (does not strip it). */
export function parseEffortDirective(prompt: string): ParsedEffortDirective | null {
  const m = EFFORT_LINE.exec(prompt.slice(0, headEnd(prompt)))
  if (!m) return null
  const raw = m[1]!.trim().toLowerCase()
  if ((EFFORT_LEVELS as readonly string[]).includes(raw)) {
    return { ok: true, effort: raw as EffortLevel, rawLine: m[0], index: m.index }
  }
  return { ok: false, raw: m[1]!.trim() }
}

function replaceEffortLine(prompt: string, effort: EffortLevel): string {
  const end = headEnd(prompt)
  return prompt.slice(0, end).replace(EFFORT_LINE, `[effort ${effort}]`) + prompt.slice(end)
}

/** A Magpie model ID of the Codex subscription (`codex/gpt-6.2-astra`, `[1m]` or not). */
export function isCodexModel(model: string | undefined): boolean {
  return typeof model === 'string' && CODEX_MODEL.test(model.trim())
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export interface ParsedCapabilities {
  ids: string[]
  maxEffort: Record<string, EffortLevel>
}

/** Parse Magpie model IDs and maximum supported effort from `CLAUDE_CODE_MODEL_CAPABILITIES`. */
export function parseCapabilities(caps: string | undefined): ParsedCapabilities {
  const ids: string[] = []
  const maxEffort: Record<string, EffortLevel> = {}
  if (typeof caps !== 'string' || caps.trim() === '') return { ids, maxEffort }
  for (const entry of caps.split(';')) {
    const eq = entry.indexOf('=')
    if (eq <= 0) continue
    const id = entry.slice(0, eq).trim().replace(ONE_M, '')
    if (id === '') continue
    if (!ids.includes(id)) ids.push(id)
    const flags = entry
      .slice(eq + 1)
      .split(',')
      .map(s => s.trim())
    if (flags.includes('max_effort')) maxEffort[id] = 'max'
    else if (flags.includes('xhigh_effort')) maxEffort[id] = 'xhigh'
    else if (flags.includes('effort')) maxEffort[id] = 'high'
  }
  return { ids, maxEffort }
}

/** Parse Magpie model IDs from `CLAUDE_CODE_MODEL_CAPABILITIES` (`id=cap1,cap2;...`). */
export function parseCapabilitiesIds(caps: string | undefined): string[] {
  return parseCapabilities(caps).ids
}

export interface MagpieCatalog {
  /** Exact IDs offered by Magpie's picker (may include `[1m]` suffix). */
  picker: string[]
  /** Bare IDs from `CLAUDE_CODE_MODEL_CAPABILITIES` (without `[1m]`). */
  capable: string[]
  /** Max supported effort per bare model ID when advertised in capabilities. */
  maxEffort?: Record<string, EffortLevel>
}

export function buildMagpieCatalog(flagSettings: unknown, envCaps: string | undefined): MagpieCatalog {
  const picker: string[] = []
  let caps: string | undefined
  if (isRecord(flagSettings)) {
    const mp = flagSettings['modelPicker']
    if (isRecord(mp) && Array.isArray(mp['options'])) {
      for (const o of mp['options']) {
        if (isRecord(o) && typeof o['model'] === 'string' && o['model'].trim() !== '') {
          picker.push(o['model'].trim())
        }
      }
    }
    const env = flagSettings['env']
    if (isRecord(env) && typeof env['CLAUDE_CODE_MODEL_CAPABILITIES'] === 'string') {
      caps = env['CLAUDE_CODE_MODEL_CAPABILITIES']
    }
  }
  if (caps === undefined) caps = envCaps
  const parsed = parseCapabilities(caps)
  return { picker, capable: parsed.ids, maxEffort: parsed.maxEffort }
}

/** Clamp requested effort to the model's advertised ceiling when known. */
export function clampEffortForModel(
  effort: EffortLevel,
  modelId: string | undefined,
  maxEffort: Record<string, EffortLevel> | undefined,
): EffortLevel {
  if (!modelId || !maxEffort) return effort
  const bare = modelId.trim().replace(ONE_M, '')
  const ceiling = maxEffort[bare]
  if (!ceiling) return effort
  const reqIdx = EFFORT_LEVELS.indexOf(effort)
  const capIdx = EFFORT_LEVELS.indexOf(ceiling)
  return reqIdx > capIdx ? ceiling : effort
}

/**
 * Resolve a requested model ID against Magpie's catalog.
 * Returns `{ ok: true, id }` with the picker's exact ID (preserving `[1m]` when offered),
 * or `{ ok: false, available }` when the catalog is non-empty and does not contain the ID.
 */
export function resolveMagpieModel(
  requested: string,
  catalog: MagpieCatalog,
): { ok: true; id: string } | { ok: false; available: string[] } {
  const trimmed = requested.trim()
  const bare = trimmed.replace(ONE_M, '')
  const allBare = new Set<string>([
    ...catalog.picker.map(id => id.replace(ONE_M, '')),
    ...catalog.capable,
  ])

  // If the session exposes no catalog at all, pass the explicit ID straight through to Magpie.
  if (allBare.size === 0) {
    return { ok: true, id: trimmed }
  }

  // Exact match in picker wins first (e.g. caller explicitly wrote `[1m]` or bare).
  if (catalog.picker.includes(trimmed)) {
    return { ok: true, id: trimmed }
  }
  // If caller wrote bare ID and picker offers `[1m]` variant, prefer the picker ID.
  if (!ONE_M.test(trimmed)) {
    const with1m = catalog.picker.find(id => id.replace(ONE_M, '') === bare)
    if (with1m !== undefined) return { ok: true, id: with1m }
  }
  if (allBare.has(bare)) {
    return { ok: true, id: trimmed }
  }
  return { ok: false, available: [...allBare] }
}

/** Keep the aliases whose `ANTHROPIC_DEFAULT_<TIER>_MODEL` names a model. */
export function buildTierMap(raw: Record<(typeof TIERS)[number], string | undefined>): TierMap {
  const tiers: TierMap = {}
  for (const t of TIERS) {
    const v = raw[t]
    if (typeof v === 'string' && v.trim() !== '') tiers[t] = v.trim()
  }
  return tiers
}

export function buildHintText(catalog: MagpieCatalog, tiers: TierMap = {}): string {
  const models = [...new Set([
    ...catalog.picker.map(id => id.replace(ONE_M, '')),
    ...catalog.capable,
  ])]
  const availableSet = new Set(models)
  const lines = [
    '# Subagent Model Routing & Override (claude-magpie)',
    '',
    'In this `claude-magpie` session you can choose when to work directly and when to delegate to a subagent on any Magpie model:',
    '- Handle straightforward lookups, small edits, or tasks that already match your own model directly.',
    '- When a task clearly fits a stronger specialist model below, benefits from an isolated context, or needs an independent second-model review, delegate via the `Agent` tool.',
    '',
    '## How to target any Magpie model & effort',
    '',
    'Place standalone directive lines at the top of the `Agent` tool `prompt`, or at the top of the prompt string of each Workflow script `agent()` call (do not use `[model ...]` with `subagent_type: "fork"`):',
    '',
    '    [model <magpie-model-id>]',
    '    [effort <low|medium|high|xhigh|max>]',
    '',
    'The plugin strips `[model ...]`, routes the subagent to that Magpie model (keeping `[1m]` when offered), and turns `[effort ...]` into the `Agent` tool\'s `effort` parameter, the subagent\'s effort for its whole run. In a Workflow script give each `agent()` call its effort as the `effort` option (`agent(prompt, { effort: \'xhigh\' })`) rather than an `[effort ...]` line: on a Codex model (`codex/...`) such a line has no effect. `[model ...]` overrides the `Agent` `model` parameter and the `agent()` `model` option.',
    '',
    '## Task routing table',
    '',
    renderRoutingTable(availableSet),
  ]
  const aliasLines = TIERS.filter(t => tiers[t] !== undefined).map(t => `- \`${t}\` → \`${tiers[t]}\``)
  if (aliasLines.length > 0) {
    lines.push(
      '',
      '## Model aliases in this session',
      '',
      'The aliases below (in the `Agent` `model` parameter, an `agent()` `model` option or an agent definition) resolve to these Magpie models, whatever Claude model the alias names. To run a specific model, write its ID in a `[model ...]` line.',
      '',
      ...aliasLines,
    )
  }
  if (models.length > 0) {
    lines.push('', `Available Magpie models: ${models.join(', ')}`)
  }
  return lines.join('\n')
}

/** The session's Magpie models and their effort ceilings, from the flag settings' picker and `CLAUDE_CODE_MODEL_CAPABILITIES`. */
async function readCatalog($: EngineInterface): Promise<MagpieCatalog> {
  let flagSettings: unknown
  try {
    flagSettings = await $.settings.read({ source: 'flag' })
  } catch {
    flagSettings = undefined
  }
  return buildMagpieCatalog(flagSettings, await $.env.get('CLAUDE_CODE_MODEL_CAPABILITIES'))
}

/** The session's tier aliases as Magpie names them (`ANTHROPIC_DEFAULT_<TIER>_MODEL`). */
async function readTierMap($: EngineInterface): Promise<TierMap> {
  return buildTierMap({
    opus: await $.env.get('ANTHROPIC_DEFAULT_OPUS_MODEL'),
    sonnet: await $.env.get('ANTHROPIC_DEFAULT_SONNET_MODEL'),
    haiku: await $.env.get('ANTHROPIC_DEFAULT_HAIKU_MODEL'),
    fable: await $.env.get('ANTHROPIC_DEFAULT_FABLE_MODEL'),
  })
}

/** A tier alias (`opus`, `haiku[1m]`, …) as the Magpie model it maps to; any other ID as given. */
async function tierModel($: EngineInterface, model: string | undefined): Promise<string | undefined> {
  const tier = model?.trim().replace(ONE_M, '').toLowerCase()
  if (tier === undefined || !(TIERS as readonly string[]).includes(tier)) return model
  return (await readTierMap($))[tier as (typeof TIERS)[number]] ?? model
}

/** A Codex subagent (teammates excluded): the engine's record names the resolved ID, a Workflow agent has none and uses the spawn's. */
async function isCodexSubagent($: EngineInterface, agentId: string, agentModels: Map<string, string>): Promise<boolean> {
  const info = (await $.agent.list()).find(a => a.id === agentId)
  if (info?.kind === 'in_process_teammate') return false
  return isCodexModel(info?.model ?? agentModels.get(agentId))
}

/**
 * Apply a spawn's `[model ...]` and `[effort ...]` lines. A spawn whose Agent
 * call did not carry the level as its `effort` parameter (`levelCalls`: a
 * Workflow `agent()`, a plugin's own `$.agent.spawn`) gets it pinned on
 * `turn.step` in `agentEfforts`, except on a Codex model, whose prompt cache
 * is kept per effort: Claude Code's progress-summary forks of the subagent do
 * not pass `turn.step`, so a pinned level would make each of them recompute
 * the conversation uncached.
 */
async function routeSpawn(
  $: EngineInterface,
  e: AgentSpawnInput,
  next: (e: AgentSpawnInput) => Promise<AgentSpawnResult>,
  agentEfforts: Map<string, EffortLevel>,
  levelCalls: Set<string>,
): Promise<AgentSpawnResult> {
  // A fork always inherits the parent's model and a resume keeps its content.
  // A workflow agent's prompt and model rewrites apply (Claude Code 2.1.332).
  if (e.fork || e.resume !== undefined) return next(e)
  if (typeof e.prompt !== 'string') return next(e)

  const modelDir = parseModelDirective(e.prompt)
  const promptAfterModel = modelDir ? modelDir.prompt : e.prompt
  const effortDir = parseEffortDirective(promptAfterModel)

  if (modelDir === null && effortDir === null) return next(e)

  if (effortDir !== null && !effortDir.ok) {
    return {
      deny: `Unknown effort level "${effortDir.raw}" in [effort ...] directive. Valid levels: ${EFFORT_LEVELS.join(', ')}`,
    }
  }

  const catalog = await readCatalog($)

  let nextModel = e.model
  if (modelDir !== null) {
    const resolved = resolveMagpieModel(modelDir.model, catalog)
    if (!resolved.ok) {
      return {
        deny: `Unknown Magpie model "${modelDir.model}" in [model ...] directive. Available models: ${resolved.available.join(', ')}`,
      }
    }
    nextModel = resolved.id
  }

  let nextPrompt = promptAfterModel
  let pinnedEffort: EffortLevel | undefined
  const viaCall = levelCalls.delete(e.tool_use_id)
  if (effortDir !== null && effortDir.ok) {
    // Only a model the spawn names is known here (an agent definition's own
    // model is not); Claude Code lowers a level the model cannot run.
    const named = nextModel !== undefined ? await tierModel($, nextModel) : undefined
    const effort = clampEffortForModel(effortDir.effort, named, catalog.maxEffort)
    nextPrompt = replaceEffortLine(nextPrompt, effort)
    if (!viaCall && !isCodexModel(named ?? e.parentModel)) pinnedEffort = effort
  }

  const res = await next({
    ...e,
    ...(nextModel !== undefined ? { model: nextModel } : {}),
    prompt: nextPrompt,
  })

  if (pinnedEffort !== undefined && res && 'agentId' in res && typeof res.agentId === 'string' && res.agentId !== '') {
    agentEfforts.set(res.agentId, pinnedEffort)
  }
  return res
}

export const register: Register = (on, options) => {
  const configuredGateway = typeof options?.gatewayUrl === 'string' && options.gatewayUrl.trim() !== ''
    ? options.gatewayUrl.trim()
    : DEFAULT_MAGPIE_GATEWAY

  const agentEfforts = new Map<string, EffortLevel>()
  const agentModels = new Map<string, string>()
  // Agent calls (by tool_use_id) whose level went in as their `effort` parameter.
  const levelCalls = new Set<string>()

  on('prompt.compose', async ($, e, next) => {
    const out = await next(e)
    const baseUrl = await $.env.get('ANTHROPIC_BASE_URL')
    if (!isMagpieGateway(baseUrl, configuredGateway)) return out
    if (out.sections.some(s => s.id === SECTION_ID)) return out
    const catalog = await readCatalog($)
    const tiers = await readTierMap($)
    const section: PromptComposeSection = {
      id: SECTION_ID,
      text: buildHintText(catalog, tiers),
      scope: 'session',
    }
    return { sections: [...out.sections, section] }
  }).catch(($, e, next) => next(e))

  on('agent.spawn', async ($, e, next) => {
    const baseUrl = await $.env.get('ANTHROPIC_BASE_URL')
    if (!isMagpieGateway(baseUrl, configuredGateway)) return next(e)

    const res = await routeSpawn($, e, next, agentEfforts, levelCalls)
    // Every subagent's model, also of the forks and resumes this hook does
    // not route, for the SendMessage offer.
    if (!e.isTeammate && res && 'agentId' in res && typeof res.agentId === 'string' && res.agentId !== '') {
      agentModels.set(res.agentId, res.model)
    }
    return res
  }).catch(($, e, next) => next(e))

  // An Agent tool call's `[effort ...]` line becomes the call's own `effort`
  // parameter, clamped to the model the call names (Claude Code lowers a level
  // the subagent's model cannot run). A level the call names itself stands and
  // the line is set to it, so JEV reads the level the definition carries. An
  // unknown level is left to agent.spawn, which refuses it.
  on('tool.call', { tool: AGENT_TOOL }, async ($, e, next) => {
    if (typeof e.prompt !== 'string' || e.subagent_type === 'fork') return next(e)
    if (!isMagpieGateway(await $.env.get('ANTHROPIC_BASE_URL'), configuredGateway)) return next(e)
    const modelDir = parseModelDirective(e.prompt)
    const effortDir = parseEffortDirective(modelDir ? modelDir.prompt : e.prompt)
    if (effortDir === null || !effortDir.ok) return next(e)
    levelCalls.add(e.tool_use_id)
    if (e.effort !== undefined) return next({ ...e, prompt: replaceEffortLine(e.prompt, e.effort as EffortLevel) })
    const catalog = await readCatalog($)
    const named = modelDir ? resolveMagpieModel(modelDir.model, catalog) : null
    const runsOn = named?.ok ? named.id : typeof e.model === 'string' ? await tierModel($, e.model) : undefined
    return next({ ...e, effort: clampEffortForModel(effortDir.effort, runsOn, catalog.maxEffort) })
  })

  // A Codex subagent is not listed SendMessage. A fork shows its parent's exact
  // tool list, so a fork of a Codex main loop can still call it: the call goes
  // on to tool.call, which tells the model where its result goes instead.
  on('tool.offer', { tool: SEND_MESSAGE_TOOL }, async ($, e, next) => {
    if (e.agentId === undefined || e.for === 'call') return next(e)
    if (!isMagpieGateway(await $.env.get('ANTHROPIC_BASE_URL'), configuredGateway)) return next(e)
    return (await isCodexSubagent($, e.agentId, agentModels)) ? { isOffered: false } : next(e)
  })

  on('tool.call', { tool: SEND_MESSAGE_TOOL }, async ($, e, next) => {
    if (e.agentId === undefined) return next(e)
    if (!isMagpieGateway(await $.env.get('ANTHROPIC_BASE_URL'), configuredGateway)) return next(e)
    if (!(await isCodexSubagent($, e.agentId, agentModels))) return next(e)
    return { deny: CODEX_SEND_MESSAGE_DENIAL }
  })

  on('turn.step', async function* ($, e, next) {
    const pinned = e.agentId !== undefined ? agentEfforts.get(e.agentId) : undefined
    return yield* next(pinned !== undefined ? { ...e, effort: pinned } : e)
  })

  on('session.end', ($, e, next) => {
    agentEfforts.clear()
    agentModels.clear()
    levelCalls.clear()
    return next(e)
  })
}
