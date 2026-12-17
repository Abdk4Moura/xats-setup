// list_agents filters and compact default, the purpose label, and send_fanout,
// driven through the real MCP tools of an in-process daemon.
import './helpers/hermetic.mjs';
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(root, 'package.json'))
const Database = require('better-sqlite3')

async function daemon(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-roster-'))
  const bundle = path.join(dir, 'server.mjs')
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'junction')
  buildSync({ stdin: { contents: `export { buildServer } from './daemon/src/daemon/server.ts';`, resolveDir: root, loader: 'ts' },
    outfile: bundle, bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent' })
  const { buildServer } = await import(pathToFileURL(bundle).href)
  const dbPath = path.join(dir, 'data.db')
  const app = await buildServer({ dbPath, localDevice: 'dovm' })
  const baseUrl = await app.listen({ port: 0, host: '127.0.0.1' })
  const clients = []
  // A separate handle on the same WAL database to age rows, as time would.
  const db = new Database(dbPath)
  // One teardown, in order: every handle on data.db closes before the
  // directory is removed (Windows refuses to unlink an open file).
  t.after(async () => {
    for (const c of clients) await c.close().catch(() => {})
    await app.close()
    db.close()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  const call = async (method, url, body) => {
    const res = await fetch(baseUrl + url, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    return { status: res.status, data: await res.json() }
  }
  const mcp = async (registerArgs) => {
    const client = new Client({ name: 'roster-test', version: '0.0.0' }, { capabilities: {} })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`)))
    clients.push(client)
    const tool = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text)
    const reg = await tool('register_agent', { agent_type: 'custom', agent_type_name: 'test', team: 'default', ...registerArgs })
    return { tool, reg }
  }
  return { call, mcp, db }
}

test('list_agents: live-only compact lines by default, filters, all and verbose', { timeout: 30000 }, async t => {
  const d = await daemon(t)
  const coord = await d.mcp({ name: 'coord', purpose: 'coordinator' })
  assert.ok(coord.reg.agent_id, JSON.stringify(coord.reg))
  for (const name of ['lane-a', 'lane-b', 'dead-1', 'dead-2']) {
    assert.equal((await d.call('POST', '/api/register', { name, team: 'default', agent_type: 'custom', agent_type_name: 'opencode', role: 'worker' })).status, 200)
  }
  await d.call('POST', '/api/register', { name: 'lane-a', team: 'default', agent_type: 'custom', agent_type_name: 'opencode', role: 'worker', purpose: 'lifecycle lane' })
  d.db.prepare(`UPDATE agents SET offline_since=?, last_seen_at=? WHERE name IN ('dead-1','dead-2')`)
    .run('2026-12-08T08:50:12.000Z', '2026-12-08T08:49:44.000Z')

  const view = await coord.tool('list_agents')
  assert.equal(view.shown, 3)
  assert.equal(view.hidden_offline, 2)
  assert.match(view.hint, /2 offline agent\(s\) hidden; pass all: true/)
  assert.ok(view.agents.every(line => typeof line === 'string'), 'compact rows are lines')
  const laneA = view.agents.find(line => line.startsWith('lane-a ['))
  assert.match(laneA, /^lane-a \[[0-9a-f]{8}\] on dovm: lifecycle lane \(opencode, seen \d+s ago\)$/)
  assert.match(view.agents.find(l => l.startsWith('lane-b')), /: worker \(opencode/, 'a non-structural role shows when no purpose is set')
  assert.ok(!view.agents.some(l => l.startsWith('dead-')))

  // The lead of a line is an address send_message accepts as is.
  const address = laneA.slice(0, laneA.indexOf(' on '))
  const sent = await coord.tool('send_message', { to_agent_name: address, body: 'by listed address' })
  assert.ok(sent.message_id, JSON.stringify(sent))

  const all = await coord.tool('list_agents', { all: true })
  assert.equal(all.shown, 5)
  assert.equal(all.hidden_offline, 0)
  assert.match(all.agents.at(-1), /\(opencode, offline \d+d\)$/, 'offline rows sort last and say for how long')

  assert.deepEqual((await coord.tool('list_agents', { online: false })).agents.map(l => l.split(' ')[0]).sort(), ['dead-1', 'dead-2'])
  assert.deepEqual((await coord.tool('list_agents', { role: 'lifecycle' })).agents.map(l => l.split(' ')[0]), ['lane-a'], 'role matches the purpose label')
  assert.equal((await coord.tool('list_agents', { role: 'worker' })).shown, 2, 'role matches the structural role exactly')
  assert.deepEqual((await coord.tool('list_agents', { name: 'LANE-B' })).agents.map(l => l.split(' ')[0]), ['lane-b'])
  assert.equal((await coord.tool('list_agents', { device: 'build-1' })).shown, 0)
  assert.equal((await coord.tool('list_agents', { device: 'DOVM' })).shown, 3)

  const verbose = await coord.tool('list_agents', { verbose: true, name: 'lane-a' })
  assert.equal(verbose.agents[0].purpose, 'lifecycle lane')
  assert.equal(verbose.agents[0].device, 'dovm')
  assert.equal(verbose.agents[0].online, true)
})

test('purpose: set at register, changed by set_purpose, kept when omitted, validated', { timeout: 30000 }, async t => {
  const d = await daemon(t)
  const lane = await d.mcp({ name: 'lane', purpose: '  lifecycle   lane ' })
  const row = () => d.db.prepare(`SELECT purpose FROM agents WHERE name='lane'`).get().purpose
  assert.equal(row(), 'lifecycle lane', 'trimmed and collapsed to one line')

  assert.deepEqual(await lane.tool('set_purpose', { purpose: 'integrator' }), { ok: true, agent_id: lane.reg.agent_id, purpose: 'integrator' })
  assert.equal(row(), 'integrator')

  // Re-registering without a purpose (a resume, a reconnect) keeps the label.
  await lane.tool('register_agent', { agent_type: 'custom', agent_type_name: 'test', team: 'default', name: 'lane' })
  assert.equal(row(), 'integrator')
  await d.call('POST', '/api/register', { name: 'lane', team: 'default', agent_type: 'custom' })
  assert.equal(row(), 'integrator', 'REST register without purpose keeps it too')

  assert.deepEqual(await lane.tool('set_purpose', { purpose: 'bad\u001b[31m' }), { error: 'invalid_purpose' })
  assert.deepEqual(await lane.tool('set_purpose', { purpose: 'x'.repeat(81) }), { error: 'invalid_purpose' })
  assert.equal((await d.call('POST', '/api/register', { name: 'lane', team: 'default', purpose: 'two lines' })).data.error, 'invalid_purpose')
  assert.equal(row(), 'integrator', 'a refused label changes nothing')

  await lane.tool('set_purpose', { purpose: '' })
  assert.equal(row(), null, 'empty clears')
  await d.call('POST', '/api/register', { name: 'lane', team: 'default', purpose: 'from the hook' })
  assert.equal(row(), 'from the hook')
  assert.equal((await d.call('POST', '/api/whoami', { agent_id: lane.reg.agent_id })).data.purpose, 'from the hook')
})

test('send_fanout: shared body plus a part per recipient, resolved before anything is sent', { timeout: 30000 }, async t => {
  const d = await daemon(t)
  const coord = await d.mcp({ name: 'coord' })
  for (const name of ['w1', 'w2', 'w3']) await d.call('POST', '/api/register', { name, team: 'default', agent_type: 'custom' })
  const inbox = async name => (await d.call('GET', `/api/inbox?team=default&name=${name}&since_event_id=0`)).data.messages

  const out = await coord.tool('send_fanout', {
    shared: 'Rebase on work/xats-fixes before asking to merge.',
    subject: 'order 7',
    recipients: [
      { to_agent_name: 'w1', part: 'You own items 1 and 2.' },
      { to_agent_name: 'w2', part: 'You own item 6.' },
      { to_agent_name: 'w3' },
    ],
  })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(out.sent, 3)
  assert.ok(out.deliveries.every(x => x.message_id))
  const [m1] = await inbox('w1')
  assert.equal(m1.subject, 'order 7')
  assert.equal(m1.body, '[fan-out to 3 agents; shared part]\nRebase on work/xats-fixes before asking to merge.\n\n[your part]\nYou own items 1 and 2.')
  assert.match((await inbox('w2'))[0].body, /You own item 6\.$/)
  assert.ok(!(await inbox('w2'))[0].body.includes('items 1 and 2'), 'a part reaches only its recipient')
  assert.equal((await inbox('w3'))[0].body, '[fan-out to 3 agents; shared part]\nRebase on work/xats-fixes before asking to merge.')

  const typo = await coord.tool('send_fanout', { shared: 'second order', recipients: [{ to_agent_name: 'w1' }, { to_agent_name: 'w9' }] })
  assert.equal(typo.ok, false)
  assert.equal(typo.error, 'unresolved_recipients')
  assert.deepEqual(typo.failures.map(f => [f.to, f.error]), [['w9', 'unknown_recipient']])
  assert.equal((await inbox('w1')).length, 1, 'nothing was sent to w1 either')

  const w1 = d.db.prepare(`SELECT agent_id FROM agents WHERE name='w1'`).get().agent_id
  const dup = await coord.tool('send_fanout', { shared: 'x', recipients: [{ to_agent_name: 'w1' }, { to_agent_id: w1 }] })
  assert.equal(dup.error, 'duplicate_recipient')
  assert.equal((await inbox('w1')).length, 1)

  const empty = await coord.tool('send_fanout', { shared: ' ', recipients: [{ to_agent_name: 'w1', part: 'only mine' }, { to_agent_name: 'w2' }] })
  assert.equal(empty.error, 'empty_message', 'a recipient with neither part would get an empty message')
})
