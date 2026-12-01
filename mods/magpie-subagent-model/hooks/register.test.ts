import type { PromptComposeSection } from 'claude-code'
import { test, expect, mock } from 'claude-code/testing'
import {
  AGENT_TOOL,
  CODEX_SEND_MESSAGE_DENIAL,
  DEFAULT_MAGPIE_GATEWAY,
  SECTION_ID,
  SEND_MESSAGE_TOOL,
  clampEffortForModel,
  isCodexModel,
  isMagpieGateway,
  parseCapabilities,
  parseCapabilitiesIds,
  parseEffortDirective,
  parseModelDirective,
  register,
  resolveMagpieModel,
} from './register'
import { renderRoutingTable } from '../src/routing-table'

const BASE: PromptComposeSection[] = [
  { id: 'intro', text: 'base', scope: 'shared' },
]

const SAMPLE_CAPS = [
  'codex/gpt-6.2-astra=effort,xhigh_effort,max_effort',
  'claude/claude-opus-5-5=effort,xhigh_effort,max_effort',
  'claude/claude-sonnet-5-5=effort,xhigh_effort,max_effort',
  'claude/claude-mythos-5-1=effort,xhigh_effort',
  'claude/claude-mythos-5-2=effort,xhigh_effort,max_effort',
  'hakimi/gemini-4-neon=effort,xhigh_effort',
  'hakimi/gemini-4-argon=effort',
].join(';')

const compose = async (
  $: any,
  on: any,
  env: Record<string, string>,
  sections: PromptComposeSection[] = BASE,
) => {
  mock.env(on, env)
  on('prompt.compose', () => ({ sections }))
  const out = await $.prompt.compose({
    model: 'hakimi/gemini-4-neon',
    promptModel: 'hakimi/gemini-4-neon',
    surfaces: [],
    tools: [],
    outputStyle: null,
    traits: [],
  })
  return out.sections as PromptComposeSection[]
}

const createHarness = (env: Record<string, string>, flagSettings?: unknown, agents: any[] = []) => {
  const hooks: Record<string, any> = {}
  const on: any = (event: string, matcherOrHook: any, hook?: any) => {
    hooks[hook ? `${event}:${matcherOrHook.tool}` : event] = hook ?? matcherOrHook
    return { catch: () => {} }
  }
  register(on, {} as any)
  const $: any = {
    env: { get: async (k: string) => env[k] },
    settings: { read: async () => flagSettings },
    agent: { list: async () => agents },
  }

  const spawn = async (e: Record<string, unknown>, returnedAgentId = 'agent-1') => {
    let forwarded: any = null
    const result = await hooks['agent.spawn']($, { fork: false, tool_use_id: '', ...e }, async (x: any) => {
      forwarded = x
      return { agentId: returnedAgentId, model: x.model }
    })
    return { forwarded, result }
  }

  const step = async (e: Record<string, unknown>) => {
    let seen: any = null
    const gen = hooks['turn.step']($, e, async function* (x: any) {
      seen = x
      return { stopReason: 'end_turn' }
    })
    while (!(await gen.next()).done) {}
    return seen
  }

  const endSession = () => hooks['session.end']($, {}, (x: any) => x)

  // An Agent tool call as the tool.call hook sees it; returns the input the tool runs with.
  const call = async (e: Record<string, unknown>) => {
    let ran: any = null
    await hooks[`tool.call:${AGENT_TOOL}`]($, { tool: AGENT_TOOL, tool_use_id: 'toolu_1', ...e }, async (x: any) => {
      ran = x
      return { result: 'ok' }
    })
    return ran
  }

  // A SendMessage call as the tool.call hook sees it; returns the hook's answer.
  const send = async (e: Record<string, unknown>) =>
    hooks[`tool.call:${SEND_MESSAGE_TOOL}`]($, { tool: SEND_MESSAGE_TOOL, tool_use_id: 'toolu_2', to: 'main', message: 'PING', ...e }, async () => ({ result: 'sent' }))

  const offer = async (e: Record<string, unknown>) =>
    hooks[`tool.offer:${SEND_MESSAGE_TOOL}`]($, { tool: SEND_MESSAGE_TOOL, provider: { plugin: 'engine', tier: 'core' }, for: 'list', ...e }, async () => ({ isOffered: true }))

  return { spawn, step, endSession, offer, call, send }
}

