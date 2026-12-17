import type { AgentListRow } from '../storage/agents-repo.js'
import { formatAgentAddress } from '../storage/agent-ref.js'
import type { DeliverySpec } from '../lib/delivery-spec.js'
import type { PublicActivity } from '../storage/coordination.js'

export type PublicDelivery =
  | { kind: 'none' }
  | { kind: 'codex-appserver' }
  | { kind: 'opencode-server' }
  | { kind: 'claude-channel'; channel_session_id: string }

export interface PublicAgentListRow {
  agent_id: string
  /** Stable short reference derived from agent_id; survives restarts/renames. */
  ref: string
  /** `name [ref]` address accepted by send_message. */
  address: string
  agent_type: AgentListRow['agent_type']
  agent_type_name: AgentListRow['agent_type_name']
  device: string
  team: string
  role: string
  /** Free-text purpose label ("lifecycle lane"); null when unset. */
  purpose: string | null
  name: string
  model: string | null
  session_key: string | null
  tmux_pane_id: string | null
  delivery: PublicDelivery
  channel_session_id: string | null
  last_seen_at: string
  online: boolean
  /** busy/idle and the last tool call, as the agent's runtime (or its peer) last reported. */
  activity?: PublicActivity | null
}

function projectDelivery(delivery: DeliverySpec): PublicDelivery {
  if (delivery.kind === 'claude-channel') {
    return {
      kind: 'claude-channel',
      channel_session_id: delivery.channel_session_id,
    }
  }
  return { kind: delivery.kind }
}

export function toPublicAgentRow(row: AgentListRow, ref: string): PublicAgentListRow {
  return {
    agent_id: row.agent_id,
    ref,
    address: formatAgentAddress(row.name, ref),
    agent_type: row.agent_type,
    agent_type_name: row.agent_type_name,
    device: row.device,
    team: row.team,
    role: row.role,
    purpose: row.purpose ?? null,
    name: row.name,
    model: row.model,
    session_key: row.session_key,
    tmux_pane_id: row.tmux_pane_id,
    delivery: projectDelivery(row.delivery),
    channel_session_id:
      row.delivery.kind === 'claude-channel'
        ? row.delivery.channel_session_id
        : null,
    last_seen_at: row.last_seen_at,
    online: row.online,
  }
}
