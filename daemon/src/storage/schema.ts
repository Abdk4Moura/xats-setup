import type Database from 'better-sqlite3'
import { dropUnprovenHostReceipts } from './coordination.js'
import { mergeSplitIdentities } from './merge-split-identities.js'
import { initLocalDeliverySchema } from './local-delivery.js'
import { initCoordinationSchema } from './coordination-schema.js'

const DDL = [
  `CREATE TABLE IF NOT EXISTS events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_team TEXT NOT NULL,
    to_team TEXT NOT NULL,
    event_type TEXT NOT NULL,
    actor_agent_id TEXT,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_events_from_team_eventid ON events(from_team, event_id)`,
  `CREATE INDEX IF NOT EXISTS idx_events_to_team_eventid ON events(to_team, event_id)`,
  `CREATE TABLE IF NOT EXISTS agents (
    agent_id TEXT PRIMARY KEY,
    agent_type TEXT,
    agent_type_name TEXT,
    device TEXT NOT NULL,
    team TEXT NOT NULL,
    role TEXT NOT NULL,
    name TEXT NOT NULL,
    model TEXT,
    registered_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    last_processed_event_id INTEGER NOT NULL DEFAULT 0,
    tmux_pane_id TEXT,
    claude_ui_pid INTEGER,
    runtime_ui_pid INTEGER,
    runtime_tty TEXT,
    runtime_verification_mode TEXT,
    runtime_bound_at TEXT,
    channel_session_id TEXT,
    session_key TEXT,
    offline_since TEXT,
    delivery_kind TEXT NOT NULL DEFAULT 'none',
    delivery_payload TEXT,
    remote_addr TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS agents_identity_idx ON agents(device, team, name)`,
  `CREATE TABLE IF NOT EXISTS claude_bind_capabilities (
    token_hash TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
    session_key TEXT NOT NULL,
    issued_at TEXT NOT NULL,
    revoked_at TEXT,
    code_hash TEXT,
    code_expires_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_claude_bind_capabilities_agent_id ON claude_bind_capabilities(agent_id)`,
  `CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    event_id INTEGER NOT NULL REFERENCES events(event_id),
    from_team TEXT NOT NULL,
    to_team TEXT NOT NULL,
    from_agent_id TEXT NOT NULL,
    to_agent_id TEXT,
    to_role TEXT,
    subject TEXT,
    body TEXT NOT NULL,
    need_reply INTEGER NOT NULL DEFAULT 1,
    sent_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS message_delivery_status (
    message_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    wake_status TEXT NOT NULL CHECK(wake_status IN ('delivered','retrying','skipped','failed')),
    skip_reason TEXT,
    retry_attempts INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    delivered_at TEXT,
    PRIMARY KEY (message_id, agent_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_message_delivery_status_message ON message_delivery_status(message_id)`,
  `CREATE TABLE IF NOT EXISTS codex_pane_pre_registrations (
    pane_id TEXT PRIMARY KEY,
    xats_agent_id TEXT NOT NULL,
    expires_at TEXT NOT NULL
  )`
]

