import type Database from 'better-sqlite3'
import { randomBytes } from 'node:crypto'
import {
  TASK_STATES, deserializeFields, fieldsWhere, parseFields, serializeFields,
  type MessageFields, type TaskState,
} from '../lib/message-fields.js'
import { localArrivalHub } from '../daemon/local-arrival.js'

/**
 * A task is daemon state: owner, assignee, state, links, typed fields and a
 * history. It outlives any agent's context, so a coordinator that loses its
 * lane map to compaction reads it back with list_tasks.
 *
 * A task lives on its owner's daemon. The assignee may be a local agent or a
 * peer-mirrored one; a remote assignee reports progress by sending its owner a
 * message with fields { task_id, task_state }, which the owner's daemon
 * applies (applyTaskFieldsFromMessage). That is the one path by which a task
 * changes state from a message, and it is open only between the task's two
 * parties.
 *
 * The assignee's device keeps a read-only copy (origin_device set), which the
 * peer bridge refreshes on every change (exportTaskCopies on the owner's side,
 * applyTaskCopies on the assignee's), so get_task and list_tasks work there.
 * A copy never takes a write: update_task refuses it and a task report by
 * message only applies where the task is owned.
 */

export interface AgentBrief { agent_id: string; name: string | null; device: string | null }

export interface TaskView {
  task_id: string
  team: string
  title: string
  body: string | null
  owner: AgentBrief
  assignee: AgentBrief | null
  state: TaskState
  links: string[]
  fields: MessageFields | null
  created_at: string
  updated_at: string
  /** Increases on every change; a copy follows it. */
  version: number
  /** Set on a read-only copy: the device that owns the task and takes its writes. */
  owned_on?: string
  history?: TaskHistoryEntry[]
}

export interface TaskHistoryEntry { at: string; actor: AgentBrief; change: Record<string, unknown>; note: string | null; via_message_id: string | null }

interface TaskRow {
  task_id: string; team: string; title: string; body: string | null
  owner_agent_id: string; assignee_agent_id: string | null; state: TaskState
  links: string; fields: string | null; created_at: string; updated_at: string
  version: number; origin_device: string | null; copy_history: string | null
}

export type Resolve = (caller: string, address: string) => { agent_id: string } | { error: string; [k: string]: unknown }
export type Notify = (args: { from: string; to: string; subject: string; body: string; fields: MessageFields }) => Promise<unknown>

const MAX_LINKS = 32

function newTaskId(): string { return `t_${randomBytes(6).toString('hex')}` }

function validLinks(raw: unknown): { ok: string[] } | { error: 'invalid_links' } {
  if (raw === undefined) return { ok: [] }
  if (!Array.isArray(raw) || raw.length > MAX_LINKS || raw.some(l => typeof l !== 'string' || !l.length || l.length > 2048)) {
    return { error: 'invalid_links' }
  }
  return { ok: raw as string[] }
}

function taskFields(raw: unknown): { ok: MessageFields | null } | { error: 'invalid_fields'; detail: string } {
  const parsed = parseFields(raw)
  if ('error' in parsed) return parsed
  if (parsed.ok && (parsed.ok.task_id !== undefined || parsed.ok.task_state !== undefined)) {
    return { error: 'invalid_fields', detail: 'task_id and task_state describe a message about a task, not a task' }
  }
  return parsed
}

function brief(db: Database.Database, agentId: string | null): AgentBrief | null {
  if (!agentId) return null
  const row = db.prepare('SELECT name, device FROM agents WHERE agent_id=?').get(agentId) as { name: string; device: string } | undefined
  return { agent_id: agentId, name: row?.name ?? null, device: row?.device ?? null }
}

function addressOf(b: AgentBrief | null): string | null {
  return b?.name ? (b.device ? `${b.name}:${b.device}` : b.name) : null
}

function view(db: Database.Database, row: TaskRow, withHistory = false): TaskView {
  const out: TaskView = {
    task_id: row.task_id,
    team: row.team,
    title: row.title,
    body: row.body,
    owner: brief(db, row.owner_agent_id)!,
    assignee: brief(db, row.assignee_agent_id),
    state: row.state,
    links: JSON.parse(row.links) as string[],
    fields: deserializeFields(row.fields),
    created_at: row.created_at,
    updated_at: row.updated_at,
    version: row.version,
    ...(row.origin_device ? { owned_on: row.origin_device } : {}),
  }
  if (withHistory && row.origin_device) {
    out.history = row.copy_history ? JSON.parse(row.copy_history) as TaskHistoryEntry[] : []
  } else if (withHistory) {
    const events = db.prepare('SELECT actor_agent_id, at, change, note, via_message_id FROM xats_task_events WHERE task_id=? ORDER BY seq')
      .all(row.task_id) as Array<{ actor_agent_id: string; at: string; change: string; note: string | null; via_message_id: string | null }>
    out.history = events.map(e => ({ at: e.at, actor: brief(db, e.actor_agent_id)!, change: JSON.parse(e.change), note: e.note, via_message_id: e.via_message_id }))
  }
  return out
}

