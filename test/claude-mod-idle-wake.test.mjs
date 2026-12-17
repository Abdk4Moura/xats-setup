import './helpers/hermetic.mjs';
// Reproduces build-1, 2026-12-16: a Claude session whose turn a Stop hook kept
// blocking left one local delivery attempt "unknown" (the native submit got no
// answer while the turn was held). Same-generation unknown blocks every later
// hint by design (no blind resubmit), so the session went idle with mail it
// never read, and senders only saw poked:false. The idle wake hands such a
// session one body-free notice; the sender sees the backlog.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { buildSync } from 'esbuild'
import { __internals as mod } from '../assets/claude/mod/hooks/register.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(root, 'package.json'))
let deps = true
try { require.resolve('fastify'); require.resolve('better-sqlite3') } catch { deps = false }

test('a session idle after a blocked turn is woken for the mail it never read; the sender sees the backlog', { skip: !deps, timeout: 30000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-idle-wake-'))
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction')
  const bundle = path.join(dir, 'server.mjs')
  buildSync({ stdin: { contents: `export { buildServer } from './daemon/src/daemon/server.ts';`, resolveDir: root, loader: 'ts' },
    outfile: bundle, bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent' })
  const { buildServer } = await import(pathToFileURL(bundle).href)
  const app = await buildServer({ dbPath: path.join(dir, 'data.db'), localDevice: 'local-test' })
  const base = await app.listen({ port: 0, host: '127.0.0.1' })
  mod.reset()
  t.after(async () => { mod.reset(); await app.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) })
  const post = async (url, body, token) => {
    const res = await fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { 'x-xats-delivery-token': token } : {}) }, body: JSON.stringify(body) })
    return { status: res.status, data: await res.json() }
  }
  const get = async (url, token) => {
    const res = await fetch(base + url, { headers: token ? { 'x-xats-delivery-token': token } : {} })
    return { status: res.status, data: await res.json() }
  }

  const me = await post('/api/register', { name: 'claude-lane', team: 'default', agent_type: 'claude-code', session_key: 'lane-session', bind_mcp: true, local_delivery: true })
  assert.equal(me.status, 200)
  const token = me.data.local_delivery.token
  await post('/api/register', { name: 'coordinator', team: 'default', agent_type: 'custom' })
  const send = (body) => post('/api/send', { from: { name: 'coordinator', team: 'default' }, to: { name: 'claude-lane' }, body })

  // The blocked turn: the first hint's submit gets no answer, so it is "unknown".
  await send('first order')
  const [hint] = (await get('/api/local-delivery/wait?timeout_ms=0', token)).data.hints
  assert.ok(hint, 'a hint was handed out')
  assert.equal((await post('/api/local-delivery/ack', { attempt_id: hint.attempt_id, stage: 'unknown' }, token)).status, 200)
  await send('second order')
  await send('third order')
  // The stall: same-generation unknown blocks every later hint.
  assert.deepEqual((await get('/api/local-delivery/wait?timeout_ms=0', token)).data.hints ?? [], [], 'later mail is held behind the unknown attempt')

  // The mod, as the session sees it: a turn starts (a Stop hook loops it), then completes and the session is idle.
  const submits = []
  const timers = []
  const $ = {
    env: { get: async (key) => (key === 'XATS_BASE' ? base : undefined) },
    http: { fetch: async (url, init) => { const r = await fetch(url, init); return { ok: r.ok, status: r.status, text: await r.text() } } },
    prompt: { submit: async (value) => { submits.push(value); return { text: value.text } } },
    clock: { after: (ms, fn) => timers.push({ ms, fn }), every: () => {} },
    ui: { invalidate: () => {} },
  }
  mod.setAgent(me.data.agent_id, 'claude-lane')
  const next = async (e) => e
  await mod.onTurnStartActivity($, { text: '', turnId: 't1' }, next)
  assert.equal(await mod.idleWake($, Date.now() + 10 * 60_000), 'skip', 'never while a turn runs')
  await mod.onTurnCompleteActivity($, { turnId: 't1' }, next)
  assert.ok(timers.some((x) => x.ms > 30_000), 'a wake check is scheduled after the idle grace')
  assert.equal(await mod.idleWake($, Date.now()), 'grace', 'not the instant the turn ends')

  // Past the grace, with mail that waited: one notice, body-free, pointing at get_inbox.
  const later = Date.now() + 2 * 60_000
  assert.equal(await mod.idleWake($, later), 'host-queued')
  assert.equal(submits.length, 1)
  assert.match(submits[0].text, /idle with 3 unread/)
  assert.match(submits[0].text, /from coordinator/)
  assert.match(submits[0].text, /get_inbox/)
  assert.doesNotMatch(submits[0].text, /second order/, 'the notice carries no bodies')
  assert.equal(await mod.idleWake($, later + 1000), 'woken', 'once per backlog, not on every check')

  // The sender, meanwhile, sees a backlog and an idle recipient, not a silent poke result.
  await new Promise((r) => setTimeout(r, 100))
  const Database = require('better-sqlite3')
  const db = new Database(path.join(dir, 'data.db'))
  db.prepare(`UPDATE messages SET sent_at = ? WHERE body IN ('first order','second order','third order')`).run(new Date(Date.now() - 25 * 60_000).toISOString())
  db.close()
  const fourth = await send('fourth order')
  assert.equal(fourth.status, 200)
  assert.equal(fourth.data.recipient_unread.unread, 4)
  assert.ok(fourth.data.recipient_unread.oldest_unread_min >= 25)
  assert.equal(fourth.data.recipient_activity.state, 'idle', 'the mod reported idle at the end of the turn')
  assert.match(fourth.data.delivery_warning, /^unread for 2\d min \(4 messages not read\), recipient idle for \d+ min$/)

  // Newer mail wakes again; once the session reads its inbox nothing is left to wake for.
  assert.equal(await mod.idleWake($, Date.now() + 2 * 60_000), 'host-queued')
  assert.match(submits[1].text, /idle with 4 unread/)
  const read = await get('/api/inbox?team=default&name=claude-lane')
  assert.equal(read.data.messages.length, 4)
  assert.equal(await mod.idleWake($, Date.now() + 20 * 60_000), 'none')
  const after = await send('fifth order')
  assert.equal(after.data.delivery_warning, undefined, 'fresh unread mail is not a warning')
})

