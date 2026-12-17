import type Database from 'better-sqlite3'

export interface ReadReceipt {
  agent_id: string
  read_at: string
}

/**
 * Record that `agentId` read these messages. Called only where the daemon
 * itself advances that agent's inbox cursor (an implicit get_inbox), so a
 * receipt is the daemon's fact, never a client's claim. First read wins.
 */
export function recordReads(db: Database.Database, agentId: string, messageIds: string[], at = new Date().toISOString()): void {
  if (!messageIds.length) return
  const stmt = db.prepare('INSERT OR IGNORE INTO message_reads (message_id, agent_id, read_at) VALUES (?, ?, ?)')
  for (const id of messageIds) stmt.run(id, agentId, at)
}

/*
 * The read rule, in one place. A message counts as read by an agent when a
 * receipt for it exists (message_reads), and a receipt is written in exactly
 * two cases, both facts the daemon holds itself:
 *   1. the agent's own implicit get_inbox returned it (recordReads above);
 *   2. the host confirmed the message BODY was delivered into the agent's
 *      session: a local-delivery or native receipt at one of
 *      HOST_ADMITTED_STAGES that says `delivered: body` (recordHostAdmitted
 *      below). A notice that only points at get_inbox does not count.
 * For a local agent, mail its mailbox cursor has passed is read as well.
 * Unread counts, the idle wake, delivery warnings and the retention prune all
 * read receipts through unreadReceiptClause, so they cannot disagree.
 */
export const HOST_ADMITTED_STAGES = ['host-queued', 'inbox-consumed', 'model-turn-started', 'replied'] as const

const hasReadsTable = (db: Database.Database): boolean =>
  Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_reads'`).get())

/** SQL: the message aliased `alias` has no read receipt from the agent `agentExpr`. */
export function unreadReceiptClause(alias: string, agentExpr: string): string {
  return `NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.message_id = ${alias}.id AND r.agent_id = ${agentExpr})`
}

/**
 * The host took a delivered message into `agentId`'s session. The outbox is
 * keyed by (agent, event): one broadcast_to_role event stores a message row per
 * recipient but enqueues them all under the first row's id, so the receipt goes
 * to every message row of that event addressed to the agent (or to its role).
 */
export function recordHostAdmitted(db: Database.Database, agentId: string, eventId: number, atMs = Date.now()): void {
  if (!hasReadsTable(db)) return
  db.prepare(
    `INSERT OR IGNORE INTO message_reads (message_id, agent_id, read_at)
     SELECT m.id, ?, ? FROM messages m
      WHERE m.event_id = ? AND (m.to_agent_id = ? OR m.to_agent_id IS NULL)`
  ).run(agentId, new Date(atMs).toISOString(), eventId, agentId)
}

/**
 * Undo receipts that an earlier build wrote for every host admission, notices
 * included (2026-12-17). A receipt for mail the agent's cursor has not passed,
 * on a message the host admitted, came from that rule and not from a read:
 * get_inbox moved the cursor over what it returned. Such a message is unread
 * again, so get_inbox hands its body over. Idempotent.
 */
