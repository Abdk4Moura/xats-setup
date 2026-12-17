import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import type Database from 'better-sqlite3'
import { selectRebindCandidate, type LostBinding } from '../daemon/binding-recovery.js'
import { loopbackClientPid, processAncestry } from '../daemon/peer-process.js'

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { randomUUID, createHash } from 'node:crypto'
import { echoSchema, echoHandler } from './echo.js'
import { sendControlPlaneReject } from './control-plane-reject.js'
import { registerBusinessTools, type AgentIdHolder } from './tools.js'
import { RegisterAgentService } from './register-agent.js'
import type { SseFanout, SseSink } from '../daemon/sse-fanout.js'
import type { ChannelWakeFanout } from '../daemon/channel-wake-fanout.js'
import type { DaemonContext } from '../daemon/server.js'
import type { SessionOriginInfo } from '../daemon/network-origin.js'
import type { ClaudeBindCapabilities } from './claude-bind.js'

interface Session {
  transport: StreamableHTTPServerTransport
  server: McpServer
  sessionId: string
  agentIdHolder: AgentIdHolder
  createdAt: number
  lastActivityAt: number
  clientInfo?: {
    name?: string
    version?: string
  }
  originInfo: SessionOriginInfo
  capabilityBoundAgentId?: string
  bindAgent: (agentId: string, team: string) => void
  /** The calling process and its ancestors, read once from the socket (rebind). */
  callerPids?: number[]
}

export interface OrphanSessionGcOptions {
  idleMs?: number
  maxAgeMs?: number
  maxSessions?: number
}

export interface McpSessionMetrics {
  total: number
  registered: number
  orphan: number
  fanout: number
}

export interface MountMcpResult {
  /**
   * Force-close unregistered sessions that cross the configured idle window,
   * max-age window, or orphan-session count limit. Registered sessions are
   * intentionally exempt so long-idle user-facing clients remain attached.
   */
  reapOrphanSessions: (now: number, opts?: number | OrphanSessionGcOptions) => void
  sessionMetrics: () => McpSessionMetrics
}

