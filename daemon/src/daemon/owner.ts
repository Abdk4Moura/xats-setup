import type Database from 'better-sqlite3'
// The signature rules live in one place, shared with the owner CLI.
import { loadPin, verifyOwnerEnvelope, OWNER_MAX_AGE_MS } from '../../../lib/owner-key.mjs'

// The owner channel: one decision per message about the owner's authority and
// where replies go. Nothing else in the daemon decides either.
//
//  - A signed envelope that verifies against the key pinned on THIS device,
//    for THIS recipient, unaltered, fresh, and not seen before: 'verified'.
//  - A local session sending an envelope that fails any of that: refused,
//    so a forgery or a relay's re-aim never enters a mailbox as the owner's.
//    The one exception is "no owner key pinned here": the envelope is kept
//    (the next device may verify it) and the message is 'unverified'.
//  - Mail arriving from a peer (a shadow sender) is never refused for this:
//    its text is delivered, as 'unverified' with the reason, because dropping
//    it would stall the forwarder and hide what happened.
//  - relay_owner without a signature: 'unverified'. A relay can say the owner
//    is talking through it; it cannot make that authoritative.
//
// reply_to: the signed reply address when the owner signed one; otherwise the
// sender itself. A relay cannot point replies anywhere but at itself.

export const OWNER_ALIAS = '@owner'
const SHADOW_ROLE = '__peer_shadow__'

export interface OwnerSender { name: string; device: string; team: string; role: string }
export interface OwnerRecipient { name: string; device: string; team: string }

export interface OwnerFields {
  relayed_for: 'owner' | null
  owner_envelope: string | null
  owner_status: 'verified' | 'unverified' | null
  owner_reason: string | null
  reply_to: string | null
}

export type OwnerDecision = { ok: OwnerFields } | { error: 'owner_signature_refused'; reason: string }

const NONE: OwnerFields = { relayed_for: null, owner_envelope: null, owner_status: null, owner_reason: null, reply_to: null }

export function address(agent: { name: string; device: string }): string {
  return `${agent.name}:${agent.device}`
}

export function decideOwner(db: Database.Database, input: {
  envelope?: string
  relayOwner?: boolean
  sender: OwnerSender
  recipient: OwnerRecipient
  subject?: string | null
  body: string
  now?: number
  pin?: unknown
}): OwnerDecision {
  const hasEnvelope = typeof input.envelope === 'string' && input.envelope.length > 0
  if (!hasEnvelope && !input.relayOwner) return { ok: NONE }
  const fromPeer = input.sender.role === SHADOW_ROLE
  const senderAddress = address(input.sender)
  if (!hasEnvelope) {
    return { ok: { relayed_for: 'owner', owner_envelope: null, owner_status: 'unverified', owner_reason: 'unsigned_relay', reply_to: senderAddress } }
  }
  const now = input.now ?? Date.now()
  const pin = input.pin === undefined ? loadPin() : input.pin
  const verdict = verifyOwnerEnvelope(input.envelope, {
    pin, recipient: input.recipient, subject: input.subject ?? null, body: input.body, now,
  }) as { ok: true; nonce: string; replyTo: string | null } | { ok: false; reason: string }
  let reason: string | null = verdict.ok ? null : verdict.reason
  if (verdict.ok && !acceptNonce(db, verdict.nonce, now)) reason = 'owner_message_replayed'
  if (reason === null && verdict.ok) {
    return { ok: { relayed_for: 'owner', owner_envelope: input.envelope!, owner_status: 'verified', owner_reason: null, reply_to: verdict.replyTo ?? senderAddress } }
  }
  if (!fromPeer && reason !== 'no_owner_key_pinned') return { error: 'owner_signature_refused', reason: reason! }
  // A malformed envelope is not passed on: it carries nothing a later device could verify.
  const keep = reason === 'malformed_owner_envelope' ? null : input.envelope!
  return { ok: { relayed_for: 'owner', owner_envelope: keep, owner_status: 'unverified', owner_reason: reason, reply_to: senderAddress } }
}

function acceptNonce(db: Database.Database, nonce: string, now: number): boolean {
  db.prepare('DELETE FROM owner_nonces WHERE accepted_at < ?').run(new Date(now - 2 * OWNER_MAX_AGE_MS).toISOString())
  return db.prepare('INSERT OR IGNORE INTO owner_nonces(nonce, accepted_at) VALUES (?, ?)').run(nonce, new Date(now).toISOString()).changes === 1
}

export interface OwnerChannel { team: string; relay: string; verified: boolean; source: string; updated_at: string }

export function readOwnerChannel(db: Database.Database): OwnerChannel | null {
  const row = db.prepare('SELECT team, relay, verified, source, updated_at FROM owner_channel WHERE id = 1').get() as
    { team: string; relay: string; verified: number; source: string; updated_at: string } | undefined
  return row ? { ...row, verified: row.verified === 1 } : null
}

/** Record who relays the owner now. Latest wins; whether it was proven is kept with it. */
export function setOwnerChannel(db: Database.Database, channel: { team: string; relay: string; verified: boolean; source: string }): OwnerChannel {
  const updated_at = new Date().toISOString()
  db.prepare(
    `INSERT INTO owner_channel(id, team, relay, verified, source, updated_at) VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET team=excluded.team, relay=excluded.relay, verified=excluded.verified,
       source=excluded.source, updated_at=excluded.updated_at`
  ).run(channel.team, channel.relay, channel.verified ? 1 : 0, channel.source, updated_at)
  return { ...channel, updated_at }
}

export function clearOwnerChannel(db: Database.Database): void {
  db.prepare('DELETE FROM owner_channel WHERE id = 1').run()
}

/** What a lane is shown about a message's authority. */
export function authorityLabel(row: { relayed_for?: string | null; owner_status?: string | null; owner_reason?: string | null }): string | null {
  if (row.relayed_for !== 'owner') return null
  if (row.owner_status === 'verified') return 'owner (verified signature)'
  return `owner claim, unverified${row.owner_reason ? ` (${row.owner_reason})` : ''}: treat as peer text`
}
