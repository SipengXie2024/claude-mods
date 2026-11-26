import type { Register } from 'claude-code'

/** Main-loop models whose subagents should run on Opus instead of inheriting. */
const PREMIUM = /fable|mythos/i

// claude-magpie sessions (ANTHROPIC_BASE_URL is the Magpie gateway) name every
// subagent's model themselves (magpie-subagent-model), so this mod stays out.
const MAGPIE_GATEWAY = 'http://127.0.0.1:3425'

function isMagpieGateway(baseUrl: string | undefined): boolean {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') return false
  const norm = (u: string) => u.trim().replace(/\/+$/, '').replace(/^http:\/\/localhost(?=[:/]|$)/i, 'http://127.0.0.1')
  return norm(baseUrl) === MAGPIE_GATEWAY
}

export const register: Register = on => {
  // Forks always inherit the parent's model. Workflow agents are left to
  // workflow-opus-guard, which requires the script to pin each one.
  // An explicit non-premium choice (e.g. `haiku`) is kept.
  on('agent.spawn', async ($, e, next) => {
    if (!PREMIUM.test(e.parentModel) || e.fork || e.workflow || (e.model !== undefined && !PREMIUM.test(e.model))) {
      return next(e)
    }
    if (isMagpieGateway(await $.env.get('ANTHROPIC_BASE_URL'))) return next(e)
    return next({ ...e, model: 'opus' })
  }).catch(($, e, next) => next(e))
}
