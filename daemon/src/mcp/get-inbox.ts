import type Database from 'better-sqlite3'
import type { AgentsRepo } from '../storage/agents-repo.js'
import { LocalDeliveryStore } from '../storage/local-delivery.js'
import { localArrivalHub } from '../daemon/local-arrival.js'
import { authorityLabel } from '../daemon/owner.js'
import { deserializeFields, type MessageFields } from '../lib/message-fields.js'
import { recordReads, unreadReceiptClause } from '../storage/coordination.js'

export interface InboxMessage {
  id: string
  event_id: number
  from_team: string
  to_team: string
  from_agent_id: string
  from_name: string | null
  from_device: string | null
  from_role: string | null
  to_agent_id: string | null
  to_role: string | null
  subject: string | null
  body: string
  need_reply: boolean
  sent_at: string
  /** Answer with send_message({ reply_to_message_id: id }); it goes here. */
  reply_to: string | null
  relayed_for: string | null
  owner_status: 'verified' | 'unverified' | null
  owner_reason: string | null
  owner_envelope: string | null
  /** What this message's authority is, in words: null for ordinary mail. */
  authority: string | null
  fields: MessageFields | null
}

export interface InboxResult {
  messages: InboxMessage[]
  has_more: boolean
  last_event_id: number
}

export class GetInboxService {
  constructor(private db: Database.Database, private agents: AgentsRepo) {}

  /**
   * Mark the caller's own mail read through an event id without returning it:
   * for a session whose mail was handled another way (delivered natively
   * before the read rule recorded it) and that must not pull hundreds of old
   * bodies into its context. Only the caller's own mailbox is touched.
   */
  markRead(args: { caller: string; through_event_id: number }): { marked: number; cursor: number } | { error: string } {
    if (!Number.isSafeInteger(args.through_event_id) || args.through_event_id < 0) return { error: 'invalid_through_event_id' }
    const row = this.db.prepare('SELECT team, role, last_processed_event_id FROM agents WHERE agent_id=?')
      .get(args.caller) as { team: string; role: string; last_processed_event_id: number } | undefined
    if (!row) return { error: 'unknown_agent' }
    const result = this.db.transaction(() => {
      const marked = this.db.prepare(
        `INSERT OR IGNORE INTO message_reads (message_id, agent_id, read_at)
         SELECT m.id, ?, ? FROM messages m
          WHERE m.to_team = ? AND m.event_id <= ?
            AND ( m.to_agent_id = ? OR (m.to_agent_id IS NULL AND m.to_role IS NOT NULL AND m.to_role = ?) )`
      ).run(args.caller, new Date().toISOString(), row.team, args.through_event_id, args.caller, row.role ?? '__none__').changes
      const cursor = this.readThrough(args.caller, row.team, row.role, row.last_processed_event_id)
      if (cursor > row.last_processed_event_id) {
        this.db.prepare('UPDATE agents SET last_processed_event_id = ? WHERE agent_id = ? AND last_processed_event_id < ?')
          .run(cursor, args.caller, cursor)
        new LocalDeliveryStore(this.db).consumeThrough(args.caller, cursor)
      }
      return { marked, cursor: Math.max(cursor, row.last_processed_event_id) }
    })()
    localArrivalHub(this.db).publish()
    return result
  }

  /** The highest event id up to which every message for the caller is read. */
  private readThrough(caller: string, team: string, role: string | undefined, from: number): number {
    const mine = `m.to_team = ? AND m.event_id > ? AND ( m.to_agent_id = ? OR (m.to_agent_id IS NULL AND m.to_role IS NOT NULL AND m.to_role = ?) )`
    const params = [team, from, caller, role ?? '__none__']
    const firstUnread = this.db.prepare(`SELECT MIN(m.event_id) e FROM messages m WHERE ${mine} AND ${unreadReceiptClause('m', '?')}`)
      .get(...params, caller) as { e: number | null }
    if (firstUnread.e !== null) return firstUnread.e - 1
    const last = this.db.prepare(`SELECT MAX(m.event_id) e FROM messages m WHERE ${mine}`).get(...params) as { e: number | null }
    return last.e ?? from
  }

