import type Database from 'better-sqlite3'

/**
 * Coordination state the daemon owns so no agent has to hold it in its own
 * context: tasks and their history, read receipts, and agent activity.
 * Additive only: new tables, and one new nullable column on messages.
 * The task tables carry an xats_ prefix because applySchema drops an upstream
 * table named `tasks` on every start.
 */
const DDL = [
  `CREATE TABLE IF NOT EXISTS xats_tasks (
    task_id TEXT PRIMARY KEY,
    team TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT,
    owner_agent_id TEXT NOT NULL,
    assignee_agent_id TEXT,
    state TEXT NOT NULL CHECK(state IN ('open','working','blocked','done')),
    links TEXT NOT NULL DEFAULT '[]',
    fields TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    -- NULL: this daemon owns the task. Otherwise the device label of the peer
    -- that owns it: the row is a read-only copy kept for the local assignee.
    origin_device TEXT,
    copy_history TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_xats_tasks_team_state ON xats_tasks(team, state)`,
  `CREATE INDEX IF NOT EXISTS idx_xats_tasks_owner ON xats_tasks(owner_agent_id)`,
  `CREATE INDEX IF NOT EXISTS idx_xats_tasks_assignee ON xats_tasks(assignee_agent_id)`,
  `CREATE TABLE IF NOT EXISTS xats_task_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL REFERENCES xats_tasks(task_id) ON DELETE CASCADE,
    actor_agent_id TEXT NOT NULL,
    at TEXT NOT NULL,
    change TEXT NOT NULL,
    note TEXT,
    via_message_id TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_xats_task_events_task ON xats_task_events(task_id, seq)`,
  // One row per (message, reader). The reader is the agent whose inbox read
  // returned the message; for mail to a peer-mirrored agent it is that mirror,
  // set when the peer reports its agent read it.
  `CREATE TABLE IF NOT EXISTS message_reads (
    message_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    read_at TEXT NOT NULL,
    PRIMARY KEY (message_id, agent_id)
  )`,
  `CREATE TABLE IF NOT EXISTS agent_activity (
    agent_id TEXT PRIMARY KEY,
    state TEXT CHECK(state IS NULL OR state IN ('busy','idle')),
    state_at TEXT,
    last_tool TEXT,
    last_tool_at TEXT,
    source TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
]

export function initCoordinationSchema(db: Database.Database): void {
  for (const sql of DDL) db.exec(sql)
  const cols = new Set((db.prepare('PRAGMA table_info(messages)').all() as { name: string }[]).map(c => c.name))
  if (!cols.has('fields')) db.exec('ALTER TABLE messages ADD COLUMN fields TEXT')
  const taskCols = new Set((db.prepare('PRAGMA table_info(xats_tasks)').all() as { name: string }[]).map(c => c.name))
  if (!taskCols.has('version')) db.exec('ALTER TABLE xats_tasks ADD COLUMN version INTEGER NOT NULL DEFAULT 1')
  if (!taskCols.has('origin_device')) db.exec('ALTER TABLE xats_tasks ADD COLUMN origin_device TEXT')
  if (!taskCols.has('copy_history')) db.exec('ALTER TABLE xats_tasks ADD COLUMN copy_history TEXT')
}
