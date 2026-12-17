import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import { AgentsRepo, type RegisterInput as AgentsRegisterInput } from '../storage/agents-repo.js'
import { EventsOutbox } from '../storage/events-outbox.js'
import { SendMessageService, type SendInput } from '../mcp/send-message.js'
import { GetInboxService } from '../mcp/get-inbox.js'
import { createAutoPokeImpl } from '../mcp/tools.js'
import { listAgentsForTeam, listAllAgents } from '../mcp/list-agents.js'
import { validateDeliveryForWrite } from '../lib/delivery-spec.js'
import { validateNameLabel, validateTeamLabel, resolveEffectiveDevice } from '../mcp/register-agent.js'
import { wrapStorage } from './errors.js'
import type { ChannelWakeFanout } from './channel-wake-fanout.js'
import type { SessionOriginInfo } from './network-origin.js'
import type { DaemonContext } from './server.js'
import type { ClaudeBindCapabilities } from '../mcp/claude-bind.js'
import { LocalDeliveryStore } from '../storage/local-delivery.js'
import { localArrivalHub } from './local-arrival.js'
import { mountLocalDeliveryApi } from './local-delivery-api.js'
import { normalizePurpose } from '../lib/purpose.js'
import { readOwnerChannel } from './owner.js'
import { readStatus, recordActivity, recordPeerRead } from '../storage/coordination.js'
import { applyTaskCopies, exportTaskCopies } from '../mcp/tasks.js'

// Loopback-only, sessionless REST lifeboat. It reuses the SAME service layer as
// the MCP tools (SendMessageService / GetInboxService / listAgentsForTeam) and
// resolves identity purely by (team, name) → agents row on the local device.
// It NEVER touches any MCP session, RegisterAgentService.connections, or any
// delivery/fanout/channel-wake binding — there is no code path from here into
// the session/register machinery (the no-session-side-effect invariant).
export interface RestApiDeps {
  channelWakeFanout?: ChannelWakeFanout
  context?: DaemonContext
  claudeBind?: ClaudeBindCapabilities
}

interface RestCtx {
  db: Database.Database
  localDevice: string
  agents: AgentsRepo
  sendSvc: SendMessageService
  inboxSvc: GetInboxService
  claudeBind?: ClaudeBindCapabilities
}

// `device` defaults to this daemon's own label. A peer bridge names the mirrored
// remote agent it speaks for by that agent's real (device, team, name).
const identitySchema = z.object({
  team: z.string().min(1),
  name: z.string().min(1),
  device: z.string().min(1).optional(),
}).strict()

// `to` is EITHER an agent_id OR a (name, optional team) pair. `.strict()` on each
// branch makes a mixed object like `{ agent_id, name }` match neither branch and
// be rejected at the boundary, rather than silently dropping a field. `team` stays
// optional to preserve parity with the send_message tool (`to_team ?? fromTeam`).
const sendBodySchema = z.object({
  from: identitySchema,
  to: z.union([
    z.object({ agent_id: z.string().min(1) }).strict(),
    z.object({ name: z.string().min(1), team: z.string().min(1).optional() }).strict(),
  ]),
  subject: z.string().optional(),
  body: z.string().min(1),
  need_reply: z.boolean().optional(),
  auto_poke: z.boolean().optional(),
  relay_owner: z.boolean().optional(),
  owner_envelope: z.string().min(1).max(4096).optional(),
  // Validated against the typed field set inside SendMessageService.send.
  fields: z.record(z.string(), z.unknown()).optional(),
}).strict()

type SendBody = z.infer<typeof sendBodySchema>

function isErrorResult(value: unknown): value is { error: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'error' in value &&
    typeof (value as { error: unknown }).error === 'string'
  )
}

function sendErrorStatus(error: string): number {
  if (error === 'unknown_recipient' || error === 'owner_unreachable' || error === 'unknown_message') return 404
  if (error === 'owner_signature_refused') return 403
  if (error === 'storage_unavailable') return 503
  return 400
}

function peerOrigin(req: FastifyRequest): SessionOriginInfo['origin'] | undefined {
  return (req as FastifyRequest & { xatsPeer?: SessionOriginInfo }).xatsPeer?.origin
}