function appendEvent(db: Database.Database, taskId: string, actor: string, at: string, change: Record<string, unknown>, note: string | null, viaMessageId: string | null = null): void {
  db.prepare('INSERT INTO xats_task_events (task_id, actor_agent_id, at, change, note, via_message_id) VALUES (?,?,?,?,?,?)')
    .run(taskId, actor, at, JSON.stringify(change), note, viaMessageId)
  // Every recorded change bumps the version a copy follows, and wakes the peer
  // bridge (it waits on arrivals) so the copy is refreshed now, not next tick.
  db.prepare('UPDATE xats_tasks SET version = version + 1 WHERE task_id=?').run(taskId)
}

function wake(db: Database.Database): void {
  try { localArrivalHub(db).publish() } catch { /* a hint only */ }
}

// ---- copies on the assignee's device ----------------------------------------

export interface TaskCopy {
  task_id: string
  team: string
  title: string
  body: string | null
  state: TaskState
  links: string[]
  fields: MessageFields | null
  created_at: string
  updated_at: string
  version: number
  /** By (team, name): ids are per daemon, names are what both sides share. */
  owner: { name: string }
  assignee: { name: string }
  history: Array<{ at: string; actor: { name: string | null; device: string | null }; change: Record<string, unknown>; note: string | null }>
}

/**
 * What the owner's daemon ships to `device`: every task it owns whose assignee
 * is a mirror of an agent on that device. The bridge sends the ones newer than
 * what the peer confirmed and removes the copies no longer in this list.
 */
export function exportTaskCopies(db: Database.Database, device: string): TaskCopy[] {
  const rows = db.prepare(
    `SELECT t.*, o.name AS owner_name, a.name AS assignee_name FROM xats_tasks t
       JOIN agents a ON a.agent_id = t.assignee_agent_id AND a.device = ? AND a.role = '__peer_shadow__'
       JOIN agents o ON o.agent_id = t.owner_agent_id
      WHERE t.origin_device IS NULL`
  ).all(device) as Array<TaskRow & { owner_name: string; assignee_name: string }>
  return rows.map((row) => {
    const full = view(db, row, true)
    return {
      task_id: row.task_id, team: row.team, title: row.title, body: row.body, state: row.state,
      links: full.links, fields: full.fields, created_at: row.created_at, updated_at: row.updated_at, version: row.version,
      owner: { name: row.owner_name }, assignee: { name: row.assignee_name },
      history: (full.history ?? []).map((h) => ({ at: h.at, actor: { name: h.actor.name, device: h.actor.device }, change: h.change, note: h.note })),
    }
  })
}

export type CopyOutcome = 'applied' | 'current' | 'refused' | 'unmapped'

/**
 * Keep the read-only copies a peer owns. `device` is the label this daemon
 * gave the authenticated peer, never the peer's own claim: the owner must be
 * a mirror of that device's agent and the assignee an agent on this one, so a
 * peer can only place copies of its own tasks for this side's agents.
 */
