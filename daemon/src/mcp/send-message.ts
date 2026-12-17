import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { AgentsRepo, REACHABLE_MS_DEFAULT, isAgentLive } from '../storage/agents-repo.js'
import { resolveAlias } from '../storage/merge-split-identities.js'
import type { EventsOutbox } from '../storage/events-outbox.js'
import type { AutoPokeSkipReason, FanoutDeps } from './auto-poke-fanout.js'
import { parseDeliveryRow, type DeliverySpec } from '../lib/delivery-spec.js'
import { runFanoutWithRetry } from './fanout-with-retry.js'
import { recordInitialDeliveryStatuses } from './delivery-status.js'
import { resolveAgentAddress, type AddressCandidate } from '../storage/agent-ref.js'
import { LocalDeliveryStore } from '../storage/local-delivery.js'
import { localArrivalHub } from '../daemon/local-arrival.js'
import { decideOwner, readOwnerChannel, setOwnerChannel, OWNER_ALIAS, type OwnerFields } from '../daemon/owner.js'
import { parseFields, serializeFields, type MessageFields } from '../lib/message-fields.js'
import { activityFor, deliveryWarning, recipientBacklog, type Backlog, type PublicActivity } from '../storage/coordination.js'
import { applyTaskFieldsFromMessage } from './tasks.js'
export type { AutoPokeFn, AutoPokeSkipReason } from './auto-poke-fanout.js'

export type SendMessageDeps = FanoutDeps

export interface SendInput {
  from: string
  to_agent_id?: string
  to_agent_name?: string
  to_team?: string
  subject?: string
  body: string
  auto_poke?: boolean
  need_reply?: boolean
  /** The sender carries the owner's words (see daemon/owner.ts). */
  relay_owner?: boolean
  /** The owner's signed envelope for this exact message and recipient. */
  owner_envelope?: string
  /** Answer this message: go to its reply_to (or its sender). Replaces to_*. */
  reply_to_message_id?: string
  /** Typed structured fields (run_id, branch, commit, pr, task_id, ...). */
  fields?: unknown
}

interface SuccessResult {
  message_id: string
  event_id: number
  recipients: string[]
  poked: boolean
  poke_skip_reasons?: Array<{ agent_id: string; reason: AutoPokeSkipReason }>
  retry_scheduled: boolean
  retry_delays_s?: number[]
  /** Stored for a recipient past the reachability window; no wake attempted. */
  queued_unreachable?: boolean
  unreachable_seconds?: number
  /** Set when the message carries (or claims) the owner's authority. */
  owner_status?: 'verified' | 'unverified'
  owner_reason?: string
  /** Where the message went when it was addressed to @owner or as a reply. */
  routed_to?: string
  owner_channel_verified?: boolean
  fields?: MessageFields
  /** What the recipient's runtime last reported: busy or idle, and its last tool call. */
  recipient_activity?: PublicActivity | null
  /** What the recipient has not read yet, this message included. */
  recipient_unread?: Backlog
  /** Set when older mail to this recipient is still unread: how long, and what it is doing. */
  delivery_warning?: string
  /** Set when the message reported a task state the daemon applied. */
  task_update?: { task_id: string; state: string }
}

export type SendResult =
  | SuccessResult
  | { error: 'unknown_recipient' }
  | { error: 'ambiguous_recipient' }
  | { error: 'missing_recipient' }
  | { error: 'invalid_to_agent_name' }
  | { error: 'invalid_fields'; detail: string }
  | { error: 'ambiguous_address'; candidates: AddressCandidate[] }
  | { error: 'ref_not_found'; candidates: AddressCandidate[] }
  | { error: 'owner_signature_refused'; reason: string }
  | { error: 'owner_unreachable'; detail: string }
  | { error: 'unknown_message' }

interface RecipientPokeRow {
  agent_id: string
  tmux_pane_id: string | null
  delivery: DeliverySpec
}

interface RecipientLookupRow {
  agent_id: string
  team: string
  tmux_pane_id: string | null
  delivery_kind: string
  delivery_payload: string | null
}

export function parseToAgentName(
  raw: string,
  callerDevice: string
):
  | { ok: { name: string; device: string } }
  | { error: 'invalid_to_agent_name' } {
  const colon = raw.indexOf(':')
  if (colon < 0) {
    return { ok: { name: raw, device: callerDevice } }
  }
  const name = raw.slice(0, colon)
  const device = raw.slice(colon + 1)
  if (name.length === 0 || device.length === 0) {
    return { error: 'invalid_to_agent_name' }
  }
  return { ok: { name, device } }
}

