// Identity retention: one-off sessions offline for days are pruned, durable
// Claude sessions keep the 30-day contract, shadows go after a day, and no
// identity that still holds undelivered mail is removed; it is reported.
import './helpers/hermetic.mjs';
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const require = createRequire(new URL('../package.json', import.meta.url))
const Database = require('better-sqlite3')
async function load(rel) {
  const source = fs.readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
  // Bundled, not transformed alone: cleanup.ts imports the read rule from coordination.ts.
  const compiled = { code: (await build({ entryPoints: [fileURLToPath(new URL(rel, import.meta.url))], bundle: true, format: 'esm', platform: 'node', packages: 'external', write: false, logLevel: 'silent' })).outputFiles[0].text }
  return import(`data:text/javascript;base64,${Buffer.from(compiled.code).toString('base64')}`)
}
const { runCleanup, planIdentityPrune, identityClass, describePrune } = await load('../daemon/src/daemon/cleanup.ts')

const NOW = new Date('2026-12-17T12:00:00.000Z')
const daysAgo = (d) => new Date(NOW.getTime() - d * 86400_000).toISOString()

function freshDb() {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(`
    CREATE TABLE events(event_id INTEGER PRIMARY KEY, created_at TEXT NOT NULL);
    CREATE TABLE agents(
      agent_id TEXT PRIMARY KEY, agent_type TEXT, agent_type_name TEXT, session_key TEXT,
      device TEXT, team TEXT, name TEXT,
      offline_since TEXT, role TEXT, last_seen_at TEXT, last_processed_event_id INTEGER NOT NULL DEFAULT 0,
      delivery_kind TEXT, delivery_payload TEXT
    );
    CREATE TABLE claude_bind_capabilities(
      token_hash TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
      session_key TEXT NOT NULL, issued_at TEXT NOT NULL, revoked_at TEXT
    );
    CREATE TABLE messages(id TEXT PRIMARY KEY, event_id INTEGER, to_team TEXT NOT NULL DEFAULT 'default', to_agent_id TEXT, to_role TEXT, sent_at TEXT NOT NULL);
    CREATE TABLE message_delivery_status(message_id TEXT NOT NULL);
    CREATE TABLE local_delivery_outbox(message_id TEXT, agent_id TEXT, event_id INTEGER, status TEXT, created_at INTEGER);
    CREATE TABLE local_delivery_attempts(attempt_id TEXT, message_id TEXT);
    CREATE TABLE local_delivery_facts(attempt_id TEXT);
    CREATE TABLE local_delivery_leases(expires_at INTEGER);
    CREATE TABLE agent_aliases(alias TEXT, agent_id TEXT);
  `)
  return db
}

function agent(db, id, { type = 'custom', typeName = 'opencode', key = null, role = 'worker', offlineDays = null, seenDays = offlineDays ?? 0, cursor = 0, device = 'dovm' } = {}) {
  db.prepare(`INSERT INTO agents(agent_id, agent_type, agent_type_name, session_key, device, team, name, offline_since, role, last_seen_at, last_processed_event_id, delivery_kind)
    VALUES (?,?,?,?,?,'default',?,?,?,?,?,'none')`)
    .run(id, type, typeName, key, device, id, offlineDays === null ? null : daysAgo(offlineDays), role, daysAgo(seenDays), cursor)
}
let seq = 0
function mail(db, to, { eventId, sentDays = 0, role = null, team = 'default' }) {
  const id = `m${++seq}`
  db.prepare('INSERT INTO messages(id, event_id, to_team, to_agent_id, to_role, sent_at) VALUES (?,?,?,?,?,?)').run(id, eventId, team, to, role, daysAgo(sentDays))
  return id
}
const exists = (db, id) => Boolean(db.prepare('SELECT 1 FROM agents WHERE agent_id=?').get(id))