test('native Claude (unset ANTHROPIC_BASE_URL): prompt.compose and agent.spawn untouched', async ($, on) => {
  const sections = await compose($, on, {})
  expect(sections.map(s => s.id)).toEqual(['intro'])

  const h = createHarness({})
  const { forwarded } = await h.spawn({ prompt: '[model codex/gpt-6.2-astra]\n[effort max]\nDo work', model: 'opus' })
  expect(forwarded.model).toBe('opus')
  expect(forwarded.prompt).toBe('[model codex/gpt-6.2-astra]\n[effort max]\nDo work')
  expect((await h.call({ prompt: '[model codex/gpt-6.2-astra]\n[effort max]\nDo work', model: 'opus' })).effort).toBeUndefined()
})

test('native Claude (api.anthropic.com): untouched', async ($, on) => {
  const sections = await compose($, on, { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' })
  expect(sections.map(s => s.id)).toEqual(['intro'])

  const h = createHarness({ ANTHROPIC_BASE_URL: 'https://api.anthropic.com' })
  const { forwarded } = await h.spawn({ prompt: '[model codex/gpt-6.2-astra]\nDo work' })
  expect(forwarded.model).toBeUndefined()
  expect(forwarded.prompt).toBe('[model codex/gpt-6.2-astra]\nDo work')
})

test('claude-magpie: prompt.compose injects routing table and available models', async ($, on) => {
  const sections = await compose($, on, {
    ANTHROPIC_BASE_URL: DEFAULT_MAGPIE_GATEWAY,
    CLAUDE_CODE_MODEL_CAPABILITIES: SAMPLE_CAPS,
  })
  expect(sections.map(s => s.id)).toEqual(['intro', SECTION_ID])
  const text = sections[1]?.text ?? ''
  expect(text).toContain('[model <magpie-model-id>]')
  expect(text).toContain('[effort <low|medium|high|xhigh|max>]')
  expect(text).toContain('## Task routing table')
  expect(text).toContain('`code-change`')
  expect(text).toContain('`gpu-kernel`')
  expect(text).toContain('claude/claude-mythos-5-1')
  expect(text).toContain('`machine-ops`')
  expect(text).toContain('claude/claude-sonnet-5-5')
  expect(text).toContain('`math`')
  expect(text).toContain('codex/gpt-6.2-astra')
  expect(text).toContain('`document-analysis`')
  expect(text).toContain('hakimi/gemini-4-neon')
  expect(text).toContain('Available Magpie models:')
  expect(text).toContain('Workflow script `agent()` call')
  expect(text).not.toContain('## Model aliases in this session')
})

test('claude-magpie: prompt.compose lists what each model alias resolves to', async ($, on) => {
  const sections = await compose($, on, {
    ANTHROPIC_BASE_URL: DEFAULT_MAGPIE_GATEWAY,
    CLAUDE_CODE_MODEL_CAPABILITIES: SAMPLE_CAPS,
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'hakimi/gemini-4-neon[1m]',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude/claude-sonnet-5-5[1m]',
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'codex/gpt-6-astra',
  })
  const text = sections[1]?.text ?? ''
  expect(text).toContain('## Model aliases in this session')
  expect(text).toContain('- `opus` → `hakimi/gemini-4-neon[1m]`')
  expect(text).toContain('- `sonnet` → `claude/claude-sonnet-5-5[1m]`')
  expect(text).toContain('- `haiku` → `codex/gpt-6-astra`')
  expect(text).not.toContain('- `fable` →')
})

test('claude-magpie: [model ...] strips directive and overrides model; an Agent call\'s [effort ...] becomes its effort parameter', async () => {
  const h = createHarness({
    ANTHROPIC_BASE_URL: DEFAULT_MAGPIE_GATEWAY,
    CLAUDE_CODE_MODEL_CAPABILITIES: SAMPLE_CAPS,
  })
  const prompt = '[model claude/claude-sonnet-5-5]\n[effort max]\nCheck server status.'
  expect((await h.call({ prompt, model: 'opus', subagent_type: 'general-purpose' })).effort).toBe('max')

  const { forwarded } = await h.spawn({ prompt, model: 'opus', tool_use_id: 'toolu_1' }, 'agent-ops')
  expect(forwarded.model).toBe('claude/claude-sonnet-5-5')
  expect(forwarded.prompt).toBe('[effort max]\nCheck server status.')
  // The definition carries the level, so no step is rewritten.
  expect((await h.step({ agentId: 'agent-ops', effort: 'medium' })).effort).toBe('medium')

  // No line or a fork leaves the call alone.
  expect((await h.call({ prompt: 'Check server status.' })).effort).toBeUndefined()
  expect((await h.call({ prompt, subagent_type: 'fork' })).effort).toBeUndefined()
})

test('claude-magpie: a level the Agent call names itself stands, and its [effort ...] line follows it', async () => {
  const h = createHarness({
    ANTHROPIC_BASE_URL: DEFAULT_MAGPIE_GATEWAY,
    CLAUDE_CODE_MODEL_CAPABILITIES: SAMPLE_CAPS,
  })
  const ran = await h.call({ prompt: '[model claude/claude-sonnet-5-5]\n[effort xhigh]\nAudit.', effort: 'low' })
  expect(ran.effort).toBe('low')
  expect(ran.prompt).toBe('[model claude/claude-sonnet-5-5]\n[effort low]\nAudit.')
  await h.spawn({ prompt: ran.prompt, tool_use_id: 'toolu_1' }, 'agent-low')
  expect((await h.step({ agentId: 'agent-low', effort: 'low' })).effort).toBe('low')
})

test('claude-magpie: effort is clamped only to a model the call or spawn names', async () => {
  const h = createHarness({
    ANTHROPIC_BASE_URL: DEFAULT_MAGPIE_GATEWAY,
    CLAUDE_CODE_MODEL_CAPABILITIES: SAMPLE_CAPS,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'hakimi/gemini-4-argon',
  })
  // hakimi/gemini-4-argon only advertises `effort` (ceiling high), so max clamps to high,
  // whether the [model ...] line names it or the call's model alias maps to it.
  expect((await h.call({ prompt: '[model hakimi/gemini-4-argon]\n[effort: MAX]\nWrite explanation.' })).effort).toBe('high')
  expect((await h.call({ prompt: '[effort max]\nWrite explanation.', model: 'haiku' })).effort).toBe('high')
  // Without a named model the subagent's own (an agent definition's model, say) is unknown:
  // the level goes as written and Claude Code lowers it for a model that cannot run it.
  expect((await h.call({ prompt: '[effort max]\nWrite explanation.', subagent_type: 'Explore' })).effort).toBe('max')

  const { forwarded } = await h.spawn({ prompt: '[model hakimi/gemini-4-argon]\n[effort: MAX]\nWrite explanation.' }, 'agent-argon')
  expect(forwarded.model).toBe('hakimi/gemini-4-argon')
  expect(forwarded.prompt).toBe('[effort high]\nWrite explanation.')
})

test('claude-magpie: a spawn no Agent call carried the level for is pinned on turn.step, except on Codex', async () => {
  const h = createHarness({
    ANTHROPIC_BASE_URL: DEFAULT_MAGPIE_GATEWAY,
    CLAUDE_CODE_MODEL_CAPABILITIES: SAMPLE_CAPS,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'codex/gpt-6-astra',
  })
  // A plugin's own $.agent.spawn: no Agent call, no tool_use_id.
  await h.spawn({ prompt: '[effort max]\nAudit the cache.', parentModel: 'claude/claude-opus-5-5' }, 'plugin-opus')
  expect((await h.step({ agentId: 'plugin-opus', effort: 'high' })).effort).toBe('max')
  await h.spawn({ prompt: '[effort max]\nAudit the cache.', parentModel: 'codex/gpt-6.2-astra' }, 'plugin-astra')
  expect((await h.step({ agentId: 'plugin-astra', effort: 'high' })).effort).toBe('high')

  // A Workflow agent() on Codex, named by its line or by a tier alias.
  await h.spawn({ prompt: '[model codex/gpt-6.2-astra]\n[effort max]\nDo work.', workflow: { runId: 'wf_1', agentIndex: 1 } }, 'wf-astra')
  expect((await h.step({ agentId: 'wf-astra', effort: 'high' })).effort).toBe('high')
  await h.spawn({ prompt: '[effort low]\nList the files.', model: 'haiku', workflow: { runId: 'wf_1', agentIndex: 2 } }, 'wf-haiku')
  expect((await h.step({ agentId: 'wf-haiku', effort: 'high' })).effort).toBe('high')

  // A Codex subagent from an Agent call gets its level as the call's effort parameter.
  expect((await h.call({ prompt: '[model codex/gpt-6.2-astra]\n[effort max]\nDo work.', model: 'opus' })).effort).toBe('max')
  expect((await h.call({ prompt: '[effort low]\nList the files.', model: 'haiku' })).effort).toBe('low')
})

test('claude-magpie: [model: claude/claude-opus-5-5] resolves [1m] variant from picker', async () => {
  const h = createHarness(
    { ANTHROPIC_BASE_URL: 'http://localhost:3425/' },
    {
      modelPicker: {
        options: [
          { model: 'claude/claude-opus-5-5[1m]' },
          { model: 'codex/gpt-6.2-astra' },
        ],
      },
      env: { CLAUDE_CODE_MODEL_CAPABILITIES: SAMPLE_CAPS },
    },
  )
  const { forwarded } = await h.spawn({ prompt: '[model: claude/claude-opus-5-5]\nReview the diff.' })
  expect(forwarded.model).toBe('claude/claude-opus-5-5[1m]')
  expect(forwarded.prompt).toBe('Review the diff.')
})

test('claude-magpie: unknown model ID or invalid effort is denied', async () => {
  const h = createHarness({
    ANTHROPIC_BASE_URL: DEFAULT_MAGPIE_GATEWAY,
    CLAUDE_CODE_MODEL_CAPABILITIES: SAMPLE_CAPS,
  })
  const badModel = await h.spawn({ prompt: '[model codex/nonexistent-model]\nDo work.' })
  expect(badModel.forwarded).toBeNull()
  expect(badModel.result.deny).toContain('Unknown Magpie model "codex/nonexistent-model"')

  const badEffort = await h.spawn({ prompt: '[model codex/gpt-6.2-astra]\n[effort ultra]\nDo work.' })
  expect(badEffort.forwarded).toBeNull()
  expect(badEffort.result.deny).toContain('Unknown effort level "ultra"')
})

test('claude-magpie: a Workflow agent() is routed by its [model ...] and [effort ...] lines', async () => {
  const h = createHarness({
    ANTHROPIC_BASE_URL: DEFAULT_MAGPIE_GATEWAY,
    CLAUDE_CODE_MODEL_CAPABILITIES: SAMPLE_CAPS,
  })
  const { forwarded } = await h.spawn(
    {
      prompt: '[model claude/claude-opus-5-5]\n[effort high]\nImplement the fix.',
      model: 'opus',
      workflow: { runId: 'wf_1', agentIndex: 1 },
    },
    'wf-agent-1',
  )
  expect(forwarded.model).toBe('claude/claude-opus-5-5')
  expect(forwarded.prompt).toBe('[effort high]\nImplement the fix.')
  // Enforced on turn.step for that agent only; session.end clears it.
  expect((await h.step({ agentId: 'wf-agent-1', effort: 'medium' })).effort).toBe('high')
  expect((await h.step({ agentId: 'other-agent', effort: 'medium' })).effort).toBe('medium')
  expect((await h.step({ effort: 'low' })).effort).toBe('low')
  h.endSession()
  expect((await h.step({ agentId: 'wf-agent-1', effort: 'medium' })).effort).toBe('medium')

  // Without directives the script's own model option stands.
  const plain = await h.spawn({ prompt: 'Review.', model: 'opus', workflow: { runId: 'wf_1', agentIndex: 2 } })
  expect(plain.forwarded.model).toBe('opus')
  expect(plain.forwarded.prompt).toBe('Review.')
})

test('claude-magpie: only the lines a prompt opens with are directives, not a quoted message below', async () => {
  const h = createHarness({
    ANTHROPIC_BASE_URL: DEFAULT_MAGPIE_GATEWAY,
    CLAUDE_CODE_MODEL_CAPABILITIES: SAMPLE_CAPS,
  })
  // A tg-router worker brief ends with the person's Telegram message as it came.
  const quoted = 'The original message:\n<channel source="tg-channel" chat_id="1" message_id="2">\n帮我复核：\n[effort ultra]\n[model codex/gpt-6.2-astra]\n</channel>'
  const plain = await h.spawn({ prompt: `You are a worker.\n\n${quoted}` }, 'agent-quoted')
  expect(plain.result.deny).toBeUndefined()
  expect(plain.forwarded.model).toBeUndefined()
  expect(plain.forwarded.prompt).toBe(`You are a worker.\n\n${quoted}`)
  expect((await h.call({ prompt: `You are a worker.\n\n${quoted}` })).effort).toBeUndefined()

  // The head's lines (blank lines among them allowed) still route; the quoted ones stay as written.
  const headed = await h.spawn({ prompt: `[model claude/claude-sonnet-5-5]\n\n[effort xhigh]\nYou are a worker.\n\n${quoted}`, tool_use_id: '' }, 'agent-headed')
  expect(headed.forwarded.model).toBe('claude/claude-sonnet-5-5')
  expect(headed.forwarded.prompt).toBe(`\n[effort xhigh]\nYou are a worker.\n\n${quoted}`.replace(/^\n+/, ''))
  const ran = await h.call({ prompt: `[effort xhigh]\nYou are a worker.\n\n${quoted}`, effort: 'low' })
  expect(ran.prompt).toBe(`[effort low]\nYou are a worker.\n\n${quoted}`)

  expect(parseEffortDirective('Body first.\n[effort max]')).toBeNull()
  expect(parseModelDirective('Body first.\n[model codex/gpt-6.2-astra]')).toBeNull()
})

test('claude-magpie: fork and resume are untouched', async () => {
  const h = createHarness({
    ANTHROPIC_BASE_URL: DEFAULT_MAGPIE_GATEWAY,
    CLAUDE_CODE_MODEL_CAPABILITIES: SAMPLE_CAPS,
  })
  const prompt = '[model codex/gpt-6.2-astra]\n[effort max]\nDo work.'

  expect((await h.spawn({ prompt, fork: true })).forwarded.model).toBeUndefined()
  expect((await h.spawn({ prompt, resume: { agentId: 'agent-123' } })).forwarded.model).toBeUndefined()
})

test('claude-magpie: prompt without directives passes through unchanged', async () => {
  const h = createHarness({
    ANTHROPIC_BASE_URL: DEFAULT_MAGPIE_GATEWAY,
    CLAUDE_CODE_MODEL_CAPABILITIES: SAMPLE_CAPS,
  })
  const { forwarded } = await h.spawn({
    prompt: 'Normal task mentioning [model foo] and [effort max] inline only.',
    model: 'sonnet',
  })
  expect(forwarded.model).toBe('sonnet')
  expect(forwarded.prompt).toBe('Normal task mentioning [model foo] and [effort max] inline only.')
})

test('unit helpers: directives, capabilities, clamping, routing table', () => {
  expect(parseModelDirective('[model codex/gpt-6.2-astra]\nhello')).toEqual({
    model: 'codex/gpt-6.2-astra',
    prompt: 'hello',
  })
  expect(parseModelDirective('  [model: claude/claude-opus-5-5[1m]]  \n\nbody')).toEqual({
    model: 'claude/claude-opus-5-5[1m]',
    prompt: 'body',
  })
  expect(parseModelDirective('Mentioning [model foo] in prose')).toBeNull()

  expect(parseEffortDirective('[effort high]\nhello')).toMatchObject({ ok: true, effort: 'high' })
  expect(parseEffortDirective('  [effort: XHIGH]  \nhello')).toMatchObject({ ok: true, effort: 'xhigh' })
  expect(parseEffortDirective('[effort bogus]\nhello')).toEqual({ ok: false, raw: 'bogus' })
  expect(parseEffortDirective('inline [effort max] prose')).toBeNull()

  const caps = parseCapabilities(SAMPLE_CAPS)
  expect(caps.maxEffort['hakimi/gemini-4-argon']).toBe('high')
  expect(caps.maxEffort['hakimi/gemini-4-neon']).toBe('xhigh')
  expect(caps.maxEffort['codex/gpt-6.2-astra']).toBe('max')
  expect(parseCapabilitiesIds(SAMPLE_CAPS)).toEqual(caps.ids)

  expect(clampEffortForModel('max', 'hakimi/gemini-4-argon[1m]', caps.maxEffort)).toBe('high')
  expect(clampEffortForModel('max', 'hakimi/gemini-4-neon', caps.maxEffort)).toBe('xhigh')
  expect(clampEffortForModel('max', 'codex/gpt-6.2-astra', caps.maxEffort)).toBe('max')

  expect(resolveMagpieModel('codex/gpt-6.2-astra', { picker: [], capable: [] })).toEqual({
    ok: true,
    id: 'codex/gpt-6.2-astra',
  })
  expect(isMagpieGateway('http://localhost:3425/')).toBe(true)
  expect(isMagpieGateway('https://api.anthropic.com')).toBe(false)

  const table = renderRoutingTable(new Set(['claude/claude-opus-5-5']))
  expect(table).toContain('`claude/claude-opus-5-5` · `high`')
  expect(table).toContain('`codex/gpt-6.2-astra` (unavailable) · `max`')
})

test('claude-magpie: SendMessage is kept from subagents on Codex models only', async () => {
  const agents = [
    { id: 'codex-sub', kind: 'local_agent', model: 'codex/gpt-6.2-astra' },
    { id: 'alias-sub', kind: 'local_agent', model: 'codex/gpt-6-astra' },
    { id: 'opus-sub', kind: 'local_agent', model: 'claude/claude-opus-5-5[1m]' },
    { id: 'codex-mate', kind: 'in_process_teammate', model: 'codex/gpt-6.2-astra' },
  ]
  const h = createHarness({ ANTHROPIC_BASE_URL: DEFAULT_MAGPIE_GATEWAY }, undefined, agents)
  expect(await h.offer({ agentId: 'codex-sub' })).toEqual({ isOffered: false })
  // A call (a fork shows its parent's list) is offered and refused at tool.call with where the result goes.
  expect(await h.offer({ agentId: 'codex-sub', for: 'call' })).toEqual({ isOffered: true })
  expect(await h.send({ agentId: 'codex-sub' })).toEqual({ deny: CODEX_SEND_MESSAGE_DENIAL })
  expect(await h.send({ agentId: 'opus-sub' })).toEqual({ result: 'sent' })
  expect(await h.send({ agentId: 'codex-mate' })).toEqual({ result: 'sent' })
  expect(await h.send({})).toEqual({ result: 'sent' })
  expect(await h.offer({ agentId: 'alias-sub' })).toEqual({ isOffered: false })
  expect(await h.offer({ agentId: 'opus-sub' })).toEqual({ isOffered: true })
  expect(await h.offer({ agentId: 'codex-mate' })).toEqual({ isOffered: true })
  expect(await h.offer({})).toEqual({ isOffered: true })

  // A workflow agent is not in $.agent.list(): its model comes from the spawn.
  await h.spawn({ prompt: '[model codex/gpt-6.1-sol]\nDo work', workflow: { runId: 'wf_1', agentIndex: 1 } }, 'wf-agent')
  expect(await h.offer({ agentId: 'wf-agent' })).toEqual({ isOffered: false })
  await h.spawn({ prompt: 'Do work', model: 'claude/claude-sonnet-5-5' }, 'wf-claude')
  expect(await h.offer({ agentId: 'wf-claude' })).toEqual({ isOffered: true })

  const native = createHarness({}, undefined, agents)
  expect(await native.offer({ agentId: 'codex-sub' })).toEqual({ isOffered: true })
  expect(await native.send({ agentId: 'codex-sub' })).toEqual({ result: 'sent' })

  expect(isCodexModel('codex/gpt-6.2-astra[1m]')).toBe(true)
  expect(isCodexModel('claude/claude-opus-5-5')).toBe(false)
  expect(isCodexModel(undefined)).toBe(false)
})