export class SendMessageService {
  constructor(
    private db: Database.Database,
    private agents: AgentsRepo,
    private events: EventsOutbox,
    private deps: SendMessageDeps = {}
  ) {}

  /**
   * Team-scoped address resolution. `name [ref]` is authoritative; a bare name
   * (or legacy `name:device`) resolves only when unambiguous. Ambiguity is
   * reported with candidates instead of silently picking one.
   */
  private resolveAddress(raw: string, team: string, localDevice: string): string | SendResult {
    const legacy = parseToAgentName(raw, localDevice)
    if ('error' in legacy) return legacy
    if (!raw.trim().endsWith(']') && raw.includes(':')) {
      // `name:device` names exactly one row (or the identity an old, merged
      // name now stands for).
      const hit = this.agents.findByIdentity({ device: legacy.ok.device, team, name: legacy.ok.name })
      if (hit) return hit.agent_id
      return resolveAlias(this.db, legacy.ok.device, team, legacy.ok.name) ?? { error: 'unknown_recipient' }
    }
    // A bare name is resolved over every device the same way: the unique
    // holder, else the unique live holder, else refused with the candidates.
    // It never silently prefers this device.
    const roster = this.db.prepare(
      `SELECT agent_id, device, name, last_seen_at, binding_lost FROM agents WHERE team=? AND role != '__channel_proxy__'`
    ).all(team) as Array<{ agent_id: string; device: string; name: string; last_seen_at: string; binding_lost: number }>
    const ttlMs = REACHABLE_MS_DEFAULT
    const addressable = roster.map((row) => ({
      agent_id: row.agent_id, device: row.device, name: row.name,
      live: Number(row.binding_lost ?? 0) !== 1 && isAgentLive(row, { ttlMs }),
    }))
    const resolved = resolveAgentAddress(raw, addressable)
    if ('error' in resolved && resolved.error === 'unknown_recipient' && !raw.trim().endsWith(']')) {
      return resolveAlias(this.db, localDevice, team, legacy.ok.name) ?? resolved
    }
    return 'error' in resolved ? resolved : resolved.agent_id
  }

  /**
   * Turn the two indirect addresses into a plain name: "@owner" goes to the
   * session that relays the owner now, and a reply goes to the answered
   * message's reply_to (or its sender). One place, so both stay consistent.
   */
  private redirect(input: SendInput, fromRow: { agent_id: string; team: string }):
    | { input: SendInput; routed_to?: string; owner_channel_verified?: boolean }
    | SendResult {
    if (input.reply_to_message_id) {
      if (input.to_agent_id || input.to_agent_name) return { error: 'ambiguous_recipient' }
      const msg = this.db.prepare(
        `SELECT m.reply_to, m.from_team, a.name, a.device FROM messages m
           LEFT JOIN agents a ON a.agent_id = m.from_agent_id
          WHERE m.id = ? AND m.to_agent_id = ?`
      ).get(input.reply_to_message_id, fromRow.agent_id) as
        { reply_to: string | null; from_team: string; name: string | null; device: string | null } | undefined
      if (!msg) return { error: 'unknown_message' }
      const target = msg.reply_to ?? (msg.name && msg.device ? `${msg.name}:${msg.device}` : null)
      if (!target) return { error: 'unknown_recipient' }
      return { input: { ...input, to_agent_name: target, to_team: msg.from_team }, routed_to: target }
    }
    if (input.to_agent_name === OWNER_ALIAS) {
      const channel = readOwnerChannel(this.db)
      if (!channel) return { error: 'owner_unreachable', detail: 'no session relays the owner on this bus; nothing has arrived through one and no session declared it (owner_channel relay)' }
      return {
        input: { ...input, to_agent_name: channel.relay, to_team: channel.team },
        routed_to: channel.relay,
        owner_channel_verified: channel.verified,
      }
    }
    return { input }
  }

  /** Unread backlog and activity of a recipient, and the warning a sender should see. */
  private recipientState(agentId: string): { recipient_activity: PublicActivity | null; recipient_unread: Backlog; delivery_warning?: string } {
    const activity = activityFor(this.db, agentId)
    const backlog = recipientBacklog(this.db, agentId)
    const warning = deliveryWarning(backlog, activity)
    return { recipient_activity: activity, recipient_unread: backlog, ...(warning ? { delivery_warning: warning } : {}) }
  }