// Origin is derived from the socket's peer address (see network-origin), never
// from a spoofable header, so a forged `X-Forwarded-For` cannot reach the API.
async function restLoopbackGate(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!req.url.startsWith('/api/')) return
  if (peerOrigin(req) !== 'local') {
    await reply.code(403).send({ error: 'remote_forbidden' })
  }
}

function recipientFields(to: SendBody['to']): Pick<SendInput, 'to_agent_id' | 'to_agent_name' | 'to_team'> {
  if ('agent_id' in to) return { to_agent_id: to.agent_id }
  return { to_agent_name: to.name, to_team: to.team }
}

async function handleSend(ctx: RestCtx, req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const parsed = sendBodySchema.safeParse(req.body)
  if (!parsed.success) {
    return reply.code(400).send({
      error: 'invalid_request',
      detail: parsed.error.issues.map(i => i.message).join('; '),
    })
  }
  const data = parsed.data
  const fromRow = ctx.agents.findByIdentity({
    device: data.from.device ?? ctx.localDevice,
    team: data.from.team,
    name: data.from.name,
  })
  if (!fromRow) return reply.code(404).send({ error: 'unknown_sender' })

  const input: SendInput = {
    from: fromRow.agent_id,
    subject: data.subject,
    body: data.body,
    need_reply: data.need_reply,
    auto_poke: data.auto_poke,
    relay_owner: data.relay_owner,
    owner_envelope: data.owner_envelope,
    fields: data.fields,
    ...recipientFields(data.to),
  }
  const result = await wrapStorage(() => ctx.sendSvc.send(input))
  if (isErrorResult(result)) {
    // Address ambiguity must be actionable: callers need the exact candidates
    // (each with its stable ref) rather than a bare failure.
    const { candidates, reason, detail } = result as { candidates?: unknown; reason?: string; detail?: string }
    return reply.code(sendErrorStatus(result.error)).send({
      error: result.error,
      ...(candidates === undefined ? {} : { candidates }),
      ...(reason === undefined ? {} : { reason }),
      ...(detail === undefined ? {} : { detail }),
    })
  }
  return reply.send(result)
}

async function handleInbox(ctx: RestCtx, req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const query = req.query as Record<string, unknown>
  const team = typeof query.team === 'string' ? query.team : undefined
  const name = typeof query.name === 'string' ? query.name : undefined
  const device = typeof query.device === 'string' && query.device.length > 0 ? query.device : ctx.localDevice
  if (!team || !name) {
    return reply.code(400).send({ error: 'invalid_request', detail: 'team and name are required' })
  }
  let since_event_id: number | undefined
  if (query.since_event_id !== undefined) {
    const n = Number(query.since_event_id)
    if (!Number.isInteger(n)) {
      return reply.code(400).send({ error: 'invalid_request', detail: 'since_event_id must be an integer' })
    }
    since_event_id = n
  }
  const owner = ctx.agents.findByIdentity({ device, team, name })
  if (!owner) return reply.code(404).send({ error: 'unknown_owner' })

  const unread_only = query.unread === '1' || query.unread === 'true'
  const result = await wrapStorage(() => ctx.inboxSvc.get({ caller: owner.agent_id, since_event_id, unread_only }))
  if (isErrorResult(result)) {
    return reply.code(503).send({ error: result.error })
  }
  return reply.send(result)
}

async function handleCursor(ctx: RestCtx, req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const parsed = identityQuerySchema.safeParse(req.query)
  if (!parsed.success) {
    return reply.code(400).send({
      error: 'invalid_request',
      detail: parsed.error.issues.map(i => i.message).join('; '),
    })
  }
  const last_processed_event_id = ctx.agents.getLastProcessedEventId(parsed.data.agent_id)
  if (last_processed_event_id === undefined) return reply.code(404).send({ error: 'unknown_agent' })
  return reply.send({ last_processed_event_id })
}

async function handleAgents(ctx: RestCtx, req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const query = req.query as Record<string, unknown>
  const team = typeof query.team === 'string' ? query.team : undefined
  if (!team) {
    return reply.code(400).send({ error: 'invalid_request', detail: 'team is required' })
  }
  const result = await wrapStorage(() => listAgentsForTeam(ctx.db, team))
  if (isErrorResult(result)) {
    return reply.code(503).send({ error: result.error })
  }
  return reply.send(result)
}

