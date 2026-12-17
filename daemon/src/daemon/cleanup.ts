import type Database from 'better-sqlite3'
import { HOST_ADMITTED_STAGES, unreadReceiptClause } from '../storage/coordination.js'

export interface CleanupOpts {
  maxAgeDays?: number
  /** Hard retention for a durable identity (a resumable Claude session). */
  agentRetentionDays?: number
  /** Retention for a one-off identity: a worker, job or session nobody resumes. */
  oneOffRetentionDays?: number
  /** Retention for a peer shadow; the peer recreates it when the agent returns. */
  shadowRetentionDays?: number
  now?: Date
}

export type IdentityClass = 'durable' | 'one-off' | 'shadow'

export interface PruneCandidate {
  agent_id: string
  name: string
  device: string
  team: string
  class: IdentityClass
  offline_since: string
  /** Mail addressed to this identity that never reached it. */
  unread: number
}

export interface PrunePlan {
  /** Past retention and holding no undelivered mail: removed. */
  remove: PruneCandidate[]
  /** Past retention but still holding undelivered mail: kept, and reported. */
  kept_unread: PruneCandidate[]
}

const DAY_MS = 86400 * 1000
const SHADOW_TYPE_NAME = 'xats-peer-shadow'
// A peer forwards a shadow's mail within seconds while the remote agent is
// listed. Mail that arrived within this window of the shadow's last heartbeat,
// or after it, may not have been forwarded.
const SHADOW_FORWARD_SLACK_MS = 3 * 60 * 1000
// Local delivery stages that mean the host took the message into the session.
const HOST_ADMITTED = `(${HOST_ADMITTED_STAGES.map((s) => `'${s}'`).join(',')})`

function tableExists(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name))
}

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
    .some((col) => col.name === column)
}

/**
 * Which identity class an agent row belongs to. One rule, used by the prune
 * plan and its tests.
 *
 * - shadow: a mirror of an agent on another device (the peer bridge owns it).
 * - durable: a Claude Code session with a session key. Claude resumes those,
 *   and the documented contract keeps that mailbox for 30 days offline.
 * - one-off: everything else. A worker, job, probe or harness session without
 *   a resumable key; once it has been offline for days it is not coming back,
 *   and a returning session registers afresh under the same name.
 */
export function identityClass(row: {
  role: string | null
  agent_type: string | null
  agent_type_name: string | null
  session_key: string | null
}): IdentityClass {
  if (row.agent_type_name === SHADOW_TYPE_NAME || row.role === '__peer_shadow__') return 'shadow'
  const key = row.session_key ?? ''
  if (row.agent_type === 'claude-code' && key.length > 0 && !key.startsWith('job-')) return 'durable'
  return 'one-off'
}

/**
 * The identities a cleanup pass would remove. Read-only: it can be run against
 * a copy of a live database to see what the rule does before it runs.
 *
 * An identity holding undelivered mail is never removed; it is reported in
 * `kept_unread` and stays until that mail is read or ages out under the
 * message retention, after which the next pass removes it.
 */