  /**
   * Who a send would reach, without sending. The single resolution rule for
   * send_message, send_message_by_id and send_fanout.
   */
  resolveRecipient(input: Pick<SendInput, 'from' | 'to_agent_id' | 'to_agent_name' | 'to_team'>):
    | { agent_id: string; fromTeam: string; toTeam: string }
    | Exclude<SendResult, { message_id: string }> {
    const hasId = typeof input.to_agent_id === 'string' && input.to_agent_id.length > 0
    const hasName = typeof input.to_agent_name === 'string' && input.to_agent_name.length > 0
    if (!hasId && !hasName) return { error: 'missing_recipient' }
    if (hasId && hasName) return { error: 'ambiguous_recipient' }
    const fromRow = this.agents.findById(input.from)
    if (!fromRow) return { error: 'unknown_recipient' }
    const fromTeam = fromRow.team
    const toTeam = input.to_team ?? fromTeam
    let resolvedId: string
    if (hasId) {
      resolvedId = input.to_agent_id!
    } else {
      const resolved = this.resolveAddress(input.to_agent_name!, toTeam, fromRow.device)
      if (typeof resolved !== 'string') return resolved as Exclude<SendResult, { message_id: string }>
      resolvedId = resolved
    }
    const row = this.db.prepare(`SELECT team FROM agents WHERE agent_id=?`).get(resolvedId) as { team: string } | undefined
    if (!row || row.team !== toTeam) return { error: 'unknown_recipient' }
    return { agent_id: resolvedId, fromTeam, toTeam }
  }

  async send(original: SendInput): Promise<SendResult> {
    const fromRow = this.agents.findById(original.from)
    if (!fromRow) return { error: 'unknown_recipient' }
    const redirected = this.redirect(original, fromRow)
    if ('error' in redirected) return redirected
    const input = (redirected as { input: SendInput }).input
    const routing = {
      ...((redirected as { routed_to?: string }).routed_to ? { routed_to: (redirected as { routed_to: string }).routed_to } : {}),
      ...((redirected as { owner_channel_verified?: boolean }).owner_channel_verified !== undefined
        ? { owner_channel_verified: (redirected as { owner_channel_verified: boolean }).owner_channel_verified } : {}),
    }
    const parsedFields = parseFields(input.fields)
    if ('error' in parsedFields) return parsedFields
    const fields = parsedFields.ok
    const target = this.resolveRecipient(input)
    if ('error' in target) return target
    const { fromTeam, toTeam } = target
    const resolvedId = target.agent_id

    const rcpt = this.db.prepare(
      `SELECT
         agent_id,
         team,
         tmux_pane_id,
         delivery_kind,
         delivery_payload,
         last_seen_at,
         name,
         device
       FROM agents
       WHERE agent_id=?`
    )
      .get(resolvedId) as RecipientLookupRow & { last_seen_at: string; name: string; device: string } | undefined
    if (!rcpt || rcpt.team !== toTeam) return { error: 'unknown_recipient' }

    const owner = decideOwner(this.db, {
      envelope: input.owner_envelope,
      relayOwner: input.relay_owner,
      sender: { name: fromRow.name, device: fromRow.device, team: fromRow.team, role: fromRow.role },
      recipient: { name: rcpt.name, device: rcpt.device, team: rcpt.team },
      subject: input.subject ?? null,
      body: input.body,
    })
    if ('error' in owner) return owner
    const ownerFields = owner.ok
    const ownerResult = {
      ...routing,
      ...(ownerFields.owner_status ? { owner_status: ownerFields.owner_status } : {}),
      ...(ownerFields.owner_reason ? { owner_reason: ownerFields.owner_reason } : {}),
    }

    // Reachability does not decide whether mail exists: the mailbox is durable.
    // It only decides whether a wake can be attempted now. A recipient past the
    // window still receives the stored message, marked queued_unreachable, so a
    // reply is never lost just because the other side went quiet.
    const ttlMs = REACHABLE_MS_DEFAULT
    const lastSeenMs = new Date(rcpt.last_seen_at).getTime()
    const ageMs = Date.now() - lastSeenMs
    const reachable = Number.isFinite(lastSeenMs) && ageMs <= ttlMs
    const unreachableSeconds = reachable ? 0 : Math.max(0, Math.floor(ageMs / 1000))

    const recipientRow: RecipientPokeRow = {
      agent_id: rcpt.agent_id,
      tmux_pane_id: rcpt.tmux_pane_id,
      delivery: parseDeliveryRow(rcpt),
    }

    const localOwner = new LocalDeliveryStore(this.db).hasLiveLease(rcpt.agent_id)
    const baseResult = this.insert({ fromTeam, toTeam, from: input.from, toAgentId: rcpt.agent_id, input, localOwner, owner: ownerFields, fields })
    const taskUpdate = fields ? applyTaskFieldsFromMessage(this.db, {
      messageId: baseResult.message_id, from: input.from, to: rcpt.agent_id, team: toTeam, fields,
    }) : null
    const coordination = {
      ...(fields ? { fields } : {}),
      ...this.recipientState(rcpt.agent_id),
      ...(taskUpdate ? { task_update: taskUpdate } : {}),
    }
    // A message carrying the owner's words says where the owner can be reached.
    if (ownerFields.relayed_for === 'owner' && ownerFields.reply_to) {
      setOwnerChannel(this.db, {
        team: toTeam, relay: ownerFields.reply_to,
        verified: ownerFields.owner_status === 'verified', source: `message:${baseResult.message_id}`,
      })
    }
    // Wake only after the message and intent transaction commits.
    localArrivalHub(this.db).publish()

    // Background jobs are woken by the xats mod, which finds the job identity
    // through CLAUDE_JOB_DIR like any session. The wake file stays for jobs
    // started before that mod, and costs nothing.
    const delivery = parseDeliveryRow(rcpt)
    if (delivery.kind === 'claude-job' && delivery.job_dir) {
      try {
        const fs = await import('node:fs/promises')
        const wakePath = `${delivery.job_dir}/.xats-wake`
        await fs.writeFile(wakePath, new Date().toISOString())
      } catch { /* best-effort: job_dir may not exist yet */ }
    }

    if (!reachable) {
      // No wake attempt: record why, but keep the stored message authoritative.
      recordInitialDeliveryStatuses(this.db, {
        messageId: baseResult.message_id,
        recipients: [rcpt.agent_id],
        delivered: new Set(),
        skipped: [{ agent_id: rcpt.agent_id, reason: 'queued_unreachable' }],
      })
      return { ...baseResult, ...ownerResult, ...coordination, poked: false, retry_scheduled: false, queued_unreachable: true, unreachable_seconds: unreachableSeconds }
    }

    const autoPokeEnabled = input.auto_poke !== false
    if (!autoPokeEnabled && !localOwner) {
      recordInitialDeliveryStatuses(this.db, {
        messageId: baseResult.message_id,
        recipients: [rcpt.agent_id],
        delivered: new Set(),
        skipped: [],
        autoPokeDisabled: true,
      })
      return { ...baseResult, ...ownerResult, ...coordination, poked: false, retry_scheduled: false }
    }

    const envelope = await runFanoutWithRetry({
      db: this.db,
      team: toTeam,
      fromAgentId: input.from,
      recipients: [recipientRow],
      body: input.body,
      deps: this.deps,
      messageId: baseResult.message_id,
      sentAt: baseResult.sent_at
    })
    return {
      message_id: baseResult.message_id,
      event_id: baseResult.event_id,
      recipients: baseResult.recipients,
      ...ownerResult,
      ...envelope,
      ...coordination,
    }
  }

