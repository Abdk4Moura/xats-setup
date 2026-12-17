import type Database from 'better-sqlite3'
import { deserializeFields, fieldsWhere, parseFields, type MessageFields } from '../lib/message-fields.js'
import { readsFor, type ReadReceipt } from '../storage/coordination.js'

export interface FoundMessage {
  id: string
  event_id: number
  direction: 'sent' | 'received'
  from_agent_id: string
  from_name: string | null
  from_device: string | null
  to_agent_id: string | null
  to_name: string | null
  to_device: string | null
  /** Set for mail sent to a role (broadcast_to_role) rather than one agent. */
  to_role: string | null
  subject: string | null
  body: string
  fields: MessageFields | null
  sent_at: string
  /** For mail the caller sent: who read it and when. */
  reads?: ReadReceipt[]
}

/**
 * Query the caller's own mail (sent or received) by typed fields. Read-only:
 * it never moves the inbox cursor and never records a read.
 */
export function findMessages(db: Database.Database, caller: string, input: {
  fields?: unknown; direction?: 'sent' | 'received' | 'any'; limit?: number; include_body?: boolean
}): { messages: FoundMessage[] } | { error: string; detail?: string } {
  const parsed = parseFields(input.fields)
  if ('error' in parsed) return parsed
  const me = db.prepare('SELECT team, role FROM agents WHERE agent_id=?').get(caller) as { team: string; role: string } | undefined
  if (!me) return { messages: [] }
  const direction = input.direction ?? 'any'
  // Received is what get_inbox would return: addressed to the caller, or to
  // the caller's role in its team (broadcast_to_role).
  const received = '(m.to_agent_id = ? OR (m.to_agent_id IS NULL AND m.to_role = ? AND m.to_team = ?))'
  const receivedParams = [caller, me.role, me.team]
  const who = direction === 'sent' ? 'm.from_agent_id = ?'
    : direction === 'received' ? received
      : `(m.from_agent_id = ? OR ${received})`
  const whoParams = direction === 'sent' ? [caller] : direction === 'received' ? receivedParams : [caller, ...receivedParams]
  const match = fieldsWhere('m.fields', parsed.ok)
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200)
  const rows = db.prepare(
    `SELECT m.id, m.event_id, m.from_agent_id, m.to_agent_id, m.to_role, m.subject, m.body, m.fields, m.sent_at,
            f.name AS from_name, f.device AS from_device, t.name AS to_name, t.device AS to_device
       FROM messages m
       LEFT JOIN agents f ON f.agent_id = m.from_agent_id
       LEFT JOIN agents t ON t.agent_id = m.to_agent_id
      WHERE ${who}${match.sql}
      ORDER BY m.event_id DESC
      LIMIT ?`
  ).all(...whoParams, ...match.params, limit) as Array<Omit<FoundMessage, 'fields' | 'direction'> & { fields: string | null }>
  return {
    messages: rows.map(row => {
      const sent = row.from_agent_id === caller
      return {
        ...row,
        body: input.include_body === false ? '' : row.body,
        direction: sent ? 'sent' as const : 'received' as const,
        fields: deserializeFields(row.fields),
        ...(sent ? { reads: readsFor(db, row.id) } : {}),
      }
    }),
  }
}