test('identity class: shadow, durable Claude session, everything else one-off', () => {
  assert.equal(identityClass({ role: '__peer_shadow__', agent_type: 'custom', agent_type_name: 'xats-peer-shadow', session_key: null }), 'shadow')
  assert.equal(identityClass({ role: 'default', agent_type: 'claude-code', agent_type_name: null, session_key: 'b5d5a85c' }), 'durable')
  assert.equal(identityClass({ role: 'default', agent_type: 'claude-code', agent_type_name: null, session_key: null }), 'one-off', 'no key cannot be resumed')
  assert.equal(identityClass({ role: 'default', agent_type: 'claude-code', agent_type_name: null, session_key: 'job-83ce727c' }), 'one-off', 'a job is one-off')
  assert.equal(identityClass({ role: 'worker', agent_type: 'custom', agent_type_name: 'opencode', session_key: 'ses_x' }), 'one-off')
})

test('retention horizons per class, and live rows are never touched', () => {
  const db = freshDb()
  try {
    agent(db, 'worker-4d', { offlineDays: 4 })
    agent(db, 'worker-2d', { offlineDays: 2 })
    agent(db, 'worker-live', { offlineDays: null })
    agent(db, 'claude-10d', { type: 'claude-code', typeName: null, key: 'sess-a', role: 'default', offlineDays: 10 })
    agent(db, 'claude-31d', { type: 'claude-code', typeName: null, key: 'sess-b', role: 'default', offlineDays: 31 })
    agent(db, 'shadow-2d', { typeName: 'xats-peer-shadow', role: '__peer_shadow__', offlineDays: 2, device: 'build-1' })
    agent(db, 'shadow-12h', { typeName: 'xats-peer-shadow', role: '__peer_shadow__', offlineDays: 0.5, device: 'build-1' })
    db.prepare(`INSERT INTO claude_bind_capabilities VALUES ('h', 'claude-31d', 'sess-b', ?, NULL)`).run(daysAgo(31))
    db.prepare(`INSERT INTO agent_aliases VALUES ('old-name', 'worker-4d')`).run()

    const result = runCleanup(db, { now: NOW })
    assert.deepEqual(result.pruned.map((a) => a.agent_id).sort(), ['claude-31d', 'shadow-2d', 'worker-4d'])
    for (const id of ['worker-2d', 'worker-live', 'claude-10d', 'shadow-12h']) assert.ok(exists(db, id), `${id} kept`)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM claude_bind_capabilities').get().n, 0, 'capability of a pruned identity goes with it')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agent_aliases').get().n, 0, 'aliases pointing at a pruned identity go with it')
    assert.match(describePrune(result), /pruned 3 offline identities/)
  } finally { db.close() }
})

test('an identity with undelivered mail is kept and reported, then pruned once the mail is read', () => {
  const db = freshDb()
  try {
    agent(db, 'worker', { offlineDays: 5, cursor: 10 })
    mail(db, 'worker', { eventId: 9, sentDays: 6 }) // read: at or below the cursor
    mail(db, 'worker', { eventId: 11, sentDays: 5 }) // never read
    const plan = planIdentityPrune(db, { now: NOW })
    assert.deepEqual(plan.remove, [])
    assert.equal(plan.kept_unread.length, 1)
    assert.equal(plan.kept_unread[0].unread, 1)
    const result = runCleanup(db, { now: NOW })
    assert.ok(exists(db, 'worker'), 'mail holder is not deleted')
    assert.match(describePrune(result), /kept 1 past retention with undelivered mail \(worker:dovm 1\)/)

    db.prepare('UPDATE agents SET last_processed_event_id=11 WHERE agent_id=?').run('worker')
    runCleanup(db, { now: NOW })
    assert.equal(exists(db, 'worker'), false, 'pruned after the mail was read')
  } finally { db.close() }
})

test('mail the host admitted through local delivery counts as delivered', () => {
  const db = freshDb()
  try {
    agent(db, 'claude-job', { type: 'claude-code', typeName: null, key: 'job-1', role: 'default', offlineDays: 5 })
    const admitted = mail(db, 'claude-job', { eventId: 3 })
    const pending = mail(db, 'claude-job', { eventId: 4 })
    db.prepare(`INSERT INTO local_delivery_outbox VALUES (?, 'claude-job', 3, 'host-queued', ?)`).run(admitted, NOW.getTime())
    db.prepare(`INSERT INTO local_delivery_outbox VALUES (?, 'claude-job', 4, 'stored', ?)`).run(pending, NOW.getTime())
    let plan = planIdentityPrune(db, { now: NOW })
    assert.equal(plan.kept_unread[0]?.unread, 1, 'only the stored one is undelivered')
    db.prepare(`UPDATE local_delivery_outbox SET status='inbox-consumed' WHERE message_id=?`).run(pending)
    plan = planIdentityPrune(db, { now: NOW })
    assert.deepEqual(plan.remove.map((a) => a.agent_id), ['claude-job'])
  } finally { db.close() }
})