  private insert(args: {
    fromTeam: string; toTeam: string; from: string; toAgentId: string; input: SendInput; localOwner: boolean; owner: OwnerFields; fields: MessageFields | null
  }): { message_id: string; event_id: number; recipients: string[]; sent_at: string } {
    const tx = this.db.transaction(() => {
      const needReply = args.input.need_reply !== false ? 1 : 0
      const event_id = this.events.append({
        from_team: args.fromTeam, to_team: args.toTeam,
        event_type: 'message_sent', actor_agent_id: args.from,
        payload: {
          recipients: [args.toAgentId],
          subject: args.input.subject ?? null,
          need_reply: needReply === 1,
          ...(args.fields ? { fields: args.fields } : {}),
        }
      })
      const sent_at = new Date().toISOString()
      const id = randomUUID()
      this.db.prepare(
        `INSERT INTO messages (id, event_id, from_team, to_team, from_agent_id, to_agent_id, to_role, subject, body, need_reply, sent_at,
                               reply_to, relayed_for, owner_envelope, owner_status, owner_reason, fields)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(id, event_id, args.fromTeam, args.toTeam, args.from,
        args.toAgentId,
        null, args.input.subject ?? null, args.input.body, needReply, sent_at,
        args.owner.reply_to, args.owner.relayed_for, args.owner.owner_envelope, args.owner.owner_status, args.owner.owner_reason, serializeFields(args.fields))
      // Exactly one owner: a live local lease owns delivery for this generation,
      // whether or not auto-poke (a tmux wake) is enabled. Without a lease the
      // polling path owns it and no outbox row exists, so both can never act.
      if (args.from !== args.toAgentId && args.localOwner) {
        new LocalDeliveryStore(this.db).enqueue({ messageId: id, agentId: args.toAgentId, eventId: event_id })
      }
      return { message_id: id, event_id, sent_at }
    })
    const { message_id, event_id, sent_at } = tx()
    return { message_id, event_id, recipients: [args.toAgentId], sent_at }
  }
}