function migrateAgentsDeliveryColumns(db: Database.Database): void {
  const tableExists = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='agents'`)
    .get() as { name: string } | undefined
  if (!tableExists) return
  const cols = db.pragma('table_info(agents)') as Array<{ name: string }>
  const existing = new Set(cols.map(c => c.name))
  // Column-rename migration: legacy schemas have `client`/`client_name`; rename
  // them in place to `agent_type`/`agent_type_name`. Idempotent: skip if the new
  // names already exist.
  const renameClient = existing.has('client') && !existing.has('agent_type')
  const renameClientName = existing.has('client_name') && !existing.has('agent_type_name')
  if (renameClient || renameClientName) {
    const renameTx = db.transaction(() => {
      if (renameClient) {
        db.exec(`ALTER TABLE agents RENAME COLUMN client TO agent_type`)
      }
      if (renameClientName) {
        db.exec(`ALTER TABLE agents RENAME COLUMN client_name TO agent_type_name`)
      }
    })
    renameTx()
    // Refresh column snapshot after the rename so downstream ADD COLUMN checks
    // use the new column names.
    const colsAfter = db.pragma('table_info(agents)') as Array<{ name: string }>
    existing.clear()
    for (const c of colsAfter) existing.add(c.name)
  }
  const needAgentType = !existing.has('agent_type')
  const needAgentTypeName = !existing.has('agent_type_name')
  const needKind = !existing.has('delivery_kind')
  const needPayload = !existing.has('delivery_payload')
  const needSessionKey = !existing.has('session_key')
  const needOfflineSince = !existing.has('offline_since')
  const needRuntimeUiPid = !existing.has('runtime_ui_pid')
  const needRuntimeTty = !existing.has('runtime_tty')
  const needRuntimeVerificationMode = !existing.has('runtime_verification_mode')
  const needRuntimeBoundAt = !existing.has('runtime_bound_at')
  const needClaudeUiPid = !existing.has('claude_ui_pid')
  if (
    !needAgentType &&
    !needAgentTypeName &&
    !needKind &&
    !needPayload &&
    !needSessionKey &&
    !needOfflineSince &&
    !needRuntimeUiPid &&
    !needRuntimeTty &&
    !needRuntimeVerificationMode &&
    !needRuntimeBoundAt &&
    !needClaudeUiPid
  ) return
  const tx = db.transaction(() => {
    if (needAgentType) {
      db.exec(`ALTER TABLE agents ADD COLUMN agent_type TEXT`)
    }
    if (needAgentTypeName) {
      db.exec(`ALTER TABLE agents ADD COLUMN agent_type_name TEXT`)
    }
    if (needKind) {
      db.exec(`ALTER TABLE agents ADD COLUMN delivery_kind TEXT NOT NULL DEFAULT 'none'`)
    }
    if (needPayload) {
      db.exec(`ALTER TABLE agents ADD COLUMN delivery_payload TEXT`)
    }
    if (needSessionKey) {
      db.exec(`ALTER TABLE agents ADD COLUMN session_key TEXT`)
    }
    if (needOfflineSince) {
      db.exec(`ALTER TABLE agents ADD COLUMN offline_since TEXT`)
    }
    if (needRuntimeUiPid) {
      db.exec(`ALTER TABLE agents ADD COLUMN runtime_ui_pid INTEGER`)
    }
    if (needRuntimeTty) {
      db.exec(`ALTER TABLE agents ADD COLUMN runtime_tty TEXT`)
    }
    if (needRuntimeVerificationMode) {
      db.exec(`ALTER TABLE agents ADD COLUMN runtime_verification_mode TEXT`)
    }
    if (needRuntimeBoundAt) {
      db.exec(`ALTER TABLE agents ADD COLUMN runtime_bound_at TEXT`)
    }
    if (needClaudeUiPid) {
      db.exec(`ALTER TABLE agents ADD COLUMN claude_ui_pid INTEGER`)
    }
    if (needKind || needPayload) {
      db.exec(`UPDATE agents
        SET delivery_kind = 'claude-channel',
            delivery_payload = json_object('channel_session_id', channel_session_id)
        WHERE channel_session_id IS NOT NULL AND delivery_kind = 'none'`)
    }
  })
  tx()
}

function hasDeviceIdentityIndex(db: Database.Database): boolean {
  const indexes = db.pragma('index_list(agents)') as Array<{ name: string }>
  const found = indexes.find((index) => index.name === 'agents_identity_idx')
  if (!found) return false
  const info = db.pragma('index_info(agents_identity_idx)') as Array<{ seqno: number; name: string }>
  const ordered = info
    .sort((a, b) => a.seqno - b.seqno)
    .map((row) => row.name)
  return ordered.length === 3
    && ordered[0] === 'device'
    && ordered[1] === 'team'
    && ordered[2] === 'name'
}

function migrateAgentsDeviceColumns(
  db: Database.Database,
  localDevice: string
): void {
  const tableExists = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='agents'`)
    .get() as { name: string } | undefined
  if (!tableExists) return
  const cols = db.pragma('table_info(agents)') as Array<{ name: string }>
  const existing = new Set(cols.map(c => c.name))
  const needDevice = !existing.has('device')
  const needRemoteAddr = !existing.has('remote_addr')
  const needIdentityIndex = !hasDeviceIdentityIndex(db)
  if (!needDevice && !needRemoteAddr && !needIdentityIndex) return

  const tx = db.transaction(() => {
    if (needDevice) {
      const badRow = db.prepare(
        `SELECT team, name
         FROM agents
         WHERE instr(name, ':') > 0
         ORDER BY rowid ASC
         LIMIT 1`
      ).get() as { team: string; name: string } | undefined
      if (badRow) {
        throw new Error(
          `device migration blocked: offending row (${badRow.team}, ${badRow.name}) contains ':'`
        )
      }
      db.exec(`ALTER TABLE agents ADD COLUMN device TEXT`)
    }
    if (needRemoteAddr) {
      db.exec(`ALTER TABLE agents ADD COLUMN remote_addr TEXT`)
    }
    if (needDevice) {
      db.prepare(`UPDATE agents SET device = ? WHERE device IS NULL`).run(localDevice)
    }
    if (needIdentityIndex) {
      db.exec(`DROP INDEX IF EXISTS agents_identity_idx`)
      db.exec(`CREATE UNIQUE INDEX agents_identity_idx ON agents(device, team, name)`)
    }
  })
  tx()
}

