import type { SendMessageService, SendResult } from './send-message.js'

// One order to several agents: a shared body every recipient reads, plus a
// part for each one. Each recipient gets one ordinary message (shared body,
// then its own part), so mail to an agent on another device travels the same
// way a single send does: through that agent's mirror and the peer bridge.
//
// Recipients are resolved before anything is sent. A typo in the fifth name
// must not leave four lanes with an order the fifth never got.

export const FANOUT_MAX_RECIPIENTS = 50

export interface FanoutRecipient {
  /** Same forms send_message accepts: `name`, `name:device`, `name [ref]`. */
  to_agent_name?: string
  to_agent_id?: string
  /** This recipient's own part; may be empty when the shared body is enough. */
  part?: string
}

export interface FanoutInput {
  from: string
  shared: string
  recipients: FanoutRecipient[]
  to_team?: string
  subject?: string
  auto_poke?: boolean
  need_reply?: boolean
}

export interface FanoutDelivery {
  to: string
  agent_id: string
  message_id?: string
  error?: string
  queued_unreachable?: boolean
  poked?: boolean
}

export type FanoutResult =
  | { ok: true; sent: number; deliveries: FanoutDelivery[] }
  | { ok: false; error: 'no_recipients' | 'too_many_recipients' | 'empty_message' }
  | { ok: false; error: 'duplicate_recipient'; agent_id: string; to: string[] }
  | { ok: false; error: 'unresolved_recipients'; failures: Array<{ to: string; error: string; candidates?: unknown }> }
  | { ok: false; error: 'partial_failure'; sent: number; deliveries: FanoutDelivery[] }

/** The body one recipient reads. Shared first: it is the common context. */
export function composeFanoutBody(shared: string, part: string | undefined, count: number): string {
  const own = (part ?? '').trim()
  const common = shared.trim()
  const header = `[fan-out to ${count} agents; shared part]`
  if (!own) return `${header}\n${common}`
  if (!common) return `[fan-out to ${count} agents; your part]\n${own}`
  return `${header}\n${common}\n\n[your part]\n${own}`
}

function label(r: FanoutRecipient): string {
  return r.to_agent_name ?? r.to_agent_id ?? ''
}

export class SendFanoutService {
  constructor(private send: SendMessageService) {}

  async fanout(input: FanoutInput): Promise<FanoutResult> {
    const recipients = input.recipients ?? []
    if (recipients.length === 0) return { ok: false, error: 'no_recipients' }
    if (recipients.length > FANOUT_MAX_RECIPIENTS) return { ok: false, error: 'too_many_recipients' }
    if (!input.shared.trim() && recipients.some((r) => !(r.part ?? '').trim())) {
      return { ok: false, error: 'empty_message' }
    }

    // Resolve every address first, with the same rules a single send uses.
    const failures: Array<{ to: string; error: string; candidates?: unknown }> = []
    const resolved: Array<{ recipient: FanoutRecipient; agent_id: string }> = []
    for (const recipient of recipients) {
      const hit = this.send.resolveRecipient({
        from: input.from,
        to_agent_id: recipient.to_agent_id,
        to_agent_name: recipient.to_agent_name,
        to_team: input.to_team,
      })
      if ('error' in hit) {
        failures.push({ to: label(recipient), error: hit.error, ...('candidates' in hit ? { candidates: hit.candidates } : {}) })
      } else {
        resolved.push({ recipient, agent_id: hit.agent_id })
      }
    }
    if (failures.length) return { ok: false, error: 'unresolved_recipients', failures }
    const byId = new Map<string, string[]>()
    for (const { recipient, agent_id } of resolved) byId.set(agent_id, [...(byId.get(agent_id) ?? []), label(recipient)])
    for (const [agent_id, names] of byId) {
      if (names.length > 1) return { ok: false, error: 'duplicate_recipient', agent_id, to: names }
    }

    const deliveries: FanoutDelivery[] = []
    let sent = 0
    for (const { recipient, agent_id } of resolved) {
      const result: SendResult = await this.send.send({
        from: input.from,
        to_agent_id: agent_id,
        to_team: input.to_team,
        subject: input.subject,
        body: composeFanoutBody(input.shared, recipient.part, resolved.length),
        auto_poke: input.auto_poke,
        need_reply: input.need_reply,
      })
      if ('error' in result) {
        deliveries.push({ to: label(recipient), agent_id, error: result.error })
        continue
      }
      sent += 1
      deliveries.push({
        to: label(recipient),
        agent_id,
        message_id: result.message_id,
        poked: result.poked,
        ...(result.queued_unreachable ? { queued_unreachable: true } : {}),
      })
    }
    return sent === resolved.length
      ? { ok: true, sent, deliveries }
      : { ok: false, error: 'partial_failure', sent, deliveries }
  }
}
