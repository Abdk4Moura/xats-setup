import type Database from 'better-sqlite3'
import { AgentsRepo, REACHABLE_MS_DEFAULT } from '../storage/agents-repo.js'
import { toPublicAgentRow, type PublicAgentListRow } from './agent-public-row.js'
import { assignAgentRefs } from '../storage/agent-ref.js'
import { activityMap } from '../storage/coordination.js'

// Shared team-scoped agent listing used by BOTH the list_agents MCP tool and the
// GET /api/agents REST route. Kept as a single helper so the two stay in lockstep
// and produce identical output (public rows + uniform TTL-based online flag).
export function listAgentsForTeam(
  db: Database.Database,
  team: string,
  ttlMs?: number,
): { agents: PublicAgentListRow[] } {
  const agents = new AgentsRepo(db)
  const rows = agents.list({
    team,
    excludeRoles: ['__channel_proxy__'],
    ttlMs: ttlMs ?? REACHABLE_MS_DEFAULT,
  })
  // Refs are assigned per team roster, so they stay stable and collision-free
  // for every address the roster advertises.
  const refs = assignAgentRefs(rows.map((row) => row.agent_id))
  const activity = activityMap(db)
  return {
    agents: rows.map((row) => ({
      ...toPublicAgentRow(row, refs.get(row.agent_id) ?? ''),
      activity: activity.get(row.agent_id) ?? null,
    })),
  }
}

/**
 * Every agent across every team on this daemon.
 *
 * Peer federation needs the whole roster, not one team: a peer advertises what
 * it has, and the local bus serves many teams. Added here (it is not in the
 * upstream package) because our federation layer depends on it.
 */
export function listAllAgents(
  db: Database.Database,
  ttlMs?: number,
): { agents: PublicAgentListRow[] } {
  const teams = db
    .prepare(`SELECT DISTINCT team FROM agents ORDER BY team`)
    .all() as Array<{ team: string }>
  return {
    agents: teams.flatMap((row) => listAgentsForTeam(db, row.team, ttlMs).agents),
  }
}

// ---------------------------------------------------------------------------
// Filtered and compact roster (list_agents).
//
// A busy bus keeps every durable mailbox, so the raw roster is mostly offline
// identities. The default view is therefore the live agents only, one short
// line each; `all` adds the offline ones and `verbose` returns the full rows.

export interface AgentFilter {
  /** true: live only, false: offline only, undefined: both. */
  online?: boolean
  /** Device label, exact (case-insensitive). */
  device?: string
  /** Matches the structural role exactly or the purpose label as a substring. */
  role?: string
  /** Substring of the name (case-insensitive). */
  name?: string
}

export interface AgentListView {
  /** One line per agent, or the full rows with `verbose`. */
  agents: string[] | PublicAgentListRow[]
  shown: number
  /** Rows that matched every filter except the default live-only one. */
  hidden_offline: number
  hint?: string
}

const STRUCTURAL_ROLES = new Set(['__peer_shadow__', '__channel_proxy__', 'default'])
const SHADOW_TYPE_NAME = 'xats-peer-shadow'

export function matchesAgentFilter(row: PublicAgentListRow, filter: AgentFilter): boolean {
  if (filter.online !== undefined && row.online !== filter.online) return false
  if (filter.device !== undefined && row.device.toLowerCase() !== filter.device.toLowerCase()) return false
  if (filter.name !== undefined && !row.name.toLowerCase().includes(filter.name.toLowerCase())) return false
  if (filter.role !== undefined) {
    const want = filter.role.toLowerCase()
    const roleHit = row.role.toLowerCase() === want
    const purposeHit = row.purpose !== null && row.purpose.toLowerCase().includes(want)
    if (!roleHit && !purposeHit) return false
  }
  return true
}

function ago(iso: string | null, now: number): string {
  const at = iso ? Date.parse(iso) : NaN
  if (!Number.isFinite(at)) return '?'
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 90) return `${s}s`
  if (s < 90 * 60) return `${Math.round(s / 60)}m`
  if (s < 36 * 3600) return `${Math.round(s / 3600)}h`
  return `${Math.round(s / 86400)}d`
}

/** `name [ref] on device: purpose (kind, seen 12s ago)`. The lead is a
 *  send_message address as it stands. */
export function compactAgentLine(
  row: PublicAgentListRow & { offline_since?: string | null },
  now: number = Date.now(),
): string {
  const label = row.purpose ?? (STRUCTURAL_ROLES.has(row.role) ? '' : row.role)
  const kind = row.agent_type_name === SHADOW_TYPE_NAME
    ? 'remote'
    : (row.agent_type_name || row.agent_type || 'unknown')
  const presence = row.online
    ? `seen ${ago(row.last_seen_at, now)} ago`
    : `offline ${ago(row.offline_since ?? row.last_seen_at, now)}`
  // What its runtime last reported: `busy, Bash 12s ago` or `idle, Edit 4m ago`.
  const act = row.activity
  const doing = act
    ? `, ${act.state ?? 'state unknown'}${act.last_tool ? `, ${act.last_tool} ${ago(act.last_tool_at, now)} ago` : ''}`
    : ''
  return `${row.address} on ${row.device}: ${label || '(no purpose)'} (${kind}, ${presence}${doing})`
}

export function listAgentsView(
  db: Database.Database,
  team: string,
  opts: AgentFilter & { all?: boolean; verbose?: boolean; now?: number } = {},
): AgentListView {
  const repo = new AgentsRepo(db)
  const rows = repo.list({ team, excludeRoles: ['__channel_proxy__'], ttlMs: REACHABLE_MS_DEFAULT })
  const refs = assignAgentRefs(rows.map((row) => row.agent_id))
  const activity = activityMap(db)
  const full = rows.map((row) => ({
    ...toPublicAgentRow(row, refs.get(row.agent_id) ?? ''),
    activity: activity.get(row.agent_id) ?? null,
    offline_since: row.offline_since,
  }))
  const { all, verbose, now, ...filter } = opts
  const defaultLiveOnly = filter.online === undefined && !all
  const effective: AgentFilter = defaultLiveOnly ? { ...filter, online: true } : filter
  const matched = full.filter((row) => matchesAgentFilter(row, effective))
  const hidden = defaultLiveOnly
    ? full.filter((row) => !row.online && matchesAgentFilter(row, filter)).length
    : 0
  // Live first, then most recently seen: the rows a coordinator wants on top.
  matched.sort((a, b) => Number(b.online) - Number(a.online) || b.last_seen_at.localeCompare(a.last_seen_at))
  const view: AgentListView = {
    agents: verbose
      ? matched.map(({ offline_since: _offline, ...row }) => row)
      : matched.map((row) => compactAgentLine(row, now)),
    shown: matched.length,
    hidden_offline: hidden,
  }
  if (hidden > 0) view.hint = `${hidden} offline agent(s) hidden; pass all: true to include them`
  return view
}