const registerBodySchema = z.object({
  name: z.string().min(1),
  team: z.string().optional(),
  role: z.string().optional(),
  // What this session is for ("lifecycle lane"). Omitted keeps the stored
  // label; null or "" clears it. Validated by lib/purpose.ts.
  purpose: z.string().nullish(),
  device: z.string().nullish(),
  agent_type: z.string().optional(),
  agent_type_name: z.string().optional(),
  model: z.string().optional(),
  name_mode: z.enum(['prefer', 'exact']).optional(),
  session_key: z.string().min(1).optional(),
  // The Claude UI process pid. Stored as runtime_ui_pid so a later MCP
  // reconnect can prove it is the same session instead of minting a duplicate.
  ui_pid: z.number().int().positive().optional(),
  bind_mcp: z.boolean().optional(),
  local_delivery: z.boolean().optional(),
  delivery: z.unknown().optional(),
}).strict()

const deregisterBodySchema = z.object({
  agent_id: z.string().min(1),
  session_key: z.string().min(1).optional(),
  retain_mailbox: z.boolean().optional(),
}).strict()

const arrivalsWaitSchema = z.object({
  after: z.coerce.number().int().min(0).optional(),
  timeout_ms: z.coerce.number().int().min(0).max(20000).optional(),
}).strict()

const heartbeatBodySchema = z.object({
  agent_id: z.string().min(1),
}).strict()

// Mint a fresh bind code from the session's bind token. Whoever can read the
// 0600 token file already holds the binding itself; the code is only a short,
// model-typable form of it, so this widens nothing.
const bindCodeBodySchema = z.object({
  agent_id: z.string().min(1),
  bind_token: z.string().regex(/^[0-9a-f]{64}$/),
}).strict()

// What a runtime hook (the Claude mod, the agy hook, the opencode plugin) or the
// peer bridge reports about an agent. A tool name without a state records a
// tool call and leaves busy/idle as last reported.
const activityBodySchema = z.object({
  agent_id: z.string().min(1),
  state: z.enum(['busy', 'idle']).optional(),
  tool: z.string().min(1).max(128).optional(),
  source: z.string().min(1).max(32),
  // A peer bridge relays the times the agent's own daemon recorded.
  state_at: z.string().datetime().optional(),
  tool_at: z.string().datetime().optional(),
}).strict()

const readStatusBodySchema = z.object({
  message_ids: z.array(z.string().min(1)).max(500),
}).strict()

const peerReadBodySchema = z.object({
  message_id: z.string().min(1),
  read_at: z.string().min(1),
  reader_ids: z.array(z.string().min(1)).max(4000),
}).strict()

const deviceLabel = z.string().regex(/^[a-z0-9_-]{1,64}$/)

const taskExportBodySchema = z.object({ device: deviceLabel }).strict()

const taskCopiesBodySchema = z.object({
  device: deviceLabel,
  copies: z.array(z.unknown()).max(500).optional(),
  removals: z.array(z.string()).max(500).optional(),
  drop_all: z.boolean().optional(),
}).strict()

const identityQuerySchema = z.object({
  agent_id: z.string().min(1),
}).strict()

type RegisterBody = z.infer<typeof registerBodySchema>

function agentTypeFromString(s: string | undefined): import('../lib/agent-type.js').AgentType | undefined {
  const known = ['opencode', 'claude-code', 'codex', 'custom'] as const
  if (s && (known as readonly string[]).includes(s)) return s as import('../lib/agent-type.js').AgentType
  return undefined
}

export const PEER_SHADOW_ROLE = '__peer_shadow__'

function validatePeerDeviceLabel(raw: string): { ok: string } | { error: 'invalid_device_label' } {
  const device = raw.trim()
  if (device.length === 0 || device.length > 64 || !/^[a-z0-9_-]+$/.test(device)) return { error: 'invalid_device_label' }
  return { ok: device }
}

