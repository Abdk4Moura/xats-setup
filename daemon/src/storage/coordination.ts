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
