import type Database from 'better-sqlite3'

/**
 * Merge Claude mailboxes that a recovery split into `<name>-N`.
 *
 * Before session keys, a Claude session that re-registered while its old row
 * looked live was given `<name>-2`, and its mail was split between the two.
 * Claude names are derived from the session id, so a `<name>-N` Claude row
 * beside a `<name>` Claude row on the same device and team is that split. The
 * split row is folded into the original when it is not live and carries no
 * different session: its mail, sent history and delivery records move to the
 * original, unread mail stays unread, and the old name becomes an alias of the
 * original so addresses that used it keep working.
 *
 * Idempotent; runs at every start.
 */
export const SPLIT_IDLE_MS = 10 * 60 * 1000

export function ensureAgentAliases(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_aliases (
    device TEXT NOT NULL,
    team TEXT NOT NULL,
    name TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (device, team, name)
  )`)
}

/** The agent an old (merged) name now stands for, if any. */
export function resolveAlias(db: Database.Database, device: string, team: string, name: string): string | null {
  const row = db.prepare(
    `SELECT a.agent_id FROM agent_aliases a JOIN agents g ON g.agent_id = a.agent_id
      WHERE a.device=? AND a.team=? AND a.name=?`
  ).get(device, team, name) as { agent_id: string } | undefined
  return row?.agent_id ?? null
}

interface Row {
  agent_id: string
  device: string
  team: string
  name: string
  session_key: string | null
  last_seen_at: string
  last_processed_event_id: number
}

const hasTable = (db: Database.Database, name: string): boolean =>
  Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name))

export function mergeSplitIdentities(
  db: Database.Database,
  { now = Date.now(), idleMs = SPLIT_IDLE_MS }: { now?: number; idleMs?: number } = {}
): Array<{ from: string; into: string; name: string }> {
  ensureAgentAliases(db)
  const claude = db.prepare(
    `SELECT agent_id, device, team, name, session_key, last_seen_at, last_processed_event_id
       FROM agents WHERE agent_type='claude-code'`
  ).all() as Row[]
  const byIdentity = new Map(claude.map((row) => [`${row.device}\0${row.team}\0${row.name}`, row]))
  const merged: Array<{ from: string; into: string; name: string }> = []
  for (const split of claude) {
    const match = /^(.+)-(\d{1,2})$/.exec(split.name)
    if (!match) continue
    const original = byIdentity.get(`${split.device}\0${split.team}\0${match[1]}`)
    if (!original || original.agent_id === split.agent_id) continue
    // A split that is live, or that belongs to a different session, is a
    // different identity: leave it.
    const seen = new Date(split.last_seen_at).getTime()
    if (Number.isFinite(seen) && now - seen < idleMs) continue
    if (split.session_key !== null && split.session_key !== original.session_key) continue
    db.transaction(() => {
      const firstUnread = db.prepare(
        `SELECT MIN(event_id) e FROM messages WHERE to_agent_id=? AND event_id > ?`
      ).get(split.agent_id, split.last_processed_event_id) as { e: number | null }
      db.prepare(`UPDATE messages SET to_agent_id=? WHERE to_agent_id=?`).run(original.agent_id, split.agent_id)
      db.prepare(`UPDATE messages SET from_agent_id=? WHERE from_agent_id=?`).run(original.agent_id, split.agent_id)
      db.prepare(`UPDATE events SET actor_agent_id=? WHERE actor_agent_id=?`).run(original.agent_id, split.agent_id)
      db.prepare(`UPDATE OR IGNORE message_delivery_status SET agent_id=? WHERE agent_id=?`).run(original.agent_id, split.agent_id)
      db.prepare(`DELETE FROM message_delivery_status WHERE agent_id=?`).run(split.agent_id)
      // Coordination state follows the mailbox: reads, tasks and their history.
      // Activity is the split's last runtime report, not the survivor's: drop it.
      if (hasTable(db, 'message_reads')) {
        db.prepare(`UPDATE OR IGNORE message_reads SET agent_id=? WHERE agent_id=?`).run(original.agent_id, split.agent_id)
        db.prepare(`DELETE FROM message_reads WHERE agent_id=?`).run(split.agent_id)
        db.prepare(`DELETE FROM agent_activity WHERE agent_id=?`).run(split.agent_id)
        db.prepare(`UPDATE xats_tasks SET owner_agent_id=? WHERE owner_agent_id=?`).run(original.agent_id, split.agent_id)
        db.prepare(`UPDATE xats_tasks SET assignee_agent_id=? WHERE assignee_agent_id=?`).run(original.agent_id, split.agent_id)
        db.prepare(`UPDATE xats_task_events SET actor_agent_id=? WHERE actor_agent_id=?`).run(original.agent_id, split.agent_id)
      }
      // Unread mail of the split stays unread in the merged mailbox.
      if (firstUnread.e !== null && firstUnread.e - 1 < original.last_processed_event_id) {
        db.prepare(`UPDATE agents SET last_processed_event_id=? WHERE agent_id=?`).run(firstUnread.e - 1, original.agent_id)
      }
      for (const table of ['local_delivery_attempts', 'local_delivery_outbox', 'local_delivery_leases', 'local_delivery_sequences', 'local_delivery_endpoints', 'claude_bind_capabilities']) {
        if (hasTable(db, table)) db.prepare(`DELETE FROM ${table} WHERE agent_id=?`).run(split.agent_id)
      }
      db.prepare(`DELETE FROM agents WHERE agent_id=?`).run(split.agent_id)
      db.prepare(`UPDATE agent_aliases SET agent_id=? WHERE agent_id=?`).run(original.agent_id, split.agent_id)
      db.prepare(
        `INSERT INTO agent_aliases(device, team, name, agent_id, created_at) VALUES (?,?,?,?,?)
         ON CONFLICT(device, team, name) DO UPDATE SET agent_id=excluded.agent_id`
      ).run(split.device, split.team, split.name, original.agent_id, new Date(now).toISOString())
    })()
    merged.push({ from: split.agent_id, into: original.agent_id, name: split.name })
  }
  return merged
}