export function planIdentityPrune(db: Database.Database, opts: CleanupOpts = {}): PrunePlan {
  const now = (opts.now ?? new Date()).getTime()
  const cutoffFor: Record<IdentityClass, number> = {
    durable: now - (opts.agentRetentionDays ?? 30) * DAY_MS,
    'one-off': now - (opts.oneOffRetentionDays ?? 3) * DAY_MS,
    shadow: now - (opts.shadowRetentionDays ?? 1) * DAY_MS,
  }
  const cols = ['agent_id', 'role', 'agent_type', 'offline_since', 'last_seen_at']
  const optional = ['agent_type_name', 'session_key', 'name', 'device', 'team', 'last_processed_event_id']
  const select = [...cols, ...optional.map((c) => hasColumn(db, 'agents', c) ? c : `NULL AS ${c}`)].join(', ')
  const rows = db.prepare(
    `SELECT ${select} FROM agents
     WHERE offline_since IS NOT NULL AND role IS NOT '__channel_proxy__'`
  ).all() as Array<{
    agent_id: string; role: string | null; agent_type: string | null; agent_type_name: string | null
    session_key: string | null; name: string | null; device: string | null; team: string | null
    offline_since: string; last_seen_at: string | null; last_processed_event_id: number | null
  }>

  const hasMessages = tableExists(db, 'messages') && hasColumn(db, 'messages', 'to_agent_id')
  const hasRoleMail = hasMessages && hasColumn(db, 'messages', 'to_role') && hasColumn(db, 'messages', 'to_team')
  const hasOutbox = tableExists(db, 'local_delivery_outbox')
  // What get_inbox would still hand this identity: mail addressed to it, and
  // mail addressed only to its role in its team, past its cursor. A message
  // the host admitted through local delivery reached the session. The outbox
  // is matched by (agent, event), because one broadcast_to_role event stores a
  // row per recipient but enqueues them all under the first row's id.
  const directUnread = hasMessages ? db.prepare(
    `SELECT COUNT(*) AS n FROM messages m
     WHERE m.event_id > @cursor
       AND (m.to_agent_id = @agent
            ${hasRoleMail ? `OR (m.to_agent_id IS NULL AND m.to_role IS NOT NULL AND m.to_role = @role AND m.to_team = @team)` : ''})
       ${hasOutbox ? `AND NOT EXISTS (SELECT 1 FROM local_delivery_outbox o
         WHERE o.agent_id = @agent AND o.event_id = m.event_id AND o.status IN ${HOST_ADMITTED})` : ''}
       ${tableExists(db, 'message_reads') ? `AND ${unreadReceiptClause('m', '@agent')}` : ''}`
  ) : null
  const shadowUnread = hasMessages ? db.prepare(
    `SELECT COUNT(*) AS n FROM messages m WHERE m.to_agent_id = ? AND m.sent_at >= ?`
  ) : null

  const plan: PrunePlan = { remove: [], kept_unread: [] }
  for (const row of rows) {
    const cls = identityClass(row)
    const offlineMs = Date.parse(row.offline_since)
    if (!Number.isFinite(offlineMs) || offlineMs >= cutoffFor[cls]) continue
    let unread = 0
    if (cls === 'shadow') {
      // A shadow's mail is forwarded by the peer bridge, which keeps its own
      // cursor. What arrived after the remote agent left was never forwarded.
      const seen = Date.parse(row.last_seen_at ?? '')
      const since = new Date((Number.isFinite(seen) ? seen : offlineMs) - SHADOW_FORWARD_SLACK_MS).toISOString()
      unread = shadowUnread ? Number((shadowUnread.get(row.agent_id, since) as { n: number }).n) : 0
    } else {
      unread = directUnread
        ? Number((directUnread.get({
          agent: row.agent_id,
          cursor: row.last_processed_event_id ?? 0,
          role: row.role ?? '',
          team: row.team ?? '',
        }) as { n: number }).n)
        : 0
    }
    const candidate: PruneCandidate = {
      agent_id: row.agent_id,
      name: row.name ?? '',
      device: row.device ?? '',
      team: row.team ?? '',
      class: cls,
      offline_since: row.offline_since,
      unread,
    }
    ;(unread > 0 ? plan.kept_unread : plan.remove).push(candidate)
  }
  return plan
}