  /**
   * `unread_only` (explicit since_event_id only): leave out mail the caller has
   * a read receipt for, e.g. mail the host already delivered into its session.
   */
  get(args: { caller: string; since_event_id?: number; limit?: number; unread_only?: boolean }): InboxResult {
    const caller = this.agents.findById(args.caller)
    if (!caller) return { messages: [], has_more: false, last_event_id: args.since_event_id ?? 0 }
    const callerTeam = caller.team
    const callerRoleRow = this.db.prepare('SELECT role, last_processed_event_id FROM agents WHERE agent_id=?')
      .get(args.caller) as { role: string; last_processed_event_id: number } | undefined
    const callerRole = callerRoleRow?.role
    const storedCursor = callerRoleRow?.last_processed_event_id ?? 0
    const limit = Math.min(args.limit ?? 50, 200)
    // D1: explicit since_event_id (any number including 0) is read-only; omitted
    // arg (undefined) reads + advances the stored cursor.
    const implicit = args.since_event_id === undefined
    const effectiveSince = implicit ? storedCursor : args.since_event_id!
    const unreadOnly = !implicit && args.unread_only === true

    // D2: SELECT and the conditional cursor advance happen in the same SQLite
    // transaction so two concurrent default calls cannot both see the same
    // unread tail.
    const tx = this.db.transaction(() => {
      const rows = this.db.prepare(
        `SELECT m.id, m.event_id, m.from_team, m.to_team, m.from_agent_id, m.to_agent_id, m.to_role, m.subject, m.body, m.need_reply, m.sent_at,
                m.reply_to, m.relayed_for, m.owner_status, m.owner_reason, m.owner_envelope, m.fields,
                a.role as from_role,
                a.name as from_name,
                a.device as from_device
           FROM messages m
           LEFT JOIN agents a ON a.agent_id = m.from_agent_id
          WHERE m.to_team = ?
            AND m.event_id > ?
            AND ( m.to_agent_id = ? OR (m.to_agent_id IS NULL AND m.to_role IS NOT NULL AND m.to_role = ?) )
            ${unreadOnly || implicit ? `AND ${unreadReceiptClause('m', '?')}` : ''}
          ORDER BY m.event_id ASC
          LIMIT ?`
      ).all(callerTeam, effectiveSince, args.caller, callerRole ?? '__none__', ...(unreadOnly || implicit ? [args.caller] : []), limit + 1) as Array<
        Omit<InboxMessage, 'need_reply' | 'authority' | 'fields'> & { need_reply: number; fields: string | null }
      >
      const has_more = rows.length > limit
      const trimmed = (has_more ? rows.slice(0, limit) : rows).map(row => ({
        ...row,
        need_reply: row.need_reply === 1,
        authority: authorityLabel(row),
        fields: deserializeFields(row.fields),
      }))
      const last_event_id = trimmed.length > 0 ? trimmed[trimmed.length - 1].event_id : effectiveSince
      // The read receipt is this implicit read and nothing else: an explicit
      // since_event_id is inspection (the peer bridge reads mirrors that way)
      // and never tells a sender its message was read.
      if (implicit) recordReads(this.db, args.caller, trimmed.map(m => m.id))
      // An implicit read returns what the caller has not read (the one unread
      // rule in coordination.ts: mail the host delivered into the session is
      // read already), so the cursor moves over everything up to the first
      // message that is still unread, read here or before.
      if (implicit) {
        const cursor = this.readThrough(args.caller, callerTeam, callerRole, storedCursor)
        if (cursor > storedCursor) {
          this.db.prepare(
            `UPDATE agents
                SET last_processed_event_id = ?
              WHERE agent_id = ? AND last_processed_event_id < ?`
          ).run(cursor, args.caller, cursor)
          new LocalDeliveryStore(this.db).consumeThrough(args.caller, cursor)
        }
      }
      return { messages: trimmed, has_more, last_event_id }
    })
    const result = tx()
    if (implicit) localArrivalHub(this.db).publish()
    return result
  }
}
