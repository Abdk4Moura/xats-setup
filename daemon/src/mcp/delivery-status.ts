import type Database from 'better-sqlite3'
import type { AutoPokeSkipReason } from './auto-poke-fanout.js'
import { LocalDeliveryStore, type LocalDeliveryRow } from '../storage/local-delivery.js'
import { activityFor, deliveryWarning, readsFor, recipientBacklog, type Backlog, type PublicActivity, type ReadReceipt } from '../storage/coordination.js'

export type WakeStatus = 'delivered' | 'retrying' | 'skipped' | 'failed'
export type DeliverySkipReason =
  | AutoPokeSkipReason
  | 'auto_poke_disabled'
  | 'recipient_active'
  | 'retry_exhausted'
  // Stored durably, but the recipient was past the reachability window, so no
  // wake was attempted. The mailbox owns the message; nothing claims delivery.
  | 'queued_unreachable'

export interface DeliveryStatusRow {
  agent_id: string
  wake_status: WakeStatus
  skip_reason: DeliverySkipReason | null
  retry_attempts: number
  updated_at: string
  delivered_at: string | null
}

export function recordInitialDeliveryStatuses(
  db: Database.Database,
  args: {
    messageId: string
    recipients: string[]
    delivered: Set<string>
    skipped: Array<{ agent_id: string; reason: DeliverySkipReason }>
    autoPokeDisabled?: boolean
  }
): void {
  const now = new Date().toISOString()
  const skipped = new Map(args.skipped.map(x => [x.agent_id, x.reason]))
  const stmt = db.prepare(
    `INSERT INTO message_delivery_status
       (message_id, agent_id, wake_status, skip_reason, retry_attempts, updated_at, delivered_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(message_id, agent_id) DO UPDATE SET
       wake_status=excluded.wake_status,
       skip_reason=excluded.skip_reason,
       retry_attempts=excluded.retry_attempts,
       updated_at=excluded.updated_at,
       delivered_at=excluded.delivered_at`
  )
  const tx = db.transaction(() => {
    for (const agentId of args.recipients) {
      const reason = args.autoPokeDisabled ? 'auto_poke_disabled' : skipped.get(agentId)
      const delivered = args.delivered.has(agentId)
      const status: WakeStatus = delivered
        ? 'delivered'
        : reason === 'guard_failed' ? 'retrying' : 'skipped'
      stmt.run(
        args.messageId,
        agentId,
        status,
        delivered ? null : reason,
        0,
        now,
        delivered ? now : null
      )
    }
  })
  tx()
}

export function updateDeliveryStatus(
  db: Database.Database,
  messageId: string,
  agentId: string,
  args: {
    wake_status: WakeStatus
    skip_reason?: DeliverySkipReason | null
    retry_attempts?: number
    delivered_at?: string | null
  }
): void {
  const now = new Date().toISOString()
  db.prepare(
    `UPDATE message_delivery_status
     SET wake_status=?,
         skip_reason=?,
         retry_attempts=COALESCE(?, retry_attempts),
         updated_at=?,
         delivered_at=?
     WHERE message_id=? AND agent_id=?`
  ).run(
    args.wake_status,
    args.skip_reason ?? null,
    args.retry_attempts ?? null,
    now,
    args.delivered_at === undefined ? null : args.delivered_at,
    messageId,
    agentId
  )
}

export class GetDeliveryStatusService {
  constructor(private db: Database.Database) {}

  get(args: { caller: string; message_id: string }):
    | {
        message_id: string
        statuses: DeliveryStatusRow[]
        local_delivery?: LocalDeliveryRow[]
        /** Each recipient whose own inbox read returned this message, and when. */
        reads: ReadReceipt[]
        /** Per addressed recipient: read or not, and what its runtime last reported. */
        recipients: Array<{ agent_id: string; read_at: string | null; activity: PublicActivity | null; unread: Backlog; warning?: string }>
      }
    | { error: 'unknown_message' } {
    const owned = this.db.prepare(
      `SELECT to_agent_id FROM messages WHERE id=? AND from_agent_id=? LIMIT 1`
    ).get(args.message_id, args.caller) as { to_agent_id: string | null } | undefined
    if (!owned) return { error: 'unknown_message' }

    const rows = this.db.prepare(
      `SELECT agent_id, wake_status, skip_reason, retry_attempts, updated_at, delivered_at
       FROM message_delivery_status
       WHERE message_id=?
       ORDER BY agent_id ASC`
    ).all(args.message_id) as DeliveryStatusRow[]
    const store = new LocalDeliveryStore(this.db)
    store.expireLeases()
    const local = store.listForMessage(args.message_id).filter(row => row.selected === 1)
    const reads = readsFor(this.db, args.message_id)
    const readAt = new Map(reads.map(r => [r.agent_id, r.read_at]))
    const addressed = new Set([...(owned.to_agent_id ? [owned.to_agent_id] : []), ...rows.map(r => r.agent_id), ...reads.map(r => r.agent_id)])
    const recipients = [...addressed].sort().map(agent_id => {
      const activity = activityFor(this.db, agent_id)
      const unread = recipientBacklog(this.db, agent_id)
      const read_at = readAt.get(agent_id) ?? null
      // Only an unread message gets a warning; a read one is done.
      const warning = read_at ? null : deliveryWarning(unread, activity)
      return { agent_id, read_at, activity, unread, ...(warning ? { warning } : {}) }
    })
    return { message_id: args.message_id, statuses: rows, ...(local.length ? { local_delivery: local } : {}), reads, recipients }
  }
}
