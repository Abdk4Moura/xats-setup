/**
 * Typed structured fields carried by a message or a task.
 *
 * The keys are a closed set so a query names a real column of meaning, not a
 * spelling someone guessed: `commit` is always a hex object id, `pr` always a
 * number. A field the set does not know is refused at the boundary, not stored
 * as free text a later query would miss.
 *
 * No dependencies on purpose: the storage layer (inbox, schema) imports this.
 */
export const TASK_STATES = ['open', 'working', 'blocked', 'done'] as const
export type TaskState = typeof TASK_STATES[number]

export interface MessageFields {
  run_id?: string
  branch?: string
  commit?: string
  pr?: number
  issue?: number
  repo?: string
  task_id?: string
  /** A state an assignee reports for `task_id` by message (the path a remote assignee has). */
  task_state?: TaskState
  url?: string
}

type Check = (value: unknown) => string | null

const pattern = (re: RegExp, max: number, what: string): Check => (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= max && re.test(value) ? null : what

const positiveInt: Check = (value) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? null : 'a positive integer'

const httpUrl: Check = (value) => {
  if (typeof value !== 'string' || value.length > 2048) return 'a URL'
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? null : 'an http(s) URL'
  } catch { return 'a URL' }
}

const FIELD_CHECKS: Record<keyof MessageFields, Check> = {
  run_id: pattern(/^[A-Za-z0-9._:/@#+-]+$/, 128, 'letters, digits and ._:/@#+- only'),
  branch: pattern(/^[A-Za-z0-9._/+-]+$/, 255, 'a branch name'),
  commit: pattern(/^[0-9a-f]{7,64}$/, 64, 'a 7 to 64 digit lowercase hex object id'),
  pr: positiveInt,
  issue: positiveInt,
  repo: pattern(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/, 200, 'owner/name'),
  task_id: pattern(/^t_[0-9a-f]{12}$/, 14, 't_ and 12 hex digits'),
  task_state: (value) => (TASK_STATES as readonly unknown[]).includes(value) ? null : TASK_STATES.join(' | '),
  url: httpUrl,
}

export const FIELD_KEYS = Object.keys(FIELD_CHECKS) as Array<keyof MessageFields>

export function parseFields(raw: unknown): { ok: MessageFields | null } | { error: 'invalid_fields'; detail: string } {
  if (raw === undefined || raw === null) return { ok: null }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'invalid_fields', detail: 'fields: an object' }
  const problems: string[] = []
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === undefined) continue
    const check = FIELD_CHECKS[key as keyof MessageFields]
    if (!check) { problems.push(`${key}: not a known field (${FIELD_KEYS.join(', ')})`); continue }
    const problem = check(value)
    if (problem) problems.push(`${key}: ${problem}`)
    else out[key] = value
  }
  if (problems.length) return { error: 'invalid_fields', detail: problems.join('; ') }
  return { ok: Object.keys(out).length ? out as MessageFields : null }
}

export function serializeFields(fields: MessageFields | null | undefined): string | null {
  return fields && Object.keys(fields).length ? JSON.stringify(fields) : null
}

export function deserializeFields(text: string | null | undefined): MessageFields | null {
  if (!text) return null
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? value as MessageFields : null
  } catch { return null }
}

/**
 * SQL that matches every given field exactly against a JSON column. Keys come
 * from the closed set only, so the path is never caller text.
 */
export function fieldsWhere(column: string, fields: MessageFields | null): { sql: string; params: unknown[] } {
  if (!fields) return { sql: '', params: [] }
  const parts: string[] = []
  const params: unknown[] = []
  for (const key of FIELD_KEYS) {
    const value = fields[key]
    if (value === undefined) continue
    parts.push(`json_extract(${column}, '$.${key}') = ?`)
    params.push(value)
  }
  return { sql: parts.length ? ` AND ${parts.join(' AND ')}` : '', params }
}