// 2026-12-17: the idle notice kept listing the same nine messages to a session
// that had handled them: three old ones its implicit get_inbox never reached
// (the cursor was far behind) and six the host had delivered natively without a
// confirmed receipt. get_inbox walked the cursor while the notice used the read
// receipts, so reading never cleared the notice, and it repeated every 15 min.
// One unread rule now drives both: get_inbox returns exactly the unread mail
// and moves the cursor over everything read, and a notice is never repeated for
// mail it already listed.
test('a session reads its inbox and the idle notice no longer lists that mail; an unchanged set is never repeated', { skip: !deps, timeout: 30000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-idle-unread-'))
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction')
  const bundle = path.join(dir, 'server.mjs')
  buildSync({ stdin: { contents: `export { buildServer } from './daemon/src/daemon/server.ts';`, resolveDir: root, loader: 'ts' },
    outfile: bundle, bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent' })
  const { buildServer } = await import(pathToFileURL(bundle).href)
  const app = await buildServer({ dbPath: path.join(dir, 'data.db'), localDevice: 'local-test' })
  const base = await app.listen({ port: 0, host: '127.0.0.1' })
  mod.reset()
  t.after(async () => { mod.reset(); await app.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) })
  const post = async (url, body, token) => {
    const res = await fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { 'x-xats-delivery-token': token } : {}) }, body: JSON.stringify(body) })
    return { status: res.status, data: await res.json() }
  }
  const get = async (url, token) => {
    const res = await fetch(base + url, { headers: token ? { 'x-xats-delivery-token': token } : {} })
    return { status: res.status, data: await res.json() }
  }
  const me = await post('/api/register', { name: 'claude-lead', team: 'default', agent_type: 'claude-code', session_key: 'lead-session', bind_mcp: true, local_delivery: true })
  const token = me.data.local_delivery.token
  await post('/api/register', { name: 'lane', team: 'default', agent_type: 'custom' })
  const send = (body) => post('/api/send', { from: { name: 'lane', team: 'default' }, to: { name: 'claude-lead' }, body })

  // One report whose body the host confirmed into the session, two it never confirmed.
  await send('report delivered and confirmed')
  const [hint] = (await get('/api/local-delivery/wait?timeout_ms=0', token)).data.hints
  assert.equal((await post('/api/local-delivery/ack', { attempt_id: hint.attempt_id, stage: 'host-queued', delivered: 'body' }, token)).status, 200)
  await send('report written, never confirmed')
  await send('old report the cursor never reached')
  const Database = require('better-sqlite3')
  const db = new Database(path.join(dir, 'data.db'))
  db.prepare(`UPDATE messages SET sent_at = ?`).run(new Date(Date.now() - 30 * 60_000).toISOString())
  db.close()

  const submits = []
  const $ = {
    env: { get: async (key) => (key === 'XATS_BASE' ? base : undefined) },
    http: { fetch: async (url, init) => { const r = await fetch(url, init); return { ok: r.ok, status: r.status, text: await r.text() } } },
    prompt: { submit: async (value) => { submits.push(value); return { text: value.text } } },
    clock: { after: () => {}, every: () => {} },
    ui: { invalidate: () => {} },
  }
  mod.setAgent(me.data.agent_id, 'claude-lead')
  const next = async (e) => e
  await mod.onTurnStartActivity($, { text: '', turnId: 't1' }, next)
  await mod.onTurnCompleteActivity($, { turnId: 't1' }, next)
  const now = Date.now()
  assert.equal(await mod.idleWake($, now + 2 * 60_000), 'host-queued')
  assert.match(submits[0].text, /idle with 2 unread/, 'the confirmed report is not listed')

  // The same set is never listed again, however long the session stays idle.
  assert.equal(await mod.idleWake($, now + 20 * 60_000), 'woken')
  assert.equal(await mod.idleWake($, now + 6 * 60 * 60_000), 'woken')
  assert.equal(submits.length, 1)

  // get_inbox hands over exactly the unread mail, and reading it clears the notice.
  const read = await get('/api/inbox?team=default&name=claude-lead')
  assert.deepEqual(read.data.messages.map((m) => m.body).sort(), ['old report the cursor never reached', 'report written, never confirmed'])
  assert.equal(await mod.idleWake($, now + 7 * 60 * 60_000), 'none')
  const again = await get('/api/inbox?team=default&name=claude-lead')
  assert.deepEqual(again.data.messages, [], 'nothing is handed over twice')
  assert.equal(submits.length, 1)
})