// Uniform 30-day hard TTL for mailbox-derived tables. The deletion runs as a
// single SQLite transaction in child→parent order so foreign-key references
// (PRAGMA foreign_keys=ON) never become dangling mid-transaction. Messages age
// out on their own clock; identities follow planIdentityPrune, which never
// removes an identity that still holds undelivered mail.
export function runCleanup(
  db: Database.Database,
  opts: CleanupOpts = {},
): { deleted: number; pruned: PruneCandidate[]; kept_unread: PruneCandidate[] } {
  const now = opts.now ?? new Date()
  const maxAgeDays = opts.maxAgeDays ?? 30
  const ageCutoff = new Date(now.getTime() - maxAgeDays * 86400 * 1000).toISOString()
  const agentCutoff = new Date(now.getTime() - (opts.agentRetentionDays ?? 30) * 86400 * 1000).toISOString()

  const deleteStatus = db.prepare(
    `DELETE FROM message_delivery_status
      WHERE message_id IN (SELECT id FROM messages WHERE sent_at < ?)`
  )
  const deleteMessages = db.prepare(`DELETE FROM messages WHERE sent_at < ?`)
  const deleteEvents = db.prepare(`DELETE FROM events WHERE created_at < ?`)
  const deleteCapabilities = db.prepare(`DELETE FROM claude_bind_capabilities WHERE agent_id = ?`)
  const deleteAgent = db.prepare(`DELETE FROM agents WHERE agent_id = ?`)
  // Item 8 (W0) records old split names pointing at a surviving agent_id.
  const deleteAliases = tableExists(db, 'agent_aliases')
    ? db.prepare(`DELETE FROM agent_aliases WHERE agent_id = ?`)
    : null
  // Channel-proxy GC (design D3 / D4): prune stale `__channel_proxy__` rows
  // whose channel_session_id is no longer referenced by any non-proxy host's
  // delivery_payload. Live-bound proxies survive even past the cutoff.
  const deleteStaleProxies = db.prepare(
    `DELETE FROM agents
      WHERE role = '__channel_proxy__'
        AND last_seen_at < ?
        AND NOT EXISTS (
          SELECT 1 FROM agents host
          WHERE host.delivery_kind = 'claude-channel'
            AND host.role <> '__channel_proxy__'
            AND json_extract(host.delivery_payload, '$.channel_session_id')
                = json_extract(agents.delivery_payload, '$.channel_session_id')
        )`
  )

  // Coordination state (storage/coordination-schema.ts) keeps the mailbox
  // horizon: receipts and activity go with their message or agent, finished
  // tasks after the window. Inline, like the rest: this file loads standalone.
  const hasCoordination = tableExists(db, 'message_reads')
  const hasLocalDelivery = tableExists(db, 'local_delivery_outbox')
  const tx = db.transaction(() => {
    // Delivery audit data has the same hard TTL as its mailbox. Delete child
    // observations explicitly so cleanup also works without FK enforcement.
    if (hasLocalDelivery) {
      const oldAttempts = `SELECT attempt_id FROM local_delivery_attempts WHERE message_id IN
        (SELECT message_id FROM local_delivery_outbox WHERE created_at < ?)`
      const cutoffMs = Date.parse(ageCutoff)
      db.prepare(`DELETE FROM local_delivery_facts WHERE attempt_id IN (${oldAttempts})`).run(cutoffMs)
      db.prepare(`DELETE FROM local_delivery_attempts WHERE attempt_id IN (${oldAttempts})`).run(cutoffMs)
      db.prepare('DELETE FROM local_delivery_outbox WHERE created_at < ?').run(cutoffMs)
      db.prepare('DELETE FROM local_delivery_leases WHERE expires_at < ?').run(cutoffMs)
    }
    const s = deleteStatus.run(ageCutoff)
    const m = deleteMessages.run(ageCutoff)
    const e = deleteEvents.run(ageCutoff)
    // Plan after the message TTL so mail that just aged out no longer pins
    // its identity, and inside the transaction so nothing lands in between.
    const plan = planIdentityPrune(db, opts)
    let c = 0
    for (const agent of plan.remove) {
      deleteCapabilities.run(agent.agent_id)
      deleteAliases?.run(agent.agent_id)
      c += Number(deleteAgent.run(agent.agent_id).changes)
    }
    const p = deleteStaleProxies.run(agentCutoff)
    let k = 0
    if (hasCoordination) {
      k += Number(db.prepare('DELETE FROM message_reads WHERE message_id NOT IN (SELECT id FROM messages)').run().changes)
      k += Number(db.prepare('DELETE FROM agent_activity WHERE agent_id NOT IN (SELECT agent_id FROM agents)').run().changes)
      const doneTasks = `SELECT task_id FROM xats_tasks WHERE state = 'done' AND updated_at < ?`
      db.prepare(`DELETE FROM xats_task_events WHERE task_id IN (${doneTasks})`).run(ageCutoff)
      k += Number(db.prepare(`DELETE FROM xats_tasks WHERE task_id IN (${doneTasks})`).run(ageCutoff).changes)
    }
    return {
      deleted: k + Number(s.changes) + Number(m.changes) + Number(e.changes) + c + Number(p.changes),
      pruned: plan.remove,
      kept_unread: plan.kept_unread,
    }
  })
  return tx()
}

/** One log line for a cleanup pass, or null when it changed nothing worth saying. */
export function describePrune(result: { pruned: PruneCandidate[]; kept_unread: PruneCandidate[] }): string | null {
  const parts: string[] = []
  if (result.pruned.length) {
    parts.push(`pruned ${result.pruned.length} offline identities (${result.pruned.map((a) => `${a.name}:${a.device}`).join(', ')})`)
  }
  if (result.kept_unread.length) {
    parts.push(`kept ${result.kept_unread.length} past retention with undelivered mail (${result.kept_unread.map((a) => `${a.name}:${a.device} ${a.unread}`).join(', ')})`)
  }
  return parts.length ? `identity retention: ${parts.join('; ')}` : null
}