async function handleRegister(ctx: RestCtx, req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const parsed = registerBodySchema.safeParse(req.body)
  if (!parsed.success) {
    return reply.code(400).send({
      error: 'invalid_request',
      detail: parsed.error.issues.map(i => i.message).join('; '),
    })
  }
  const data = parsed.data
  // Local delivery is a lease over one mailbox, not a Claude feature: any
  // harness with a session key may own it and block on /wait instead of
  // polling. The MCP bind token stays Claude-only.
  const piLease = Boolean(data.local_delivery) && !data.bind_mcp
  if (data.local_delivery && data.delivery !== undefined) {
    return reply.code(400).send({ error: 'local_delivery_requires_claude_hook' })
  }
  if (data.local_delivery && !data.bind_mcp && !data.session_key) {
    return reply.code(400).send({ error: 'local_delivery_requires_session_key' })
  }
  if (data.bind_mcp && (data.agent_type !== 'claude-code' || !data.session_key || !ctx.claudeBind)) {
    return reply.code(400).send({ error: 'claude_bind_requires_session_key' })
  }

  const validName = validateNameLabel(data.name)
  if ('error' in validName) return reply.code(400).send({ error: validName.error })

  if (data.team !== undefined) {
    const validTeam = validateTeamLabel(data.team)
    if ('error' in validTeam) return reply.code(400).send({ error: validTeam.error })
  }

  // A peer shadow mirrors an agent that lives on another machine, so its row
  // carries that machine's device label: an address is (name, device) on every
  // bus. Every other loopback registration is this device and nothing else.
  const deviceResult = data.role === PEER_SHADOW_ROLE && data.device != null
    ? validatePeerDeviceLabel(data.device)
    : resolveEffectiveDevice({
      requestedDevice: data.device ?? undefined,
      localDevice: ctx.localDevice,
    })
  if ('error' in deviceResult) return reply.code(400).send({ error: deviceResult.error })

  const purpose = normalizePurpose(data.purpose)
  if ('error' in purpose) return reply.code(400).send({ error: purpose.error })

  let delivery: import('../lib/delivery-spec.js').DeliverySpec | undefined
  if (data.delivery !== undefined) {
    const validated = validateDeliveryForWrite(data.delivery)
    if ('error' in validated) return reply.code(400).send({ error: validated.error, reason: validated.reason })
    delivery = validated.ok
  }

  const input: AgentsRegisterInput = {
    name: data.name,
    team: data.team,
    role: data.role,
    purpose: purpose.ok,
    device: deviceResult.ok,
    agent_type: agentTypeFromString(data.agent_type),
    agent_type_name: data.agent_type_name,
    model: data.model,
    name_mode: data.name_mode,
    session_key: data.session_key,
    runtime_ui_pid: data.agent_type === 'claude-code' ? data.ui_pid : undefined,
    delivery,
  }
  let result: ReturnType<typeof ctx.agents.register>
  try {
    result = ctx.agents.register(input)
  } catch (error) {
    const code = (error as { code?: string })?.code
    if (code === 'name_taken') {
      return reply.code(409).send({
        error: 'name_taken',
        name: data.name,
        detail: 'a live agent on this team already holds that name',
      })
    }
    if (code === 'identity_in_use') {
      return reply.code(409).send({
        error: 'identity_in_use',
        name: data.name,
        detail: 'a different live Claude session holds that name. Keep using that session or resume it; a second identity would split the mailbox.',
      })
    }
    throw error
  }
  if (piLease) {
    const lease = new LocalDeliveryStore(ctx.db).issueLease({ agentId: result.agent_id, sessionKey: data.session_key! })
    localArrivalHub(ctx.db).publish()
    return reply.send({ ...result, local_delivery: lease })
  }
  if (data.bind_mcp) {
    const { token: bind_token, code: bind_code } = ctx.claudeBind!.issue(result.agent_id, data.session_key!)
    const store = new LocalDeliveryStore(ctx.db)
    if (!data.local_delivery) store.revokeAgent(result.agent_id)
    const local_delivery = data.local_delivery
      ? store.issueLease({ agentId: result.agent_id, sessionKey: data.session_key! }) : undefined
    localArrivalHub(ctx.db).publish()
    return reply.send({ ...result, bind_token, bind_code, ...(local_delivery ? { local_delivery } : {}) })
  }
  return reply.send(result)
}

