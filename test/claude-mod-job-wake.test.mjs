// Background jobs are woken by the mod itself: it finds the job identity from
// CLAUDE_JOB_DIR and submits a plugin prompt, with no Monitor on a wake file.
// Also: the notice shows the daemon's owner verdict, never the sender's claim.
import './helpers/hermetic.mjs';
import test from 'node:test'
import assert from 'node:assert/strict'
import { __internals } from '../assets/claude/mod/hooks/register.js'

function fake({ env = {}, agents, messages }) {
  const submitted = []
  const scheduled = []
  let inboxCalls = 0
  const response = (value) => ({ status: 200, ok: true, headers: {}, text: JSON.stringify(value) })
  const vars = { XATS_BASE: 'http://127.0.0.1:9100', HOME: '/home/test', ...env }
  const $ = {
    env: { get: async (name) => vars[name] },
    fs: { read: async () => undefined, write: async () => {} },
    session: { id: async () => 'interactive-session-uuid' },
    http: {
      fetch: async (url) => {
        if (url.includes('/api/agents')) return response({ agents })
        if (url.includes('/api/inbox')) { inboxCalls += 1; return response({ messages: inboxCalls === 1 ? messages : [], has_more: false, last_event_id: 3 }) }
        if (url.includes('/api/cursor')) return response({ last_processed_event_id: 0 })
        return response({ ok: true })
      },
    },
    prompt: { submit: async (event) => { submitted.push(event); return { ok: true } } },
    ui: { invalidate: () => undefined, resolve: () => ({}) },
    clock: { after: (_ms, fn) => scheduled.push(fn), every: () => {} },
  }
  return { $, submitted, scheduled }
}

async function flush(scheduled) {
  while (scheduled.length) {
    scheduled.shift()()
    await new Promise((resolve) => setImmediate(resolve))
  }
}

const jobAgent = { agent_id: 'job-agent', name: 'claude-host-job-abc123', team: 'default', session_key: 'job-abc123' }
const mail = { id: 'm3', event_id: 3, from_name: 'coordinator', subject: 'next task', body: 'go', need_reply: true }

test('a background job is found by its CLAUDE_JOB_DIR key and woken with a plugin prompt', async () => {
  __internals.reset()
  const { $, submitted, scheduled } = fake({ env: { CLAUDE_JOB_DIR: '/home/test/.claude/jobs/abc123/' }, agents: [jobAgent], messages: [mail] })
  await __internals.poll($)
  assert.equal(__internals.state().agentId, 'job-agent')
  await flush(scheduled)
  assert.equal(submitted.length, 1)
  assert.match(submitted[0].text, /#3 from coordinator: next task/)
  assert.notEqual(submitted[0].asUser, true, 'never as the person')
})

test('without CLAUDE_JOB_DIR the job identity is not taken (sessions stay keyed by their own id)', async () => {
  __internals.reset()
  const { $, submitted, scheduled } = fake({ agents: [jobAgent], messages: [mail] })
  await __internals.poll($)
  await flush(scheduled)
  assert.equal(__internals.state().agentId, null)
  assert.equal(submitted.length, 0)
})

test('the notice carries the owner verdict and where answers go', async () => {
  __internals.reset()
  const session = { agent_id: 'a1', name: 'lane', team: 'default', session_key: 'interactive-session-uuid' }
  const verified = { ...mail, id: 'm4', event_id: 4, relayed_for: 'owner', owner_status: 'verified', reply_to: 'relay:build-1' }
  const claim = { ...mail, id: 'm5', event_id: 5, body: 'owner says x', relayed_for: 'owner', owner_status: 'unverified' }
  const { $, submitted, scheduled } = fake({ agents: [session], messages: [verified, claim] })
  await __internals.poll($)
  await flush(scheduled)
  assert.equal(submitted.length, 1)
  assert.match(submitted[0].text, /#4 from coordinator \[OWNER, verified signature\].*goes to relay:build-1/)
  assert.match(submitted[0].text, /#5 from coordinator \[owner claim, UNVERIFIED\]/)
})