export function dropUnprovenHostReceipts(db: Database.Database): number {
  const has = (t: string) => Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(t))
  if (!has('message_reads') || !has('local_delivery_outbox')) return 0
  db.exec(`CREATE TABLE IF NOT EXISTS daemon_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
  const done = db.prepare(`SELECT 1 FROM daemon_meta WHERE key='host_receipts_dropped'`).get()
  if (done) return 0
  const changes = db.prepare(
    `DELETE FROM message_reads WHERE rowid IN (
       SELECT r.rowid FROM message_reads r
         JOIN messages m ON m.id = r.message_id
         JOIN agents a ON a.agent_id = r.agent_id
        WHERE m.event_id > a.last_processed_event_id
          AND EXISTS (SELECT 1 FROM local_delivery_outbox o WHERE o.agent_id = r.agent_id AND o.event_id = m.event_id))`
  ).run().changes
  db.prepare(`INSERT OR REPLACE INTO daemon_meta(key, value) VALUES ('host_receipts_dropped', ?)`).run(new Date().toISOString())
  return changes
}

export function readsFor(db: Database.Database, messageId: string): ReadReceipt[] {
  return db.prepare('SELECT agent_id, read_at FROM message_reads WHERE message_id=? ORDER BY read_at, agent_id')
    .all(messageId) as ReadReceipt[]
}

/** Read state of messages this daemon delivered, for the peer bridge to report back. */
export function readStatus(db: Database.Database, messageIds: string[]): Array<{ message_id: string; agent_id: string; read_at: string }> {
  if (!messageIds.length) return []
  const ids = messageIds.slice(0, 500)
  return db.prepare(
    `SELECT r.message_id, r.agent_id, r.read_at FROM message_reads r
       JOIN messages m ON m.id = r.message_id AND m.to_agent_id = r.agent_id
      WHERE r.message_id IN (${ids.map(() => '?').join(',')})`
  ).all(...ids) as Array<{ message_id: string; agent_id: string; read_at: string }>
}

/**
 * A peer reports that its agent read a message sent here to that agent's
 * mirror. The bridge passes the mirrors it holds for that peer; the receipt
 * lands only when the message was addressed to one of them, so a peer can
 * mark read only mail that was sent to its own agents.
 */
export function recordPeerRead(
  db: Database.Database,
  args: { message_id: string; read_at: string; reader_ids: string[] },
): { ok: true; agent_id: string } | { error: 'unknown_message' | 'not_addressed_to_peer' | 'invalid_read_at' } {
  const at = Date.parse(args.read_at)
  if (!Number.isFinite(at)) return { error: 'invalid_read_at' }
  const row = db.prepare('SELECT to_agent_id, sent_at FROM messages WHERE id=?').get(args.message_id) as
    { to_agent_id: string | null; sent_at: string } | undefined
  if (!row) return { error: 'unknown_message' }
  if (!row.to_agent_id || !args.reader_ids.includes(row.to_agent_id)) return { error: 'not_addressed_to_peer' }
  // A peer's clock does not get to place a read before the send or in the future.
  const clamped = new Date(Math.min(Date.now(), Math.max(at, Date.parse(row.sent_at)))).toISOString()
  recordReads(db, row.to_agent_id, [args.message_id], clamped)
  return { ok: true, agent_id: row.to_agent_id }
}

export type ActivityState = 'busy' | 'idle'

export interface ActivityRow {
  agent_id: string
  state: ActivityState | null
  state_at: string | null
  last_tool: string | null
  last_tool_at: string | null
  source: string
  updated_at: string
}

export interface PublicActivity {
  /** busy or idle as the agent's own runtime last reported it; null when no runtime reports it. */
  state: ActivityState | null
  state_at: string | null
  last_tool: string | null
  last_tool_at: string | null
  /** Seconds since the last tool call, at the time of the query. */
  last_tool_age_s: number | null
  source: string
}

/**
 * One write path for activity. `state` undefined leaves the reported state
 * alone (an MCP tool call proves a tool ran, not that the turn is still on).
 */
export function recordActivity(
  db: Database.Database,
  agentId: string,
  args: { state?: ActivityState; tool?: string; at?: string; source: string; tool_at?: string; state_at?: string },
): void {
  const now = args.at ?? new Date().toISOString()
  const tool = args.tool ? args.tool.slice(0, 128) : null
  const toolAt = tool ? (args.tool_at ?? now) : null
  const state = args.state ?? null
  const stateAt = state ? (args.state_at ?? now) : null
  db.prepare(
    `INSERT INTO agent_activity (agent_id, state, state_at, last_tool, last_tool_at, source, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(agent_id) DO UPDATE SET
       state = COALESCE(excluded.state, agent_activity.state),
       state_at = COALESCE(excluded.state_at, agent_activity.state_at),
       last_tool = COALESCE(excluded.last_tool, agent_activity.last_tool),
       last_tool_at = COALESCE(excluded.last_tool_at, agent_activity.last_tool_at),
       source = excluded.source,
       updated_at = excluded.updated_at`
  ).run(agentId, state, stateAt, tool, toolAt, args.source.slice(0, 32), now)
}

export function toPublicActivity(row: ActivityRow | undefined, now = Date.now()): PublicActivity | null {
  if (!row) return null
  const toolMs = row.last_tool_at ? Date.parse(row.last_tool_at) : NaN
  return {
    state: row.state,
    state_at: row.state_at,
    last_tool: row.last_tool,
    last_tool_at: row.last_tool_at,
    last_tool_age_s: Number.isFinite(toolMs) ? Math.max(0, Math.floor((now - toolMs) / 1000)) : null,
    source: row.source,
  }
}

export function activityFor(db: Database.Database, agentId: string): PublicActivity | null {
  return toPublicActivity(db.prepare('SELECT * FROM agent_activity WHERE agent_id=?').get(agentId) as ActivityRow | undefined)
}

export function activityMap(db: Database.Database): Map<string, PublicActivity> {
  const now = Date.now()
  const rows = db.prepare('SELECT * FROM agent_activity').all() as ActivityRow[]
  return new Map(rows.map(row => [row.agent_id, toPublicActivity(row, now)!]))
}

export interface Backlog {
  /** Messages addressed to the agent that it has not read. */
  unread: number
  oldest_unread_at: string | null
  oldest_unread_min: number | null
}

/**
 * What an agent has not read. A local agent's reads are its own mailbox
 * cursor; a peer-mirrored agent has no cursor here (the bridge inspects it
 * read-only), so its reads are the receipts its peer reported.
 */
export function recipientBacklog(db: Database.Database, agentId: string, now = Date.now()): Backlog {
  const agent = db.prepare('SELECT role, last_processed_event_id FROM agents WHERE agent_id=?').get(agentId) as
    { role: string; last_processed_event_id: number } | undefined
  if (!agent) return { unread: 0, oldest_unread_at: null, oldest_unread_min: null }
  const row = (agent.role === '__peer_shadow__'
    ? db.prepare(`SELECT COUNT(*) n, MIN(sent_at) oldest FROM messages m
        WHERE m.to_agent_id = ? AND NOT EXISTS (SELECT 1 FROM message_reads r WHERE r.message_id = m.id AND r.agent_id = m.to_agent_id)`).get(agentId)
    : db.prepare(`SELECT COUNT(*) n, MIN(sent_at) oldest FROM messages m WHERE m.to_agent_id = ? AND m.event_id > ? AND m.from_agent_id <> m.to_agent_id
        AND ${unreadReceiptClause('m', 'm.to_agent_id')}`)
      .get(agentId, agent.last_processed_event_id)) as { n: number; oldest: string | null }
  const oldestMs = row.oldest ? Date.parse(row.oldest) : NaN
  return {
    unread: row.n,
    oldest_unread_at: row.oldest,
    oldest_unread_min: Number.isFinite(oldestMs) ? Math.max(0, Math.floor((now - oldestMs) / 60_000)) : null,
  }
}

/** Mail older than this, still unread, is worth telling a sender about. */
export const STALE_UNREAD_MIN = 2

/**
 * The one sentence a sender sees when its mail is not being read: how long
 * the oldest message has waited, and what the recipient is doing. A wake
 * outcome such as no_pane says nothing about this; the backlog does.
 */
export function deliveryWarning(backlog: Backlog, activity: PublicActivity | null, now = Date.now()): string | null {
  if (!backlog.unread || backlog.oldest_unread_min === null || backlog.oldest_unread_min < STALE_UNREAD_MIN) return null
  const sinceMin = (iso: string | null) => {
    const ms = iso ? Date.parse(iso) : NaN
    return Number.isFinite(ms) ? Math.max(0, Math.floor((now - ms) / 60_000)) : null
  }
  let doing = 'recipient activity unknown (its runtime reports none)'
  if (activity?.state === 'idle') {
    const idle = sinceMin(activity.state_at)
    doing = `recipient idle${idle !== null ? ` for ${idle} min` : ''}`
  } else if (activity?.state === 'busy') {
    const tool = activity.last_tool ? `, last tool ${activity.last_tool} ${sinceMin(activity.last_tool_at) ?? '?'} min ago` : ''
    doing = `recipient busy${tool}`
  }
  return `unread for ${backlog.oldest_unread_min} min (${backlog.unread} message${backlog.unread === 1 ? '' : 's'} not read), ${doing}`
}