export function applyTaskCopies(
  db: Database.Database,
  args: { device: string; localDevice: string; copies?: unknown[]; removals?: unknown[]; drop_all?: boolean },
): { copies: Array<{ task_id: string; version: number; outcome: CopyOutcome }>; removed: string[] } {
  const out: Array<{ task_id: string; version: number; outcome: CopyOutcome }> = []
  const removed: string[] = []
  db.transaction(() => {
    if (args.drop_all) {
      for (const r of db.prepare('SELECT task_id FROM xats_tasks WHERE origin_device=?').all(args.device) as Array<{ task_id: string }>) removed.push(r.task_id)
      db.prepare('DELETE FROM xats_tasks WHERE origin_device=?').run(args.device)
    }
    for (const id of args.removals ?? []) {
      if (typeof id !== 'string') continue
      db.prepare('DELETE FROM xats_tasks WHERE task_id=? AND origin_device=?').run(id, args.device)
      removed.push(id)
    }
    for (const raw of args.copies ?? []) {
      const c = raw as Partial<TaskCopy>
      const version = Number(c?.version)
      if (!c || typeof c.task_id !== 'string' || !/^t_[0-9a-f]{12}$/.test(c.task_id) || !Number.isSafeInteger(version) || version < 1) continue
      const reject = (outcome: CopyOutcome) => out.push({ task_id: c.task_id!, version, outcome })
      const fields = parseFields(c.fields ?? null)
      const links = validLinks(c.links ?? [])
      if (typeof c.team !== 'string' || typeof c.title !== 'string' || !c.title || c.title.length > 300 ||
          !TASK_STATES.includes(c.state as TaskState) || 'error' in fields || 'error' in links ||
          typeof c.created_at !== 'string' || typeof c.updated_at !== 'string' ||
          typeof c.owner?.name !== 'string' || typeof c.assignee?.name !== 'string') { reject('refused'); continue }
      const owner = db.prepare(`SELECT agent_id FROM agents WHERE device=? AND team=? AND name=? AND role='__peer_shadow__'`)
        .get(args.device, c.team, c.owner.name) as { agent_id: string } | undefined
      const assignee = db.prepare(`SELECT agent_id FROM agents WHERE device=? AND team=? AND name=? AND role <> '__peer_shadow__'`)
        .get(args.localDevice, c.team, c.assignee.name) as { agent_id: string } | undefined
      if (!owner || !assignee) { reject('unmapped'); continue }
      const existing = db.prepare('SELECT origin_device, version FROM xats_tasks WHERE task_id=?').get(c.task_id) as { origin_device: string | null; version: number } | undefined
      // Never overwrite a task this daemon owns, or another peer's copy.
      if (existing && existing.origin_device !== args.device) { reject('refused'); continue }
      if (existing && existing.version >= version) { reject('current'); continue }
      const history = Array.isArray(c.history) ? c.history.slice(-500).map((h) => ({
        at: String(h?.at ?? ''),
        actor: { agent_id: '', name: typeof h?.actor?.name === 'string' ? h.actor.name : null, device: typeof h?.actor?.device === 'string' ? h.actor.device : null },
        change: h?.change && typeof h.change === 'object' ? h.change : {},
        note: typeof h?.note === 'string' ? h.note.slice(0, 4000) : null,
        via_message_id: null,
      })) : []
      db.prepare(`INSERT INTO xats_tasks (task_id, team, title, body, owner_agent_id, assignee_agent_id, state, links, fields, created_at, updated_at, version, origin_device, copy_history)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(task_id) DO UPDATE SET team=excluded.team, title=excluded.title, body=excluded.body,
          owner_agent_id=excluded.owner_agent_id, assignee_agent_id=excluded.assignee_agent_id, state=excluded.state,
          links=excluded.links, fields=excluded.fields, created_at=excluded.created_at, updated_at=excluded.updated_at,
          version=excluded.version, copy_history=excluded.copy_history`)
        .run(c.task_id, c.team, c.title, typeof c.body === 'string' ? c.body.slice(0, 20000) : null, owner.agent_id, assignee.agent_id,
          c.state, JSON.stringify(links.ok), serializeFields(fields.ok), c.created_at, c.updated_at, version, args.device, JSON.stringify(history))
      out.push({ task_id: c.task_id, version, outcome: 'applied' })
    }
  })()
  return { copies: out, removed }
}

/**
 * Apply { task_id, task_state } carried by a message between a task's two
 * parties. Returns what changed, or null when the message is not such a report.
 */
export function applyTaskFieldsFromMessage(
  db: Database.Database,
  args: { messageId: string; from: string; to: string; team: string; fields: MessageFields },
): { task_id: string; state: TaskState } | null {
  const { task_id, task_state } = args.fields
  if (!task_id || !task_state) return null
  const row = db.prepare('SELECT * FROM xats_tasks WHERE task_id=? AND origin_device IS NULL').get(task_id) as TaskRow | undefined
  if (!row || row.team !== args.team) return null
  const parties = new Set([row.owner_agent_id, row.assignee_agent_id].filter(Boolean))
  if (args.from === args.to || !parties.has(args.from) || !parties.has(args.to)) return null
  if (row.state === task_state) return null
  const at = new Date().toISOString()
  db.transaction(() => {
    db.prepare('UPDATE xats_tasks SET state=?, updated_at=? WHERE task_id=?').run(task_state, at, task_id)
    appendEvent(db, task_id, args.from, at, { state: { from: row.state, to: task_state } }, null, args.messageId)
  })()
  wake(db)
  return { task_id, state: task_state }
}

export class TaskService {
  constructor(private db: Database.Database, private resolve: Resolve, private notify?: Notify) {}

  private callerTeam(caller: string): string | null {
    const row = this.db.prepare('SELECT team FROM agents WHERE agent_id=?').get(caller) as { team: string } | undefined
    return row?.team ?? null
  }