function migrateMessagesNeedReplyColumn(db: Database.Database): void {
  const tableExists = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='messages'`)
    .get() as { name: string } | undefined
  if (!tableExists) return
  const cols = db.pragma('table_info(messages)') as Array<{ name: string }>
  const existing = new Set(cols.map(c => c.name))
  if (existing.has('need_reply')) return
  db.exec(`ALTER TABLE messages ADD COLUMN need_reply INTEGER NOT NULL DEFAULT 1`)
}

// MCP session bindings live in memory and die with the daemon. This flag marks
// an identity whose binding was lost, so a reconnecting session can reclaim its
// own row by name instead of being suffixed into a second identity.
function migrateAgentsBindingLostColumn(db: Database.Database): void {
  const cols = new Set(
    (db.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((c) => c.name),
  )
  if (!cols.has('binding_lost')) {
    db.exec('ALTER TABLE agents ADD COLUMN binding_lost INTEGER NOT NULL DEFAULT 0')
  }
}

// W2: a free-text purpose label per identity ("lifecycle lane"), shown in
// list_agents and carried to peer shadows. Additive; NULL means unset.
function migrateAgentsPurposeColumn(db: Database.Database): void {
  const cols = new Set(
    (db.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((c) => c.name),
  )
  if (!cols.has('purpose')) db.exec('ALTER TABLE agents ADD COLUMN purpose TEXT')
}

function dropLegacyTaskContractTables(db: Database.Database): void {
  db.exec(`DROP TABLE IF EXISTS tasks`)
  db.exec(`DROP TABLE IF EXISTS contracts`)
  db.exec(`DROP TABLE IF EXISTS contract_subscriptions`)
}

export function applySchema(
  db: Database.Database,
  opts: { localDevice?: string; unrecordedPriorDevice?: string } = {}
): void {
  for (const sql of DDL) db.exec(sql)
  dropLegacyTaskContractTables(db)
  migrateAgentsDeliveryColumns(db)
  migrateAgentsDeviceColumns(db, opts.localDevice ?? 'local')
  migrateMessagesNeedReplyColumn(db)
  // Zero is a valid unread cursor, not an uninitialized migration sentinel.
  // Schema initialization must never consume mail; actual inbox reads do that.
  migrateClaudeBindCodeColumns(db)
  migrateAgentsBindingLostColumn(db)
  migrateAgentsPurposeColumn(db)
  initLocalDeliverySchema(db)
  initCoordinationSchema(db)
  dropUnprovenHostReceipts(db)
  if (opts.localDevice !== undefined) relabelLocalDevice(db, opts.localDevice, opts.unrecordedPriorDevice)
  mergeSplitIdentities(db)
  migrateOwnerChannel(db)
}

/**
 * Keep every local identity when this daemon's device label changes.
 *
 * Identity is the session key and agent_id, not the label: the label is how
 * other machines address this bus. Rows are keyed by (device, team, name), so a
 * new label would otherwise strand every local mailbox under the old one (no
 * session could reclaim its row, no capability could bind). The daemon records
 * the label it last ran under and moves exactly those rows to the new label.
 * A row that would collide with one already under the new label is a real
 * conflict and stops startup rather than merging two mailboxes.
 */
export function relabelLocalDevice(
  db: Database.Database,
  localDevice: string,
  unrecordedPriorDevice?: string,
): { from: string; moved: number } | null {
  db.exec(`CREATE TABLE IF NOT EXISTS daemon_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
  // A database from before the label was recorded was written under the label
  // that daemon derived itself (unless it ran with --device, which cannot be
  // recovered and leaves those rows where they are).
  const recorded = db.prepare(`SELECT value FROM daemon_meta WHERE key='local_device'`).get() as { value: string } | undefined
  const prior = recorded ?? (unrecordedPriorDevice !== undefined &&
    db.prepare(`SELECT 1 FROM agents WHERE device = ? LIMIT 1`).get(unrecordedPriorDevice)
    ? { value: unrecordedPriorDevice } : undefined)
  const record = db.prepare(
    `INSERT INTO daemon_meta(key, value) VALUES ('local_device', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`
  )
  if (!prior) {
    record.run(localDevice)
    return null
  }
  if (prior.value === localDevice) {
    if (!recorded) record.run(localDevice)
    return null
  }
  let moved = 0
  db.transaction(() => {
    const conflict = db.prepare(
      `SELECT old.team AS team, old.name AS name FROM agents old
       JOIN agents cur ON cur.device = ? AND cur.team = old.team AND cur.name = old.name
       WHERE old.device = ? LIMIT 1`
    ).get(localDevice, prior.value) as { team: string; name: string } | undefined
    if (conflict) {
      throw new Error(
        `device relabel blocked: (${conflict.team}, ${conflict.name}) exists under both ${prior.value} and ${localDevice}`
      )
    }
    moved = db.prepare(`UPDATE agents SET device = ? WHERE device = ?`).run(localDevice, prior.value).changes
    record.run(localDevice)
  })()
  console.log(`device label changed ${prior.value} -> ${localDevice}: kept ${moved} local identities`)
  return { from: prior.value, moved }
}

