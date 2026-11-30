import type { EngineInterface, Register } from 'claude-code'

// The advisor is a server-side tool: the API runs it inside the request, so no
// tool.call hook ever sees it and a mod cannot refuse it or drop its tool
// definition. Under a Fable or Mythos loop every consultation pays for a second
// premium model over the whole transcript, so the instructions that push the
// model to consult it are replaced with the sentence Claude Code itself sends to
// contexts that must not use the advisor. Two places carry them: the
// `advisor_tool` reminder injected into a loop's messages, and any advisor
// section of the system prompt (checked per request model).
//
// A subagent follows its own model. Under claude-magpie subagents are routed to
// any model, Mythos 5.1 among them, and Magpie answers each consultation by
// sending the whole conversation to the advisor model again (11-30: 46-55万
// tokens written to the cache per ask, most cut off at 55 s).

/** Models under which the advisor must not be consulted. */
const PREMIUM = /fable|mythos/i
const NEVER = 'Never consult the advisor tool.'

const isAdvisorSection = (s: { id: string; text: string }) =>
  /advisor/i.test(s.id) || /^#\s*Advisor Tool\b/m.test(s.text)

/**
 * The model a loop runs on: the main loop's is the session's; a subagent's is
 * the engine's record of it, else the model its spawn resolved (a Workflow
 * `agent()` subagent is not in `$.agent.list()`).
 */
async function loopModel($: EngineInterface, agentId: string | undefined, spawned: Map<string, string>): Promise<string> {
  if (agentId === undefined) return $.session.model()
  const model = (await $.agent.list()).find(a => a.id === agentId)?.model ?? spawned.get(agentId)
  if (model === undefined) throw new Error(`advisor-guard: no model known for agent ${agentId}`)
  return model
}

export const register: Register = on => {
  const spawned = new Map<string, string>()

  on('agent.spawn', async ($, e, next) => {
    const res = await next(e)
    if (res.agentId !== undefined && res.agentId !== '') spawned.set(res.agentId, res.model)
    return res
  })

  on('prompt.attachment', { type: 'advisor_tool' }, async ($, e, next) => {
    if (!PREMIUM.test(await loopModel($, e.agentId, spawned))) return next(e)
    return { text: `# Advisor Tool\n\n${NEVER}` }
  }).catch(($, e, next) => next(e))

  on('prompt.compose', async ($, e, next) => {
    const out = await next(e)
    if (!PREMIUM.test(e.model)) return out
    return {
      sections: [
        ...out.sections.filter(s => !isAdvisorSection(s)),
        { id: 'advisor-guard:never', text: `# Advisor Tool\n\n${NEVER}`, scope: 'session' as const },
      ],
    }
  }).catch(($, e, next) => next(e))
}