export function mountMcp(
  app: FastifyInstance,
  db: Database.Database,
  fanout: SseFanout,
  channelWakeFanout?: ChannelWakeFanout,
  opts: {
    log?: (line: string) => void
    context?: DaemonContext
    orphanSessionLimit?: number
    claudeBind?: ClaudeBindCapabilities
  } = {}
): MountMcpResult {
  const sessions = new Map<string, Session>()
  const log = opts.log ?? (() => {})
  const context = opts.context ?? { localDevice: 'local' }

  function closeSessionByConnectionId(connectionId: string): boolean {
    const s = sessions.get(connectionId)
    if (!s) return false
    try { void s.transport.close() } catch { /* best-effort */ }
    return true
  }

  // Single RegisterAgentService for the whole daemon: its `connections` Map is
  // the cross-session (device, team, name) → connection_id ledger. Per-session
  // instantiation would defeat takeover detection.
  const registerSvc = new RegisterAgentService(db, {
    closeSessionByConnectionId,
    log,
    localDevice: context.localDevice,
    getSessionOrigin: (connectionId) => sessions.get(connectionId)?.originInfo,
  })

  // Once register_agent succeeds for a session id, pin the owning Authorization hash.
  // A later register_agent presenting a different Authorization triggers HTTP 409.
  const sessionOwners = new Map<string, string>()

  function normalizeGcOptions(opts: number | OrphanSessionGcOptions | undefined): Required<OrphanSessionGcOptions> {
    if (typeof opts === 'number') {
      return { idleMs: opts, maxAgeMs: opts, maxSessions: Number.POSITIVE_INFINITY }
    }
    const idleMs = opts?.idleMs ?? 300_000
    return {
      idleMs,
      // Accepted for backward-compat but inert: reapOrphanSessions no longer
      // reaps by max-age (subsumed by the idle rule once active sessions are
      // exempt). Retained so existing ORPHAN_GC_MAX_AGE_MS / orphanGcMaxAgeMs
      // config does not error.
      maxAgeMs: opts?.maxAgeMs ?? idleMs,
      maxSessions: opts?.maxSessions ?? Number.POSITIVE_INFINITY,
    }
  }

  function closeOrphanSession(session: Session, now: number, reason: string): void {
    const ageS = Math.floor((now - session.createdAt) / 1000)
    const idleS = Math.floor((now - session.lastActivityAt) / 1000)
    try {
      log(`mcp orphan session reap: sid=${session.sessionId} age_s=${ageS} idle_s=${idleS} reason=${reason}`)
    } catch { /* best-effort */ }
    try { void session.transport.close() } catch { /* best-effort */ }
  }

  function enforceOrphanSessionLimit(now: number, maxSessions: number, candidates?: Session[]): void {
    if (!Number.isFinite(maxSessions)) return
    const orphans = (candidates ?? Array.from(sessions.values()))
      .filter(session => session.agentIdHolder.current === undefined)
      .sort((a, b) => a.createdAt - b.createdAt)
    if (orphans.length <= maxSessions) return
    for (const session of orphans.slice(0, orphans.length - maxSessions)) {
      closeOrphanSession(session, now, 'max_sessions')
    }
  }

  function createSession(): Session {
    const server = new McpServer(
      { name: 'cross-agent-teams-mcp', version: '0.1.0' },
      {
        instructions:
          'xats 是 cross-agent-teams 的缩写. 当用户或其他 agent 提到 xats 时, 指的是本 MCP server (cross-agent-teams-mcp) 及其跨 agent 协作工具 (register_agent, send_message, broadcast 等). 用户说"注册到 xats"或"注册到 cross-agent-teams"时, 表示注册到本 MCP 服务, xats 和 cross-agent-teams 不是 team 名, 不要把它们传给 team. 不要把单独的常用词"注册"默认劫持为本工具; 只有当前上下文已经在讨论 cross-agent-teams 注册时才可续接. 注册时 (register_agent) 如果用户未显式指定 team, 默认传 project_dir=当前工作目录 (cwd), daemon 会用它的 basename 作为 team 默认值; 都不传时回落 default.'
          + ' register_agent is the single registration entry point; pass `agent_type` explicitly.'
          + ' For `agent_type="opencode"`: read `$OPENCODE_XATS_BASE_URL` (exported by the `free-xats-opencode` launcher) and pass that value as `base_url`; omit `session_id` (daemon auto-resolves it as the most recently updated session on that base_url).'
          + ' For `agent_type="codex"`: read `$CODEX_THREAD_ID` (codex 0.124.0+ exports it) and pass it as `thread_id` (REQUIRED). Do NOT pass `ui_pid` from codex — the launcher\'s `pre_register_codex_pane` flow handles tmux pane binding automatically; supplying `ui_pid` manually disables that auto-bind path.'
          + ' For `agent_type="claude-code"`: pass `$PPID` as `ui_pid` so channel delivery auto-binds.'
          + ' For ANY other harness (cursor, an editor extension, an unknown caller, etc.): use `agent_type="custom"` together with `agent_type_name=<your harness name>`. Do NOT guess from system-wide signals like "binary X is on PATH" — those reflect what the user has installed, not what runtime you are inside.'
          + ' `model` is OPTIONAL for any agent_type; omit it when you do not have an authoritative model identifier.'
          + ' Anti-pattern: DO NOT call list_agents to pre-verify / pre-check a recipient before send_message. list_agents is scoped to the caller\'s team and CANNOT see cross-team agents, so using it as a pre-flight check before a cross-team send_message will always falsely report the target as missing; for same-team sends the pre-check is wasted work. On miss, send_message itself returns unknown_recipient cleanly with no side effects — the correct pattern is "try send_message, then handle unknown_recipient", never "list_agents first, then send_message".'
      }
    )
    const agentIdHolder: AgentIdHolder = { current: undefined }
    server.registerTool('echo', { title: 'Echo', description: 'Return the input', inputSchema: echoSchema }, echoHandler as any)

    let sessionIdForCaller: string | undefined
    // `caller()` returns the session id before register_agent succeeds (to serve as
    // a stable connection_id), and the bound agent_id after register succeeds.
    const getCallerAgentId = (): string | undefined =>
      agentIdHolder.current ?? sessionIdForCaller

    const sink: SseSink = {
      sendHeartbeat(): void {
        void transport.send({
          jsonrpc: '2.0' as const,
          method: 'notifications/heartbeat',
          params: {}
        }).catch(() => { /* no active GET stream yet */ })
      },
      close(): void { /* transport.onclose handles lifecycle */ }
    }

    const onRegisterSuccess = (agent_id: string, team: string): void => {
      // Detach any prior sink registered under this agent_id (e.g. from a previous
      // session that reused the same identity) before attaching the new one.
      try { fanout.detach(agent_id) } catch { /* ignore */ }
      // If this session had previously bound a different agent_id (e.g. role change
      // mid-session), detach that too.
      if (agentIdHolder.current && agentIdHolder.current !== agent_id) {
        try { fanout.detach(agentIdHolder.current) } catch { /* ignore */ }
      }
      fanout.attach(agent_id, team, sink)
      agentIdHolder.current = agent_id
    }

    const onUnregisterSuccess = (agent_id: string): void => {
      try { fanout.detach(agent_id) } catch { /* ignore */ }
      if (sessionIdForCaller && channelWakeFanout) {
        try { channelWakeFanout.detachBySession(sessionIdForCaller) } catch { /* ignore */ }
      }
      if (agentIdHolder.current === agent_id) agentIdHolder.current = undefined
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid: string) => {
        sessionIdForCaller = sid
        const now = Date.now()
        sessions.set(sid, {
          transport,
          server,
          sessionId: sid,
          agentIdHolder,
          bindAgent: onRegisterSuccess,
          createdAt: now,
          lastActivityAt: now,
          clientInfo: undefined,
          originInfo: { origin: 'local', remote_addr: null },
        })
        log(`mcp session created: sid=${sid} sessions=${sessions.size}`)
        if (opts.orphanSessionLimit !== undefined) {
          enforceOrphanSessionLimit(now, opts.orphanSessionLimit)
        }
      }
    })
    transport.onclose = () => {
      if (agentIdHolder.current) {
        try { fanout.detach(agentIdHolder.current) } catch { /* ignore */ }
      }
      if (transport.sessionId && channelWakeFanout) {
        try { channelWakeFanout.detachBySession(transport.sessionId) } catch { /* ignore */ }
      }
      if (transport.sessionId) {
        const capId = sessions.get(transport.sessionId)?.capabilityBoundAgentId
        if (capId) opts.claudeBind?.release(capId, transport.sessionId)
        // Release this session's identity binding from the daemon-singleton
        // RegisterAgentService so its `connections` Map does not retain dead
        // (device, team, name) → connection_id entries. Without this, every reconnect
        // would log a misleading "takeover" against an already-dead session.
        if (agentIdHolder.current) {
          try { registerSvc.releaseConnection(agentIdHolder.current, transport.sessionId) } catch { /* ignore */ }
        }
        log(`mcp session closed: sid=${transport.sessionId} had_agent=${agentIdHolder.current ?? 'none'} sessions=${sessions.size - 1}`)
        sessions.delete(transport.sessionId)
        sessionOwners.delete(transport.sessionId)
      }
    }
    registerBusinessTools(
      server,
      db,
      getCallerAgentId,
      fanout,
      onRegisterSuccess,
      () => sessionIdForCaller,
      channelWakeFanout,
      () => transport,
      () => {
        const sid = sessionIdForCaller
        if (!sid) return undefined
        return sessions.get(sid)?.clientInfo
      },
      () => {
        const sid = sessionIdForCaller
        if (!sid) return undefined
        return sessions.get(sid)?.originInfo
      },
      context,
      onUnregisterSuccess,
      registerSvc,
      opts.claudeBind
    )
    server.connect(transport)
    const now = Date.now()
    return {
      transport,
      server,
      sessionId: '',
      agentIdHolder,
      bindAgent: onRegisterSuccess,
      createdAt: now,
      lastActivityAt: now,
      originInfo: { origin: 'local', remote_addr: null },
    }
  }

  function authHashFor(req: FastifyRequest): string | null {
    const raw = req.headers['authorization']
    if (typeof raw !== 'string') return null
    const trimmed = raw.trim()
    if (trimmed.length === 0) return null
    return createHash('sha256').update(trimmed).digest('hex')
  }

  interface ToolsCallBody {
    method?: string
    params?: { name?: string; arguments?: Record<string, unknown> }
  }

  app.post('/mcp', async (req: FastifyRequest, reply: FastifyReply) => {
    const sid = req.headers['mcp-session-id'] as string | undefined
    const body = req.body as ToolsCallBody | undefined
    const isInit = body?.method === 'initialize'
    let session = sid ? sessions.get(sid) : undefined
    const originInfo = (req as FastifyRequest & { xatsPeer?: SessionOriginInfo }).xatsPeer
      ?? { origin: 'local' as const, remote_addr: null }
    if (!session && !isInit) {
      log(`mcp unknown_session: route=POST method=${body?.method ?? 'unknown'} name=${body?.params?.name ?? 'none'} sid=${sid ?? 'none'} sessions=${sessions.size}`)
      return sendControlPlaneReject(reply, 404, 'unknown_session')
    }

    // The private per-Claude-session capability is added by Claude Code's
    // PreToolUse hook to the MODEL'S OWN tools/call, not a second MCP client.
    // Strip it BEFORE the MCP SDK validates strict per-tool argument schemas.
    // Never select an agent by name, PID, or recent activity. An invalid token
    // from an unbound caller is rejected; no token preserves unknown_agent.
    // A daemon restart drops every in-memory binding. Bind the session that is
    // ACTUALLY calling, at call time, and only when exactly one identity lost its
    // binding. Background rebinds are racy: the client replaces its session and
    // the binding lands on a dead one. Zero or several lost identities is refused.
    if (session && body?.method === 'tools/call' &&
        !session.capabilityBoundAgentId && !session.agentIdHolder.current) {
      const lost = db.prepare('SELECT agent_id, team, runtime_ui_pid FROM agents WHERE binding_lost = 1').all() as LostBinding[]
      // Several identities lost their binding: which one is calling is read
      // from the loopback socket's owning process, once per session.
      if (lost.length > 1 && originInfo.origin === 'local' && session.callerPids === undefined) {
        const sock = req.raw.socket
        session.callerPids = processAncestry(loopbackClientPid(sock.remotePort ?? 0, sock.localPort ?? 0))
      }
      const candidate = selectRebindCandidate(lost, session.callerPids ?? [])
      if (candidate) {
        session.bindAgent(candidate.agent_id, candidate.team)
        db.prepare('UPDATE agents SET binding_lost = 0 WHERE agent_id = ?').run(candidate.agent_id)
        log(`mcp lazy rebind: sid=${session.sessionId} agent=${candidate.agent_id}`)
      } else if (lost.length > 1) {
        log(`mcp lazy rebind refused: ${lost.length} identities lost their binding`)
      }
    }

    if (session && body?.method === 'tools/call') {
      const args = body.params?.arguments
      const hasToken = args && Object.prototype.hasOwnProperty.call(args, 'xats_bind_token')
      if (hasToken) {
        const token = args!.xats_bind_token
        delete args!.xats_bind_token
        if (!opts.claudeBind || originInfo.origin !== 'local') return sendControlPlaneReject(reply, 403, 'capability_not_bound')
        if (session.capabilityBoundAgentId) {
          if (!opts.claudeBind.owns(session.capabilityBoundAgentId, session.sessionId)) {
            return sendControlPlaneReject(reply, 403, 'capability_not_bound')
          }
          // Even a bound session may not present a different session's token.
          const binding = opts.claudeBind.bind(token, session.sessionId, session.capabilityBoundAgentId)
          if (!binding) {
            return sendControlPlaneReject(reply, 403, 'capability_not_bound')
          }
        } else if (session.agentIdHolder.current) {
          return sendControlPlaneReject(reply, 403, 'capability_not_bound')
        } else {
          const binding = opts.claudeBind.bind(token, session.sessionId)
          if (!binding) return sendControlPlaneReject(reply, 403, 'capability_not_bound')
          session.bindAgent(binding.agentId, binding.team)
          session.capabilityBoundAgentId = binding.agentId
        }
      } else if (session.capabilityBoundAgentId &&
                 !opts.claudeBind?.owns(session.capabilityBoundAgentId, session.sessionId)) {
        return sendControlPlaneReject(reply, 403, 'capability_not_bound')
      }
      // Manual register_agent cannot move a capability-bound session into
      // another Claude identity or team.
      if (session.capabilityBoundAgentId && body.params?.name === 'register_agent') {
        return sendControlPlaneReject(reply, 403, 'capability_not_bound')
      }
    }

    // register_agent presenting a different Authorization header than the one that
    // first claimed this session id -> agent_id_collision (HTTP 409). Absence of
    // an Authorization header disables collision enforcement per spec.
    if (session && body?.method === 'tools/call' && body.params?.name === 'register_agent') {
      const authHash = authHashFor(req)
      if (authHash !== null) {
        const owner = sessionOwners.get(session.sessionId)
        if (owner && owner !== authHash) {
          return sendControlPlaneReject(reply, 409, 'control_plane_conflict')
        }
        if (!owner) sessionOwners.set(session.sessionId, authHash)
      }
    }

    // Spoofed from_agent_id on tools/call -> 403. Compare against the session's
    // currently bound agent_id (post register_agent), NOT the raw MCP session id.
    if (session && body?.method === 'tools/call') {
      const claimed = body.params?.arguments?.from_agent_id
      if (typeof claimed === 'string') {
        const current = session.agentIdHolder.current
        if (current === undefined || claimed !== current) {
          return sendControlPlaneReject(reply, 403, 'capability_not_bound')
        }
      }
    }

    if (!session) { session = createSession() }
    if (session) {
      session.originInfo = originInfo
      session.lastActivityAt = Date.now()
    }

    if (body?.method === 'initialize') {
      const params = body.params as { clientInfo?: { name?: unknown; version?: unknown } } | undefined
      const clientInfo = params?.clientInfo
      session.clientInfo = {
        name: typeof clientInfo?.name === 'string' ? clientInfo.name : undefined,
        version: typeof clientInfo?.version === 'string' ? clientInfo.version : undefined,
      }
    }
    await session.transport.handleRequest(req.raw, reply.raw, body)
    if (isInit && session.transport.sessionId) {
      const initialized = sessions.get(session.transport.sessionId)
      if (initialized) {
        initialized.originInfo = originInfo
      }
    }
    return reply
  })

  app.get('/mcp', async (req: FastifyRequest, reply: FastifyReply) => {
    const sid = req.headers['mcp-session-id'] as string | undefined
    const session = sid ? sessions.get(sid) : undefined
    if (!session) {
      log(`mcp unknown_session: route=GET sid=${sid ?? 'none'} sessions=${sessions.size}`)
      return sendControlPlaneReject(reply, 404, 'unknown_session')
    }
    session.lastActivityAt = Date.now()
    await session.transport.handleRequest(req.raw, reply.raw)
    return reply
  })

  app.delete('/mcp', async (req: FastifyRequest, reply: FastifyReply) => {
    const sid = req.headers['mcp-session-id'] as string | undefined
    const session = sid ? sessions.get(sid) : undefined
    if (!session) {
      log(`mcp unknown_session: route=DELETE sid=${sid ?? 'none'} sessions=${sessions.size}`)
      return sendControlPlaneReject(reply, 404, 'unknown_session')
    }
    session.lastActivityAt = Date.now()
    await session.transport.handleRequest(req.raw, reply.raw)
    return reply
  })

  function reapOrphanSessions(now: number, opts?: number | OrphanSessionGcOptions): void {
    const gc = normalizeGcOptions(opts)
    const survivors: Session[] = []
    for (const session of sessions.values()) {
      if (session.agentIdHolder.current !== undefined) continue
      const idleMs = now - session.lastActivityAt
      // GC is idle-based + cap-based. An orphan is reaped once it has had no
      // client transport activity within idleMs; an actively-transacting but
      // not-yet-registered client (e.g. a codex session mid-setup / just after
      // compact) is thereby exempt from time-based reaping. `maxAgeMs` is still
      // an accepted config knob (see normalizeGcOptions) for backward-compat but
      // is now INERT: exempting active sessions leaves max-age with nothing the
      // idle rule does not already catch, so it never fires independently. The
      // orphan cap below still bounds active orphans over maxSessions.
      if (idleMs >= gc.idleMs) {
        closeOrphanSession(session, now, 'idle')
        continue
      }
      survivors.push(session)
    }
    enforceOrphanSessionLimit(now, gc.maxSessions, survivors)
  }

  function sessionMetrics(): McpSessionMetrics {
    let registered = 0
    let orphan = 0
    for (const session of sessions.values()) {
      if (session.agentIdHolder.current === undefined) orphan += 1
      else registered += 1
    }
    return {
      total: sessions.size,
      registered,
      orphan,
      fanout: fanout.peek().length,
    }
  }

  return { reapOrphanSessions, sessionMetrics }
}