async function handleDeregister(ctx: RestCtx, req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const parsed = deregisterBodySchema.safeParse(req.body)
  if (!parsed.success) {
    return reply.code(400).send({
      error: 'invalid_request',
      detail: parsed.error.issues.map(i => i.message).join('; '),
    })
  }
  const data = parsed.data
  if (data.retain_mailbox) {
    if (!data.session_key) return reply.code(400).send({ error: 'session_key_required' })
    const marked = ctx.agents.markSessionOffline(data.agent_id, data.session_key)
    if (!marked) return reply.code(404).send({ error: 'unknown_agent' })
    ctx.claudeBind?.revoke(data.agent_id)
    new LocalDeliveryStore(ctx.db).revokeAgent(data.agent_id)
    localArrivalHub(ctx.db).publish()
    return reply.send({ ok: true })
  }
  const deleted = ctx.agents.deleteById(data.agent_id)
  if (!deleted) return reply.code(404).send({ error: 'unknown_agent' })
  ctx.claudeBind?.revoke(data.agent_id)
  new LocalDeliveryStore(ctx.db).revokeAgent(data.agent_id)
  localArrivalHub(ctx.db).publish()
  return reply.send({ ok: true })
}

async function handleHeartbeat(ctx: RestCtx, req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const parsed = heartbeatBodySchema.safeParse(req.body)
  if (!parsed.success) {
    return reply.code(400).send({
      error: 'invalid_request',
      detail: parsed.error.issues.map(i => i.message).join('; '),
    })
  }
  const { agent_id } = parsed.data
  const row = ctx.agents.getById(agent_id)
  if (!row) return reply.code(404).send({ error: 'unknown_agent' })
  ctx.agents.touch(agent_id)
  return reply.send({ ok: true })
}

async function handleBindCode(ctx: RestCtx, req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const parsed = bindCodeBodySchema.safeParse(req.body)
  if (!parsed.success || !ctx.claudeBind) return reply.code(400).send({ error: 'invalid_request' })
  const code = ctx.claudeBind.reissueCode(parsed.data.agent_id, parsed.data.bind_token)
  if (!code) return reply.code(403).send({ error: 'bind_token_not_valid' })
  return reply.send({ bind_code: code.code, expires_at: code.expiresAt })
}

async function handleWhoami(ctx: RestCtx, req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const parsed = identityQuerySchema.safeParse(req.body)
  if (!parsed.success) {
    return reply.code(400).send({
      error: 'invalid_request',
      detail: parsed.error.issues.map(i => i.message).join('; '),
    })
  }
  const { agent_id } = parsed.data
  const row = ctx.agents.getById(agent_id)
  if (!row) return reply.code(404).send({ error: 'unknown_agent' })
  return reply.send({
    agent_id: row.agent_id,
    name: row.name,
    team: row.team,
    role: row.role,
    purpose: row.purpose,
    device: row.device,
    agent_type: row.agent_type,
    agent_type_name: row.agent_type_name,
    model: row.model,
    delivery_kind: row.delivery_kind,
    registered_at: row.registered_at,
    last_seen_at: row.last_seen_at,
  })
}