  private resolveAgent(caller: string, team: string, address: string): { agent_id: string } | { error: string; [k: string]: unknown } {
    const byId = this.db.prepare('SELECT agent_id FROM agents WHERE agent_id=? AND team=?').get(address, team) as { agent_id: string } | undefined
    if (byId) return byId
    const resolved = this.resolve(caller, address)
    if ('error' in resolved) return resolved.error === 'unknown_recipient' ? { ...resolved, error: 'unknown_assignee' } : resolved
    return resolved
  }

  async create(caller: string, input: {
    title: string; body?: string; assignee?: string; state?: TaskState; links?: string[]; fields?: unknown; notify?: boolean
  }): Promise<TaskView | { error: string; [k: string]: unknown }> {
    const team = this.callerTeam(caller)
    if (!team) return { error: 'unknown_agent' }
    const title = input.title.trim()
    if (!title || title.length > 300) return { error: 'invalid_title' }
    const links = validLinks(input.links)
    if ('error' in links) return links
    const fields = taskFields(input.fields)
    if ('error' in fields) return fields
    let assignee: string | null = null
    if (input.assignee) {
      const resolved = this.resolveAgent(caller, team, input.assignee)
      if ('error' in resolved) return resolved
      assignee = resolved.agent_id
    }
    const state: TaskState = input.state ?? 'open'
    const at = new Date().toISOString()
    const taskId = newTaskId()
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO xats_tasks (task_id, team, title, body, owner_agent_id, assignee_agent_id, state, links, fields, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(taskId, team, title, input.body ?? null, caller, assignee, state,
        JSON.stringify(links.ok), serializeFields(fields.ok), at, at)
      appendEvent(this.db, taskId, caller, at, { created: { state, assignee } }, null)
    })()
    wake(this.db)
    const task = this.get(caller, taskId) as TaskView
    if (assignee && assignee !== caller && input.notify !== false) await this.tell(caller, assignee, task, 'assigned')
    return task
  }

  async update(caller: string, input: {
    task_id: string; state?: TaskState; assignee?: string | null; note?: string; add_links?: string[]; fields?: unknown; notify?: boolean
  }): Promise<TaskView | { error: string; [k: string]: unknown }> {
    const row = this.db.prepare('SELECT * FROM xats_tasks WHERE task_id=?').get(input.task_id) as TaskRow | undefined
    const team = this.callerTeam(caller)
    if (!row || row.team !== team) {
      return { error: 'unknown_task', hint: 'A task lives on its owner\'s daemon. If you are the assignee on another device, send its owner a message with fields { task_id, task_state }.' }
    }
    if (caller !== row.owner_agent_id && caller !== row.assignee_agent_id) return { error: 'not_task_party' }
    if (row.origin_device) {
      const owner = brief(this.db, row.owner_agent_id)
      return {
        error: 'task_is_a_copy',
        owned_on: row.origin_device,
        hint: `This is a read-only copy; the task is owned on ${row.origin_device}. Report progress by sending its owner (${addressOf(owner) ?? row.owner_agent_id}) a message with fields { task_id: "${row.task_id}", task_state }.`,
      }
    }
    const change: Record<string, unknown> = {}
    const sets: string[] = []
    const params: unknown[] = []
    if (input.state !== undefined && input.state !== row.state) {
      if (!TASK_STATES.includes(input.state)) return { error: 'invalid_state' }
      change.state = { from: row.state, to: input.state }
      sets.push('state=?'); params.push(input.state)
    }
    let newAssignee: string | null | undefined
    if (input.assignee !== undefined) {
      if (caller !== row.owner_agent_id) return { error: 'only_owner_reassigns' }
      if (input.assignee === null || input.assignee === '') newAssignee = null
      else {
        const resolved = this.resolveAgent(caller, row.team, input.assignee)
        if ('error' in resolved) return resolved
        newAssignee = resolved.agent_id
      }
      if (newAssignee !== row.assignee_agent_id) {
        change.assignee = { from: row.assignee_agent_id, to: newAssignee }
        sets.push('assignee_agent_id=?'); params.push(newAssignee)
      }
    }
    if (input.add_links !== undefined) {
      const links = validLinks(input.add_links)
      if ('error' in links) return links
      const merged = [...new Set([...(JSON.parse(row.links) as string[]), ...links.ok])]
      if (merged.length > MAX_LINKS) return { error: 'invalid_links' }
      if (merged.length !== (JSON.parse(row.links) as string[]).length) {
        change.links_added = links.ok
        sets.push('links=?'); params.push(JSON.stringify(merged))
      }
    }
    if (input.fields !== undefined) {
      const fields = taskFields(input.fields)
      if ('error' in fields) return fields
      const merged = { ...(deserializeFields(row.fields) ?? {}), ...(fields.ok ?? {}) }
      change.fields = fields.ok
      sets.push('fields=?'); params.push(serializeFields(merged))
    }
    const note = input.note?.trim() ? input.note.trim().slice(0, 4000) : null
    if (!sets.length && !note) return this.get(caller, row.task_id)
    const at = new Date().toISOString()
    this.db.transaction(() => {
      if (sets.length) this.db.prepare(`UPDATE xats_tasks SET ${sets.join(', ')}, updated_at=? WHERE task_id=?`).run(...params, at, row.task_id)
      else this.db.prepare('UPDATE xats_tasks SET updated_at=? WHERE task_id=?').run(at, row.task_id)
      appendEvent(this.db, row.task_id, caller, at, change, note)
    })()
    wake(this.db)
    const task = this.get(caller, row.task_id) as TaskView
    if (input.notify !== false) {
      if (newAssignee && newAssignee !== caller) await this.tell(caller, newAssignee, task, 'assigned')
      // The other party hears about a state change without having to poll.
      if (change.state) {
        const other = caller === row.owner_agent_id ? task.assignee?.agent_id : row.owner_agent_id
        if (other && other !== caller) await this.tell(caller, other, task, `now ${task.state}`, note)
      }
    }
    return task
  }

  get(caller: string, taskId: string): TaskView | { error: 'unknown_task' } {
    const row = this.db.prepare('SELECT * FROM xats_tasks WHERE task_id=?').get(taskId) as TaskRow | undefined
    if (!row || row.team !== this.callerTeam(caller)) return { error: 'unknown_task' }
    return view(this.db, row, true)
  }

  list(caller: string, input: {
    scope?: 'mine' | 'owned' | 'assigned' | 'team'; state?: TaskState | TaskState[]; assignee?: string; fields?: unknown; include_done?: boolean; limit?: number
  }): { tasks: TaskView[] } | { error: string; [k: string]: unknown } {
    const team = this.callerTeam(caller)
    if (!team) return { error: 'unknown_agent' }
    const where = ['team=?']
    const params: unknown[] = [team]
    const scope = input.scope ?? 'mine'
    if (scope === 'mine') { where.push('(owner_agent_id=? OR assignee_agent_id=?)'); params.push(caller, caller) }
    if (scope === 'owned') { where.push('owner_agent_id=?'); params.push(caller) }
    if (scope === 'assigned') { where.push('assignee_agent_id=?'); params.push(caller) }
    const states = input.state === undefined ? null : Array.isArray(input.state) ? input.state : [input.state]
    if (states) { where.push(`state IN (${states.map(() => '?').join(',')})`); params.push(...states) }
    else if (!input.include_done) where.push(`state <> 'done'`)
    if (input.assignee) {
      const resolved = this.resolveAgent(caller, team, input.assignee)
      if ('error' in resolved) return resolved
      where.push('assignee_agent_id=?'); params.push(resolved.agent_id)
    }
    const parsed = parseFields(input.fields)
    if ('error' in parsed) return parsed
    const match = fieldsWhere('fields', parsed.ok)
    const limit = Math.min(Math.max(input.limit ?? 100, 1), 500)
    const rows = this.db.prepare(`SELECT * FROM xats_tasks WHERE ${where.join(' AND ')}${match.sql} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, ...match.params, limit) as TaskRow[]
    return { tasks: rows.map(r => view(this.db, r)) }
  }

  private async tell(from: string, to: string, task: TaskView, what: string, note?: string | null): Promise<void> {
    if (!this.notify) return
    const owner = addressOf(task.owner)
    const lines = [
      `Task ${task.task_id} (${what}): ${task.title}`,
      `state: ${task.state}; owner: ${owner ?? task.owner.agent_id}; assignee: ${addressOf(task.assignee) ?? 'none'}`,
      ...(task.links.length ? [`links: ${task.links.join(' ')}`] : []),
      ...(note ? [`note: ${note}`] : []),
      ...(task.body ? ['', task.body] : []),
      '',
      `Update it with update_task({ task_id: "${task.task_id}", state }) on the owner's device, or from another device send the owner a message with fields { task_id: "${task.task_id}", task_state }.`,
    ]
    try {
      await this.notify({ from, to, subject: `task ${task.task_id}: ${task.title}`.slice(0, 200), body: lines.join('\n'), fields: { ...(task.fields ?? {}), task_id: task.task_id } })
    } catch { /* the task is the record; a failed notice does not undo it */ }
  }
}