test('a shadow keeps mail that arrived after its remote agent left (never forwarded)', () => {
  const db = freshDb()
  try {
    agent(db, 'shadow', { typeName: 'xats-peer-shadow', role: '__peer_shadow__', offlineDays: 2, seenDays: 2, device: 'build-1' })
    mail(db, 'shadow', { eventId: 1, sentDays: 3 }) // forwarded while the remote was listed
    let plan = planIdentityPrune(db, { now: NOW })
    assert.deepEqual(plan.remove.map((a) => a.agent_id), ['shadow'])
    mail(db, 'shadow', { eventId: 2, sentDays: 1 }) // after it left
    plan = planIdentityPrune(db, { now: NOW })
    assert.equal(plan.remove.length, 0)
    assert.equal(plan.kept_unread[0].unread, 1)
  } finally { db.close() }
})

test('the plan reads a database without writing it', () => {
  const db = freshDb()
  try {
    agent(db, 'worker', { offlineDays: 9 })
    const before = db.prepare('SELECT COUNT(*) AS n FROM agents').get().n
    const plan = planIdentityPrune(db, { now: NOW })
    assert.equal(plan.remove.length, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agents').get().n, before)
  } finally { db.close() }
})

test('mail addressed only to a role keeps every holder whose cursor has not passed it', () => {
  const db = freshDb()
  try {
    agent(db, 'reviewer-a', { role: 'reviewer', offlineDays: 5, cursor: 10 })
    agent(db, 'reviewer-b', { role: 'reviewer', offlineDays: 5, cursor: 20 })
    agent(db, 'worker', { role: 'worker', offlineDays: 5, cursor: 10 })
    mail(db, null, { eventId: 15, role: 'reviewer' })
    mail(db, null, { eventId: 16, role: 'reviewer', team: 'other-team' })
    const plan = planIdentityPrune(db, { now: NOW })
    assert.deepEqual(plan.kept_unread.map((a) => [a.agent_id, a.unread]), [['reviewer-a', 1]], 'only the holder that has not read it, only its team')
    assert.deepEqual(plan.remove.map((a) => a.agent_id).sort(), ['reviewer-b', 'worker'])
    runCleanup(db, { now: NOW })
    assert.ok(exists(db, 'reviewer-a'), 'the role-only message keeps the identity alive')
    db.prepare('UPDATE agents SET last_processed_event_id=15 WHERE agent_id=?').run('reviewer-a')
    runCleanup(db, { now: NOW })
    assert.equal(exists(db, 'reviewer-a'), false)
  } finally { db.close() }
})

test('broadcast_to_role rows the host admitted count as delivered for each recipient', () => {
  const db = freshDb()
  try {
    agent(db, 'r1', { role: 'reviewer', offlineDays: 5 })
    agent(db, 'r2', { role: 'reviewer', offlineDays: 5 })
    // One event, a row per recipient; the outbox enqueues both under the first id.
    db.prepare(`INSERT INTO messages(id, event_id, to_team, to_agent_id, to_role, sent_at) VALUES ('b', 7, 'default', 'r1', 'reviewer', ?), ('b-1', 7, 'default', 'r2', 'reviewer', ?)`).run(daysAgo(5), daysAgo(5))
    db.prepare(`INSERT INTO local_delivery_outbox VALUES ('b', 'r1', 7, 'host-queued', 0), ('b', 'r2', 7, 'stored', 0)`).run()
    const plan = planIdentityPrune(db, { now: NOW })
    assert.deepEqual(plan.remove.map((a) => a.agent_id), ['r1'])
    assert.deepEqual(plan.kept_unread.map((a) => a.agent_id), ['r2'])
  } finally { db.close() }
})