export function mountRestApi(
  app: FastifyInstance,
  db: Database.Database,
  deps: RestApiDeps = {}
): void {
  const agents = new AgentsRepo(db)
  const events = new EventsOutbox(db)
  const localDevice = deps.context?.localDevice ?? 'local'
  // Constructed exactly like the send_message tool in src/mcp/tools.ts so a REST
  // send pokes recipients identically (channel-wake / tmux / codex-appserver /
  // opencode-server are all resolved inside poke() from the target's delivery row).
  const autoPokeImpl = createAutoPokeImpl(db, agents, deps.channelWakeFanout)
  const sendSvc = new SendMessageService(db, agents, events, { poke: autoPokeImpl })
  const inboxSvc = new GetInboxService(db, agents)
  const ctx: RestCtx = { db, localDevice, agents, sendSvc, inboxSvc, claudeBind: deps.claudeBind }

  // Loopback gate for every /api/* route. Runs after the global token-auth and
  // origin-classification onRequest hooks registered in buildServer, so the order
  // is token (401) then loopback (403); a remote caller with a correct token still
  // gets 403 and no data-layer action runs (short-circuit in the gate).
  app.addHook('onRequest', restLoopbackGate)
  mountLocalDeliveryApi(app, db)
  app.post('/api/send', (req, reply) => handleSend(ctx, req, reply))
  app.get('/api/inbox', (req, reply) => handleInbox(ctx, req, reply))
  app.get('/api/cursor', (req, reply) => handleCursor(ctx, req, reply))
  app.get('/api/agents', (req, reply) => handleAgents(ctx, req, reply))
  // Cross-team roster: used by peer federation to advertise what this bus has.
  app.get('/api/agents/all', (_req, reply) => {
    try {
      return reply.send(listAllAgents(ctx.db))
    } catch (error) {
      return reply.code(503).send({ error: 'storage_unavailable', detail: String((error as Error)?.message ?? error) })
    }
  })
  // A commit hint for a process that relays mail it does not own a lease for
  // (the peer bridge forwarding what local agents sent to mirrored remote
  // agents). It carries no mail: the caller still reads /api/inbox, which stays
  // the only authority. It returns as soon as any message commits after
  // `after`, or at the timeout, so relaying costs one wait instead of a timer.
  app.get('/api/arrivals/wait', async (req, reply) => {
    const parsed = arrivalsWaitSchema.safeParse(req.query)
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' })
    const hub = localArrivalHub(ctx.db)
    const abort = new AbortController()
    const onClose = () => { if (!reply.raw.writableEnded) abort.abort() }
    reply.raw.once('close', onClose)
    try {
      const after = parsed.data.after
      if (after === undefined || hub.version() !== after) return reply.send({ version: hub.version() })
      await hub.wait(after, parsed.data.timeout_ms ?? 20000, abort.signal)
      return reply.send({ version: hub.version() })
    } finally {
      reply.raw.removeListener('close', onClose)
    }
  })
  app.post('/api/register', (req, reply) => handleRegister(ctx, req, reply))
  app.post('/api/deregister', (req, reply) => handleDeregister(ctx, req, reply))
  app.post('/api/heartbeat', (req, reply) => handleHeartbeat(ctx, req, reply))
  app.post('/api/whoami', (req, reply) => handleWhoami(ctx, req, reply))
  app.post('/api/bind-code', (req, reply) => handleBindCode(ctx, req, reply))
  app.get('/api/owner-channel', (_req, reply) => reply.send({ owner_channel: readOwnerChannel(ctx.db) }))
  app.post('/api/activity', async (req, reply) => {
    const parsed = activityBodySchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', detail: parsed.error.issues.map(i => i.message).join('; ') })
    const { agent_id, state, tool, source, state_at, tool_at } = parsed.data
    if (!ctx.agents.getById(agent_id)) return reply.code(404).send({ error: 'unknown_agent' })
    if (!state && !tool) return reply.code(400).send({ error: 'invalid_request', detail: 'state or tool is required' })
    recordActivity(ctx.db, agent_id, { state, tool, source, state_at, tool_at })
    return reply.send({ ok: true })
  })
  // For the peer bridge: which of the messages it delivered here have been read
  // by their recipient, so it can tell the sending peer.
  app.post('/api/messages/read-status', async (req, reply) => {
    const parsed = readStatusBodySchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' })
    return reply.send({ reads: readStatus(ctx.db, parsed.data.message_ids) })
  })
  // For the peer bridge: the tasks this daemon owns that are assigned to the
  // agents of one peer device, so the bridge can keep their copies there.
  app.post('/api/tasks/export', async (req, reply) => {
    const parsed = taskExportBodySchema.safeParse(req.body)
    if (!parsed.success || parsed.data.device === ctx.localDevice) return reply.code(400).send({ error: 'invalid_request' })
    return reply.send({ copies: exportTaskCopies(ctx.db, parsed.data.device) })
  })
  // For the peer bridge: the read-only copies a peer owns, for this side's
  // assignees. `device` is the label the bridge gave the authenticated peer.
  app.post('/api/tasks/copies', async (req, reply) => {
    const parsed = taskCopiesBodySchema.safeParse(req.body)
    if (!parsed.success || parsed.data.device === ctx.localDevice) return reply.code(400).send({ error: 'invalid_request' })
    return reply.send(applyTaskCopies(ctx.db, { ...parsed.data, localDevice: ctx.localDevice }))
  })
  // For the peer bridge: a peer reports its agent read a message sent here to
  // that agent's mirror. reader_ids are the mirrors of that peer's agents.
  app.post('/api/messages/peer-read', async (req, reply) => {
    const parsed = peerReadBodySchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' })
    const result = recordPeerRead(ctx.db, parsed.data)
    if ('error' in result) return reply.code(result.error === 'unknown_message' ? 404 : 400).send(result)
    return reply.send(result)
  })
}
