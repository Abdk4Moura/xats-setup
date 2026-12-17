// A daemon restart drops every in-memory MCP session binding. These helpers keep
// the recovery rule in one testable place: rebind the identity the caller
// provably is, and never guess between several.
//
//  - Exactly one identity lost its binding: it.
//  - Several did: the one whose recorded ui pid (the Claude process) is the
//    calling process or one of its ancestors, when exactly one matches. The
//    caller's process is read from the loopback socket by the daemon itself
//    (peer-process.ts), never taken from the request.
//  - Otherwise none (the session recovers through xats_bind).
export interface LostBinding {
  agent_id: string
  team: string
  runtime_ui_pid?: number | null
}

export function selectRebindCandidate(lost: readonly LostBinding[], callerPids: readonly number[] = []): LostBinding | null {
  if (!Array.isArray(lost)) return null
  if (lost.length > 1 && callerPids.length) {
    const mine = lost.filter((row) => typeof row?.runtime_ui_pid === 'number' && callerPids.includes(row.runtime_ui_pid))
    return mine.length === 1 ? selectRebindCandidate(mine) : null
  }
  if (lost.length !== 1) return null
  const candidate = lost[0]
  if (!candidate || typeof candidate.agent_id !== 'string' || !candidate.agent_id ||
      typeof candidate.team !== 'string' || !candidate.team) return null
  return { agent_id: candidate.agent_id, team: candidate.team }
}
