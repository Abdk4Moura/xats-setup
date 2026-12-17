// The Claude mod reports busy/idle and the last tool call to the daemon.
import './helpers/hermetic.mjs';
import test from 'node:test'
import assert from 'node:assert/strict'
import { __internals, register } from '../assets/claude/mod/hooks/register.js'

function fake() {
  const posts = []
  const $ = {
    clock: { after: () => {}, every: () => {} },
    env: { get: async (name) => name === 'XATS_BASE' ? 'http://127.0.0.1:9100' : undefined },
    http: {
      fetch: async (url, init) => {
        posts.push({ url, body: JSON.parse(init.body) })
        return { status: 200, ok: true, headers: {}, text: '{"ok":true}' }
      },
    },
  }
  return { $, posts }
}
const settle = () => new Promise((resolve) => setImmediate(resolve))
const next = async (e) => ({ passed: e })

test('activity: turn start is busy, tools are reported (throttled), turn complete is idle', async () => {
  __internals.reset()
  __internals.setAgent('agent-1')
  const { $, posts } = fake()
  await __internals.onTurnStartActivity($, { text: 'go', turnId: 't1' }, next)
  await __internals.onToolActivity($, { tool: 'Bash', tool_use_id: 'u1' }, next)
  await __internals.onToolActivity($, { tool: 'Read', tool_use_id: 'u2' }, next)
  const result = await __internals.onTurnCompleteActivity($, { turnId: 't1' }, next)
  assert.deepEqual(result, { passed: { turnId: 't1' } }, 'the turn result passes through untouched')
  await settle()
  assert.ok(posts.every((p) => p.url === 'http://127.0.0.1:9100/api/activity'))
  assert.ok(posts.every((p) => p.body.agent_id === 'agent-1' && p.body.source === 'claude-mod'))
  assert.deepEqual(posts.map((p) => ({ state: p.body.state, tool: p.body.tool })), [
    { state: 'busy', tool: undefined },
    // The second tool inside the throttle window is not posted.
    { state: undefined, tool: 'Bash' },
    { state: 'idle', tool: undefined },
  ])
})

test('activity: a subagent never flips the session idle; no identity means no report', async () => {
  __internals.reset()
  const { $, posts } = fake()
  await __internals.onToolActivity($, { tool: 'Bash' }, next)
  await settle()
  assert.equal(posts.length, 0, 'unresolved identity: nothing to report for')
  __internals.setAgent('agent-1')
  await __internals.onTurnStartActivity($, { text: '', turnId: 't' }, next)
  await __internals.onTurnCompleteActivity($, { turnId: 'sub', agentId: 'sub-1' }, next)
  await settle()
  assert.deepEqual(posts.map((p) => p.body.state), ['busy'])
})

test('activity: the throttle decision is one function', () => {
  __internals.reset()
  assert.deepEqual(__internals.activityReport('busy', 'Bash', 1000), { state: 'busy', tool: 'Bash' })
  assert.equal(__internals.activityReport('busy', 'Read', 1500), null)
  assert.deepEqual(__internals.activityReport(null, 'Edit', 3001), { tool: 'Edit' })
  assert.deepEqual(__internals.activityReport('idle', null, 3002), { state: 'idle' })
})

test('activity hooks are registered and a host without the events still loads the mod', () => {
  const seen = []
  const chain = { catch: () => chain }
  register((event) => { seen.push(event); return chain }, {})
  for (const event of ['tool.call', 'turn.start', 'turn.complete']) assert.ok(seen.includes(event), event)
  const strict = (event) => {
    if (event === 'turn.start' || event === 'turn.complete') throw new Error(`unknown event ${event}`)
    return chain
  }
  assert.doesNotThrow(() => register(strict, {}))
})

test('activity: reports reach the daemon in the order they were made, even when one is slow', async () => {
  __internals.reset()
  __internals.setAgent('agent-1')
  const applied = []
  let calls = 0
  const $ = {
    clock: { after: () => {}, every: () => {} },
    env: { get: async (name) => name === 'XATS_BASE' ? 'http://127.0.0.1:9100' : undefined },
    http: {
      // The daemon handles the first report slowly; it applies each one when
      // it is handled. Fired concurrently, "idle" would be applied before "busy".
      fetch: async (url, init) => {
        const body = JSON.parse(init.body)
        if (calls++ === 0) await new Promise((resolve) => setTimeout(resolve, 100))
        applied.push(body.state ?? `tool:${body.tool}`)
        return { status: 200, ok: true, headers: {}, text: '{"ok":true}' }
      },
    },
  }
  await __internals.onTurnStartActivity($, { text: 'go', turnId: 't1' }, next)
  await __internals.onTurnCompleteActivity($, { turnId: 't1' }, next)
  for (let i = 0; i < 50 && applied.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(applied, ['busy', 'idle'])
})