// The bind code lets the MODEL claim a session (a tool call it authored, which
// auto mode can review) instead of a hook rewriting tool input, which auto mode
// refuses. Older databases predate the two columns.
function migrateClaudeBindCodeColumns(db: Database.Database): void {
  const cols = new Set(
    (db.prepare('PRAGMA table_info(claude_bind_capabilities)').all() as { name: string }[]).map((c) => c.name),
  )
  if (!cols.has('code_hash')) db.exec('ALTER TABLE claude_bind_capabilities ADD COLUMN code_hash TEXT')
  if (!cols.has('code_expires_at')) db.exec('ALTER TABLE claude_bind_capabilities ADD COLUMN code_expires_at TEXT')
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_claude_bind_code_hash ON claude_bind_capabilities(code_hash) WHERE code_hash IS NOT NULL')
}

// The owner channel (W3): a human reachable through a relaying session, owner
// signatures checked per receiver, and adopted names kept alive by the session
// that adopted them. Every addition is idempotent.
function migrateOwnerChannel(db: Database.Database): void {
  const columns = (table: string) => new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name),
  )
  const msg = columns('messages')
  // Where answers to this message go, as "name:device" (team is the message's).
  if (!msg.has('reply_to')) db.exec('ALTER TABLE messages ADD COLUMN reply_to TEXT')
  // 'owner' when the sender says it carries the owner's words.
  if (!msg.has('relayed_for')) db.exec('ALTER TABLE messages ADD COLUMN relayed_for TEXT')
  // The signed envelope as received, so a peer forwarder can pass it on and
  // the next receiver verifies it again itself.
  if (!msg.has('owner_envelope')) db.exec('ALTER TABLE messages ADD COLUMN owner_envelope TEXT')
  // This daemon's verdict: 'verified' or 'unverified', with the reason.
  if (!msg.has('owner_status')) db.exec('ALTER TABLE messages ADD COLUMN owner_status TEXT')
  if (!msg.has('owner_reason')) db.exec('ALTER TABLE messages ADD COLUMN owner_reason TEXT')
  // An adopted name is kept alive by the session identity that adopted it.
  if (!columns('agents').has('keeper_agent_id')) db.exec('ALTER TABLE agents ADD COLUMN keeper_agent_id TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS idx_agents_keeper ON agents(keeper_agent_id) WHERE keeper_agent_id IS NOT NULL')
  // Who relays the owner right now. One row: the owner is one person.
  db.exec(`CREATE TABLE IF NOT EXISTS owner_channel (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    team TEXT NOT NULL,
    relay TEXT NOT NULL,
    verified INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`)
  // Owner nonces this daemon accepted, so one signature authorises one message.
  db.exec(`CREATE TABLE IF NOT EXISTS owner_nonces (
    nonce TEXT PRIMARY KEY,
    accepted_at TEXT NOT NULL
  )`)
}
