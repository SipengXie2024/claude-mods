import { test, expect, mock } from 'claude-code/testing'

const PINNED = `export const meta = { name: 'x', description: 'y' }
await agent('review', { label: 'a', model: 'opus' })
await agent("verify", { model: "opus", schema: S })`

const UNPINNED = `export const meta = { name: 'x', description: 'y', phases: [{ title: 'R', model: 'opus' }] }
await agent('review', { label: 'a', model: 'opus' })
// agent('commented', { model: 'opus' })
await agent('verify', { label: 'b' })`

const workflow = async ($: any, on: any, model: string, script: string, env: Record<string, string> = {}) => {
  let ran = false
  mock.env(on, env)
  on('session.model', () => ({ value: model }))
  on('tool.call', { tool: 'Workflow' }, () => ((ran = true), { result: { taskId: 't' } }))
  const r = await $.tool.call({ tool: 'Workflow', script })
  return { ran, text: String(r.text ?? r.deny ?? '') }
}

test('Fable: every agent() pinned to opus passes', async ($, on) => {
  expect((await workflow($, on, 'claude-fable-5-1', PINNED)).ran).toBe(true)
})

test('Fable: an unpinned agent() is denied with its line', async ($, on) => {
  const r = await workflow($, on, 'claude-fable-5-1', UNPINNED)
  expect(r.ran).toBe(false)
  expect(r.text).toContain('line 4')
  expect(r.text).not.toContain('line 2')
})

test('Mythos: every agent() pinned to opus passes', async ($, on) => {
  expect((await workflow($, on, 'claude-mythos-5-1', PINNED)).ran).toBe(true)
})

test('Mythos: an unpinned agent() is denied with its line', async ($, on) => {
  const r = await workflow($, on, 'claude-mythos-5-1', UNPINNED)
  expect(r.ran).toBe(false)
  expect(r.text).toContain('line 4')
  expect(r.text).toContain('claude-mythos-5-1')
})

test('Opus main loop: unpinned script passes', async ($, on) => {
  expect((await workflow($, on, 'claude-opus-5-5', UNPINNED)).ran).toBe(true)
})

test('claude-magpie: a Fable main loop runs an unpinned script', async ($, on) => {
  const magpie = { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425' }
  expect((await workflow($, on, 'claude/claude-fable-5-2[1m]', UNPINNED, magpie)).ran).toBe(true)
})

test('another gateway: a Fable main loop is still checked', async ($, on) => {
  const relay = { ANTHROPIC_BASE_URL: 'https://relay.example' }
  expect((await workflow($, on, 'claude-fable-5-1', UNPINNED, relay)).ran).toBe(false)
})