// build-1, 2026-12-17: a session with more unread mail than one inbox page
// (its old receipts dropped) was woken once, then never again. The inbox hands
// out the oldest unread first, so every later check saw the same page, all of
// it already listed, and new mail behind that page never woke the session.
test('with a backlog larger than a page, newer mail still wakes an idle session, once', { skip: !deps, timeout: 60000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-idle-page-'))
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction')
  const bundle = path.join(dir, 'server.mjs')
  buildSync({ stdin: { contents: `export { buildServer } from './daemon/src/daemon/server.ts';`, resolveDir: root, loader: 'ts' },
    outfile: bundle, bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent' })
  const { buildServer } = await import(pathToFileURL(bundle).href)
  const app = await buildServer({ dbPath: path.join(dir, 'data.db'), localDevice: 'local-test' })
  const base = await app.listen({ port: 0, host: '127.0.0.1' })
  mod.reset()
  t.after(async () => { mod.reset(); await app.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) })
  const post = async (url, body) => {
    const res = await fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: res.status, data: await res.json() }
  }
  const me = await post('/api/register', { name: 'claude-fresh', team: 'default', agent_type: 'claude-code', session_key: 'fresh-session', bind_mcp: true })
  await post('/api/register', { name: 'lane', team: 'default', agent_type: 'custom' })
  const send = (body) => post('/api/send', { from: { name: 'lane', team: 'default' }, to: { name: 'claude-fresh' }, body })
  const Database = require('better-sqlite3')
  const age = (minutes) => {
    const db = new Database(path.join(dir, 'data.db'))
    db.prepare(`UPDATE messages SET sent_at = ? WHERE sent_at > ?`).run(new Date(Date.now() - minutes * 60_000).toISOString(), new Date(Date.now() - 60_000).toISOString())
    db.close()
  }
  for (let i = 0; i < 55; i += 1) await send(`old ${i}`)
  age(120)

  const submits = []
  const $ = {
    env: { get: async (key) => (key === 'XATS_BASE' ? base : undefined) },
    http: { fetch: async (url, init) => { const r = await fetch(url, init); return { ok: r.ok, status: r.status, text: await r.text() } } },
    prompt: { submit: async (value) => { submits.push(value); return { text: value.text } } },
    clock: { after: () => {}, every: () => {} },
    ui: { invalidate: () => {} },
  }
  mod.setAgent(me.data.agent_id, 'claude-fresh')
  const next = async (e) => e
  await mod.onTurnStartActivity($, { text: '', turnId: 't1' }, next)
  await mod.onTurnCompleteActivity($, { turnId: 't1' }, next)
  const now = Date.now()
  assert.equal(await mod.idleWake($, now + 2 * 60_000), 'host-queued')
  assert.match(submits[0].text, /idle with 50\+ unread/)
  assert.equal(await mod.idleWake($, now + 3 * 60_000), 'woken', 'the same backlog is not listed again')

  await send('new order behind the backlog')
  age(5)
  assert.equal(await mod.idleWake($, now + 4 * 60_000), 'host-queued', 'newer mail wakes the session')
  assert.equal(submits.length, 2)
  assert.match(submits[1].text, /from lane/)
  assert.doesNotMatch(submits[1].text, /new order behind the backlog/, 'still no bodies')
  assert.equal(await mod.idleWake($, now + 5 * 60_000), 'woken', 'and only once')
  assert.equal(submits.length, 2)
})
