import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { PEER_API_PREFIX, requestPeer } from './peer-transport.mjs';

const MAX_ROSTER_AGENTS = 1000;
const MAX_REMOTE_MESSAGE_BYTES = 512 * 1024;
const MAX_LEDGER_ITEMS = 20_000;
const LEDGER_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SHADOW_TYPE = 'xats-peer-shadow';
const SYNC_INTERVAL_MS = 5_000;
const LOCAL_REQUEST_TIMEOUT_MS = 8_000;
const ARRIVAL_WAIT_MS = 20_000;
const MAX_PULL_MESSAGES = 200;
const UNREACHABLE_BACKOFF_MAX_MS = 60_000;
const PRIMARY_RETRY_MS = 60_000;
const PRIMARY_TIMEOUT_MS = 4_000;
const FALLBACK_REFRESH_MS = 10 * 60_000;
const MAX_FALLBACK_ENDPOINTS = 8;
// A fallback endpoint is an https URL on a literal address; overlay ranges are
// not fallbacks (they fail with the overlay).
const OVERLAY_RANGES = [/^fdf1:1af7:c30d:/i, /^fd7a:115c:a1e0:/i, /^198\.(1[89])\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];
export function validFallbackEndpoints(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const value of list.slice(0, MAX_FALLBACK_ENDPOINTS * 2)) {
    try {
      const url = new URL(value);
      const host = url.hostname.replace(/^\[|\]$/g, '');
      if (url.protocol !== 'https:' || !url.port || url.pathname !== '/' || url.search || url.username || !isIP(host)) continue;
      if (OVERLAY_RANGES.some((range) => range.test(host))) continue;
      out.push(`${url.protocol}//${url.host}`);
    } catch { /* skip */ }
  }
  return [...new Set(out)].slice(0, MAX_FALLBACK_ENDPOINTS);
}
const UNREACHABLE_CODES = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EADDRNOTAVAIL', 'ECONNRESET']);
// A failure to reach the peer at all, as opposed to a peer that answered badly.
function isUnreachable(error) {
  return UNREACHABLE_CODES.has(error?.code) || /peer_request_timeout|peer_info_timeout/.test(error?.message || '');
}
const delay = (ms, signal) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

function parseJson(text) {
  try { return text ? JSON.parse(text) : {}; }
  catch { throw new Error('daemon_invalid_json'); }
}

function atomicWrite(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, filePath);
    try { fs.chmodSync(filePath, 0o600); } catch { /* best effort */ }
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.rmSync(temp, { force: true }); } catch { /* best effort */ }
    throw error;
  }
}

function localRequest({ port, token, method, pathname, body, timeoutMs = LOCAL_REQUEST_TIMEOUT_MS, signal }) {
  const raw = body == null ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('aborted')); return; }
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: pathname,
      timeout: timeoutMs,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(raw ? { 'content-type': 'application/json', 'content-length': raw.length } : {}),
      },
    }, (res) => {
      const chunks = [];
      let length = 0;
      res.on('data', (chunk) => {
        length += chunk.length;
        if (length > 2 * 1024 * 1024) {
          req.destroy(new Error('daemon_response_too_large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          const data = parseJson(Buffer.concat(chunks).toString('utf8'));
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(Object.assign(new Error(data.error || `daemon_http_${res.statusCode}`), { statusCode: res.statusCode }));
          } else resolve(data);
        } catch (error) { reject(error); }
      });
    });
    req.once('timeout', () => req.destroy(new Error('daemon_request_timeout')));
    req.once('error', reject);
    signal?.addEventListener('abort', () => req.destroy(new Error('aborted')), { once: true });
    if (raw) req.write(raw);
    req.end();
  });
}

const MAX_FIELDS_BYTES = 4096;
const MAX_RECEIPTS = 500;
const MAX_TASK_COPIES = 200;

function isoOrNull(value) {
  if (typeof value !== 'string' || value.length > 64) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// Activity a peer reports for its own agents: busy/idle and the last tool call.
// Peer text, so only the shape is kept; nothing is decided from it beyond
// showing it.
export function safeActivity(activity) {
  if (!activity || typeof activity !== 'object' || Array.isArray(activity)) return null;
  const state = activity.state === 'busy' || activity.state === 'idle' ? activity.state : null;
  const lastTool = typeof activity.last_tool === 'string' && activity.last_tool.length > 0 ? activity.last_tool.slice(0, 128) : null;
  const out = { state, state_at: state ? isoOrNull(activity.state_at) : null, last_tool: lastTool, last_tool_at: lastTool ? isoOrNull(activity.last_tool_at) : null };
  return out.state || out.last_tool ? out : null;
}

// Typed fields ride along as an opaque plain object; the receiving daemon
// validates them against its own closed set.
function safeFields(fields) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return null;
  if (Buffer.byteLength(JSON.stringify(fields), 'utf8') > MAX_FIELDS_BYTES) return null;
  return fields;
}

export function safeRosterAgent(agent) {
  if (!agent || typeof agent !== 'object') return null;
  const strings = ['agent_id', 'name', 'team'];
  if (strings.some((key) => typeof agent[key] !== 'string' || !agent[key] || agent[key].length > 512)) return null;
  if (agent.name.includes(':') || agent.name.includes('(') || agent.name.includes(')') || agent.team.includes('(') || agent.team.includes(')')) return null;
  return {
    agent_id: agent.agent_id,
    ref: typeof agent.ref === 'string' && /^[0-9a-f]{4,64}$/i.test(agent.ref)
      ? agent.ref.toLowerCase()
      : undefined,
    name: agent.name,
    team: agent.team,
    device: typeof agent.device === 'string' ? agent.device.slice(0, 64) : '',
    role: typeof agent.role === 'string' ? agent.role.slice(0, 128) : 'default',
    agent_type: typeof agent.agent_type === 'string' ? agent.agent_type.slice(0, 64) : 'custom',
    agent_type_name: typeof agent.agent_type_name === 'string' ? agent.agent_type_name.slice(0, 128) : '',
    model: typeof agent.model === 'string' ? agent.model.slice(0, 256) : '',
    purpose: rosterPurpose(agent.purpose),
    online: agent.online === true,
    activity: safeActivity(agent.activity),
  };
}

// A peer's purpose label is its claim about its own agent, shown to local
// sessions. One line, bounded, no control characters; anything else is dropped
// rather than repaired. The daemon validates it again on register.
function rosterPurpose(value) {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/.test(value)) return null;
  const text = value.replace(/\s+/g, ' ').trim();
  return text && text.length <= 80 ? text : null;
}

function isShadow(agent) {
  return agent?.agent_type_name === SHADOW_TYPE || agent?.role === '__peer_shadow__' || agent?.role === '__channel_proxy__';
}

// Shadows registered before addresses were (name, device) carried this mangled
// local name. They are removed on start; nothing addresses them any more.
const LEGACY_SHADOW_PREFIX = 'xpeer_';
const DEVICE_LABEL = /^[a-z0-9_-]{1,64}$/;

/**
 * The device label a peer's agents are known by on this bus.
 *
 * An agent's address is (name, device label) on every machine, so a mirrored
 * agent keeps the label its own daemon gave it. The label is the peer's claim
 * about itself only, and it must never alias this device or another peer: then
 * it is suffixed with the peer's key id, deterministically.
 */
export function peerDeviceLabel(advertised, peerDeviceId, { localDevice, taken = new Map() } = {}) {
  const base = typeof advertised === 'string' && DEVICE_LABEL.test(advertised) ? advertised : 'peer';
  const holder = taken.get(base);
  if (base !== 'peer' && base !== localDevice && (holder === undefined || holder === peerDeviceId)) return base;
  return `${base.slice(0, 55)}-${peerDeviceId.slice(0, 8)}`;
}

function peerAgentKey(peerDeviceId, agentId) {
  return `${peerDeviceId}:${agentId}`;
}

function validMessageString(value, maxBytes, { allowEmpty = false } = {}) {
  return typeof value === 'string' && (allowEmpty || value.length > 0) && Buffer.byteLength(value, 'utf8') <= maxBytes;
}

class PeerMessageLedger {
  constructor(filePath, now = () => Date.now()) {
    this.filePath = filePath;
    this.now = now;
    this.cursors = new Map();
    this.delivered = new Map();
    // Mail this side delivered for a peer, whose read it still owes that peer:
    // `${peerDeviceId}:${localMessageId}` -> { origin, at }.
    this.receipts = new Map();
    // Task copies a peer has confirmed: `${peerDeviceId}:${taskId}` -> version.
    this.taskCopies = new Map();
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (data?.version !== 1 || !Array.isArray(data.delivered) || !data.cursors || typeof data.cursors !== 'object') throw new Error('invalid_peer_message_ledger');
      for (const [key, value] of Object.entries(data.cursors)) {
        if (typeof key === 'string' && Number.isSafeInteger(value) && value >= 0) this.cursors.set(key, value);
      }
      for (const entry of data.delivered) {
        if (entry && typeof entry.key === 'string' && Number.isSafeInteger(entry.at)) this.delivered.set(entry.key, entry.at);
      }
      for (const entry of Array.isArray(data.task_copies) ? data.task_copies : []) {
        if (entry && typeof entry.key === 'string' && Number.isSafeInteger(entry.version)) this.taskCopies.set(entry.key, entry.version);
      }
      for (const entry of Array.isArray(data.receipts) ? data.receipts : []) {
        if (entry && typeof entry.key === 'string' && typeof entry.origin === 'string' && Number.isSafeInteger(entry.at)) this.receipts.set(entry.key, { origin: entry.origin, at: entry.at });
      }
      try { fs.chmodSync(filePath, 0o600); } catch { /* best effort */ }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    this.prune();
  }

  cursor(peerDeviceId, shadowId) {
    return this.cursors.get(`${peerDeviceId}:${shadowId}`) || 0;
  }

  setCursor(peerDeviceId, shadowId, eventId) {
    if (!Number.isSafeInteger(eventId) || eventId < 0) throw new Error('invalid_event_cursor');
    this.cursors.set(`${peerDeviceId}:${shadowId}`, eventId);
    this.save();
  }

  hasDelivered(peerDeviceId, messageId) {
    return this.delivered.has(`${peerDeviceId}:${messageId}`);
  }

  markDelivered(peerDeviceId, messageId) {
    this.delivered.set(`${peerDeviceId}:${messageId}`, this.now());
    this.prune();
    this.save();
  }

  owesReceipt(peerDeviceId, localMessageId, originMessageId) {
    this.receipts.set(`${peerDeviceId}:${localMessageId}`, { origin: originMessageId, at: this.now() });
    this.prune();
    this.save();
  }

  pendingReceipts(peerDeviceId) {
    const prefix = `${peerDeviceId}:`;
    const out = [];
    for (const [key, value] of this.receipts) if (key.startsWith(prefix)) out.push({ localId: key.slice(prefix.length), origin: value.origin });
    return out;
  }

  settleReceipts(peerDeviceId, originIds) {
    const settled = new Set(originIds);
    let changed = false;
    for (const [key, value] of this.receipts) {
      if (key.startsWith(`${peerDeviceId}:`) && settled.has(value.origin)) { this.receipts.delete(key); changed = true; }
    }
    if (changed) this.save();
  }

  taskCopyVersions(peerDeviceId) {
    const prefix = `${peerDeviceId}:`;
    const out = new Map();
    for (const [key, version] of this.taskCopies) if (key.startsWith(prefix)) out.set(key.slice(prefix.length), version);
    return out;
  }

  settleTaskCopies(peerDeviceId, { confirmed = [], removed = [] } = {}) {
    for (const { task_id: taskId, version } of confirmed) this.taskCopies.set(`${peerDeviceId}:${taskId}`, version);
    for (const taskId of removed) this.taskCopies.delete(`${peerDeviceId}:${taskId}`);
    if (confirmed.length || removed.length) this.save();
  }

  forgetTaskCopies(peerDeviceId) {
    let changed = false;
    for (const key of [...this.taskCopies.keys()]) if (key.startsWith(`${peerDeviceId}:`)) { this.taskCopies.delete(key); changed = true; }
    if (changed) this.save();
  }

  prune() {
    const cutoff = this.now() - LEDGER_TTL_MS;
    for (const [key, at] of this.delivered) if (at < cutoff) this.delivered.delete(key);
    while (this.delivered.size > MAX_LEDGER_ITEMS) this.delivered.delete(this.delivered.keys().next().value);
    for (const [key, value] of this.receipts) if (value.at < cutoff) this.receipts.delete(key);
    while (this.receipts.size > MAX_LEDGER_ITEMS) this.receipts.delete(this.receipts.keys().next().value);
  }

  save() {
    const cursors = Object.fromEntries(this.cursors);
    const delivered = [...this.delivered].map(([key, at]) => ({ key, at }));
    const receipts = [...this.receipts].map(([key, value]) => ({ key, origin: value.origin, at: value.at }));
    const taskCopies = [...this.taskCopies].map(([key, version]) => ({ key, version }));
    atomicWrite(this.filePath, { version: 1, cursors, delivered, receipts, task_copies: taskCopies });
  }
}

export class PeerFederation {
  constructor({ identity, trustStore, stateDir, daemonPort = 9100, daemonToken = process.env.CROSS_AGENT_TEAMS_MCP_TOKEN, onLog = () => {}, syncIntervalMs = SYNC_INTERVAL_MS } = {}) {
    if (!identity || !trustStore || !stateDir) throw new TypeError('peer_federation_configuration_required');
    if (!Number.isInteger(daemonPort) || daemonPort < 1 || daemonPort > 65535) throw new TypeError('invalid_daemon_port');
    this.identity = identity;
    this.trustStore = trustStore;
    this.stateDir = stateDir;
    this.daemonPort = daemonPort;
    this.daemonToken = daemonToken || null;
    this.onLog = onLog;
    this.syncIntervalMs = syncIntervalMs;
    this.ledger = new PeerMessageLedger(path.join(stateDir, 'messages.json'));
    this.remoteAgents = new Map();
    this.shadows = new Map();
    this.peerStates = new Map();
    this.timer = null;
    this.syncing = false;
    this.closed = false;
    this.daemonAvailable = false;
    this.localDevice = null;
    this.legacyPurged = false;
    this.forwardLock = Promise.resolve();
    this.abort = new AbortController();
    // Fallback paths: the endpoints each peer advertises off the overlay, kept
    // on disk so they are known when the overlay is down at start.
    this.pathsFile = path.join(stateDir, 'peer-paths.json');
    this.fallbacks = new Map();
    this.active = new Map();
    try {
      const data = JSON.parse(fs.readFileSync(this.pathsFile, 'utf8'));
      for (const [deviceId, entry] of Object.entries(data?.peers || {})) {
        const endpoints = validFallbackEndpoints(entry?.endpoints);
        if (/^[a-f0-9]{32}$/.test(deviceId) && endpoints.length) this.fallbacks.set(deviceId, { endpoints, learnedAt: Number(entry.learnedAt) || 0 });
      }
    } catch { /* none yet */ }
    this.labelsPath = path.join(stateDir, 'peer-labels.json');
    this.peerLabels = new Map();
    try {
      const data = JSON.parse(fs.readFileSync(this.labelsPath, 'utf8'));
      for (const [deviceId, label] of Object.entries(data?.labels || {})) {
        if (/^[a-f0-9]{32}$/.test(deviceId) && typeof label === 'string' && DEVICE_LABEL.test(label)) this.peerLabels.set(deviceId, label);
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
  }

  async localDeviceLabel() {
    if (this.localDevice) return this.localDevice;
    const health = await localRequest({ port: this.daemonPort, token: this.daemonToken, method: 'GET', pathname: '/health' });
    // A daemon that does not report its label cannot hold remote addresses.
    if (typeof health.device !== 'string' || !DEVICE_LABEL.test(health.device)) throw new Error('daemon_without_device_label');
    this.localDevice = health.device;
    return this.localDevice;
  }

  labelForPeer(peerDeviceId, advertised) {
    const known = this.peerLabels.get(peerDeviceId);
    const taken = new Map([...this.peerLabels].filter(([deviceId]) => deviceId !== peerDeviceId).map(([deviceId, label]) => [label, deviceId]));
    const label = peerDeviceLabel(advertised, peerDeviceId, { localDevice: this.localDevice, taken });
    if (label !== known) {
      this.peerLabels.set(peerDeviceId, label);
      atomicWrite(this.labelsPath, { version: 1, labels: Object.fromEntries(this.peerLabels) });
    }
    return label;
  }

  async localAgents() {
    const result = await localRequest({ port: this.daemonPort, token: this.daemonToken, method: 'GET', pathname: '/api/agents/all' });
    if (!Array.isArray(result.agents) || result.agents.length > MAX_ROSTER_AGENTS * 4) throw new Error('invalid_local_roster');
    return result.agents.map(safeRosterAgent).filter(Boolean);
  }

  async getPublicRoster() {
    const device = await this.localDeviceLabel();
    const agents = await this.localAgents();
    this.daemonAvailable = true;
    const reachable = agents.filter((agent) => agent.online && !isShadow(agent) && agent.device === device);
    if (reachable.length > MAX_ROSTER_AGENTS) throw new Error('local_roster_too_large');
    return {
      instance_id: this.identity.deviceId,
      device,
      agents: reachable,
      updated_at: Date.now(),
    };
  }

  async deliverMessage(message, authenticatedPeer) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return { ok: false, error: 'invalid_message' };
    const peerDeviceId = authenticatedPeer?.deviceId;
    if (!/^[a-f0-9]{32}$/.test(peerDeviceId || '') || message.origin_device_id !== peerDeviceId) return { ok: false, error: 'origin_peer_mismatch' };
    if (message.to_device_id !== this.identity.deviceId || !Number.isInteger(message.hops) || message.hops !== 0) return { ok: false, error: 'invalid_route' };
    if (!validMessageString(message.origin_message_id, 256) || message.message_id !== `${peerDeviceId}:${message.origin_message_id}`) return { ok: false, error: 'invalid_message_id' };
    if (!validMessageString(message.from_agent_id, 128) || !validMessageString(message.to_agent_id, 128)) return { ok: false, error: 'invalid_agent_id' };
    if (!validMessageString(message.from_name, 512) || !validMessageString(message.from_team, 512) || !validMessageString(message.to_name, 512) || !validMessageString(message.to_team, 512)) return { ok: false, error: 'invalid_message_address' };
    if (!validMessageString(message.body, MAX_REMOTE_MESSAGE_BYTES) || (message.subject != null && !validMessageString(message.subject, 2048, { allowEmpty: true }))) return { ok: false, error: 'invalid_message_content' };
    // Owner authority is never taken from the peer: the envelope is passed on
    // and this device's daemon verifies it against its own pinned owner key.
    if ((message.owner_envelope != null && !validMessageString(message.owner_envelope, 4096)) || (message.relayed_for != null && message.relayed_for !== 'owner')) return { ok: false, error: 'invalid_owner_fields' };
    const dedupeKey = message.message_id;
    if (this.ledger.hasDelivered(peerDeviceId, dedupeKey)) return { ok: true, duplicate: true };

    const remoteSender = this.remoteAgents.get(peerAgentKey(peerDeviceId, message.from_agent_id));
    if (!remoteSender || remoteSender.agent.name !== message.from_name || remoteSender.agent.team !== message.from_team) return { ok: false, error: 'unknown_remote_sender' };
    const agents = await this.localAgents();
    this.daemonAvailable = true;
    const target = agents.find((agent) => agent.agent_id === message.to_agent_id && agent.name === message.to_name && agent.team === message.to_team && !isShadow(agent));
    if (!target) return { ok: false, error: 'unknown_local_recipient' };
    try {
      const send = (fields) => localRequest({
        port: this.daemonPort,
        token: this.daemonToken,
        method: 'POST',
        pathname: '/api/send',
        body: {
          from: { team: remoteSender.shadow.team, name: remoteSender.shadow.name, device: remoteSender.shadow.device },
          to: { agent_id: target.agent_id },
          ...(typeof message.subject === 'string' ? { subject: message.subject } : {}),
          body: message.body,
          need_reply: message.need_reply === true,
          ...(message.relayed_for === 'owner' ? { relay_owner: true } : {}),
          ...(typeof message.owner_envelope === 'string' ? { owner_envelope: message.owner_envelope } : {}),
          ...(fields ? { fields } : {}),
        },
      });
      const fields = safeFields(message.fields);
      // Fields this daemon's version does not know (or an older daemon without
      // fields at all) must not hold the mail behind them: deliver the message
      // without them. The sender's own copy keeps its fields.
      const result = await send(fields).catch((error) => {
        if (fields && error.statusCode === 400 && /invalid_fields|invalid_request/.test(error.message)) return send(null);
        throw error;
      });
      this.ledger.markDelivered(peerDeviceId, dedupeKey);
      if (typeof result.message_id === 'string') this.ledger.owesReceipt(peerDeviceId, result.message_id, message.origin_message_id);
      return { ok: true, local_message_id: result.message_id || null };
    } catch (error) {
      return { ok: false, error: error.message || 'local_delivery_failed' };
    }
  }

  async refreshPeer(peer) {
    if (!this.trustStore.get(peer.deviceId)) throw new Error('peer_revoked');
    const remote = await this.call({
      peer,
      identity: this.identity,
      method: 'GET',
      path: `${PEER_API_PREFIX}/agents/roster`,
    });
    if (remote.status !== 200) throw new Error('invalid_remote_roster');
    return this.applyRoster(peer, remote.body);
  }

  // A roster the peer pushed itself, because this side cannot dial it.
  async acceptRoster(data, authenticatedPeer) {
    const peer = authenticatedPeer && this.trustStore.get(authenticatedPeer.deviceId);
    if (!peer) return { ok: false, error: 'peer_revoked' };
    try {
      const count = await this.applyRoster(peer, data);
      const state = this.peerStates.get(peer.deviceId) || {};
      this.peerStates.set(peer.deviceId, { ...state, reverse: true, lastAnnounceAt: Date.now() });
      return { ok: true, agents: count };
    } catch (error) {
      return { ok: false, error: error.message || 'invalid_remote_roster' };
    }
  }

  async applyRoster(peer, data) {
    if (data?.instance_id !== peer.deviceId || !Array.isArray(data.agents) || data.agents.length > MAX_ROSTER_AGENTS) throw new Error('invalid_remote_roster');
    await this.localDeviceLabel();
    const advertised = typeof data.device === 'string' ? data.device : null;
    const priorLabel = this.peerLabels.get(peer.deviceId);
    // An overlay-bound peer is named by the overlay's name for that device
    // (tunlion's owner-signed name, the tailnet machine name), not by what it
    // says about itself.
    const label = this.labelForPeer(peer.deviceId, peer.overlayName || advertised);
    if (priorLabel && priorLabel !== label) await this.dropShadowsUnder(peer.deviceId, priorLabel);
    const newRemote = new Map();
    for (const raw of data.agents) {
      const agent = safeRosterAgent(raw);
      // A peer speaks only for agents on its own device.
      if (!agent || !agent.online || isShadow(agent) || (advertised !== null && agent.device !== advertised)) continue;
      agent.device = label;
      const key = peerAgentKey(peer.deviceId, agent.agent_id);
      if (newRemote.has(key)) throw new Error('duplicate_remote_agent_id');
      newRemote.set(key, { agent, peerDeviceId: peer.deviceId });
    }

    const now = Date.now();
    for (const [key, prior] of this.remoteAgents) if (prior.peerDeviceId === peer.deviceId && !newRemote.has(key)) this.remoteAgents.delete(key);
    for (const [key, item] of newRemote) {
      const shadow = await this.ensureShadow(peer, item.agent);
      await this.mirrorActivity(shadow, item.agent.activity);
      item.shadow = shadow;
      item.lastSeenAt = now;
      this.remoteAgents.set(key, item);
    }
    this.peerStates.set(peer.deviceId, {
      ...(this.peerStates.get(peer.deviceId) || {}),
      deviceId: peer.deviceId,
      label: peer.label || null,
      device: label,
      endpoint: peer.endpoint,
      connected: true,
      lastSuccessAt: now,
      remoteAgentCount: newRemote.size,
      lastError: null,
    });
    return newRemote.size;
  }

  // The shadow is the remote agent under its real (device, team, name): the
  // daemon resolves `name:device` and bare names to it like any other row, and
  // mail from it reads as the real sender. The (peer, remote agent_id) pair is
  // the bridge's internal key and never part of an address.
  async ensureShadow(peer, remoteAgent) {
    const key = peerAgentKey(peer.deviceId, remoteAgent.agent_id);
    const existing = this.shadows.get(key);
    const purpose = remoteAgent.purpose ?? null;
    if (existing && existing.name === remoteAgent.name && existing.team === remoteAgent.team && existing.device === remoteAgent.device && existing.purpose === purpose) {
      if (Date.now() - existing.lastHeartbeatAt <= 20_000) return existing;
      try {
        await localRequest({ port: this.daemonPort, token: this.daemonToken, method: 'POST', pathname: '/api/heartbeat', body: { agent_id: existing.agent_id } });
        existing.lastHeartbeatAt = Date.now();
        return existing;
      } catch (error) {
        // The daemon's retention removed the row while the agent was away:
        // register it again below instead of failing every sync.
        if (error.statusCode !== 404) throw error;
        this.shadows.delete(key);
      }
    }
    const result = await localRequest({
      port: this.daemonPort,
      token: this.daemonToken,
      method: 'POST',
      pathname: '/api/register',
      body: {
        name: remoteAgent.name,
        team: remoteAgent.team,
        device: remoteAgent.device,
        role: '__peer_shadow__',
        agent_type: 'custom',
        agent_type_name: SHADOW_TYPE,
        model: remoteAgent.model || undefined,
        // Always sent, so a label the remote cleared is cleared here too.
        purpose,
      },
    });
    if (typeof result.agent_id !== 'string' || result.name !== remoteAgent.name) throw new Error('shadow_registration_failed');
    const shadow = { agent_id: result.agent_id, name: remoteAgent.name, team: remoteAgent.team, device: remoteAgent.device, purpose, peerDeviceId: peer.deviceId, remoteAgentId: remoteAgent.agent_id, lastHeartbeatAt: Date.now() };
    this.shadows.set(key, shadow);
    return shadow;
  }

  // The remote agent's busy/idle and last tool call, shown on its mirror here.
  async mirrorActivity(shadow, activity) {
    if (!activity) return;
    const key = JSON.stringify(activity);
    if (shadow.activityKey === key) return;
    try {
      await localRequest({ port: this.daemonPort, token: this.daemonToken, method: 'POST', pathname: '/api/activity', body: {
        agent_id: shadow.agent_id,
        source: 'peer',
        ...(activity.state ? { state: activity.state, ...(activity.state_at ? { state_at: activity.state_at } : {}) } : {}),
        ...(activity.last_tool ? { tool: activity.last_tool, ...(activity.last_tool_at ? { tool_at: activity.last_tool_at } : {}) } : {}),
      } });
    } catch (error) {
      // An older daemon without /api/activity: mail still flows.
      if (error.statusCode !== 404) this.onLog(`could not mirror activity for ${shadow.name}:${shadow.device}: ${error.message}`);
    }
    shadow.activityKey = key;
  }

  // Reads this side owes `peer`: mail it delivered here for that peer which the
  // local recipient has since read through its own inbox.
  async readyReceipts(peer) {
    const pending = this.ledger.pendingReceipts(peer.deviceId);
    if (!pending.length) return [];
    const byLocal = new Map(pending.map((entry) => [entry.localId, entry.origin]));
    const out = [];
    for (let i = 0; i < pending.length && out.length < MAX_RECEIPTS; i += MAX_RECEIPTS) {
      const ids = pending.slice(i, i + MAX_RECEIPTS).map((entry) => entry.localId);
      let result;
      try {
        result = await localRequest({ port: this.daemonPort, token: this.daemonToken, method: 'POST', pathname: '/api/messages/read-status', body: { message_ids: ids } });
      } catch (error) {
        if (error.statusCode === 404) return [];
        throw error;
      }
      for (const read of Array.isArray(result.reads) ? result.reads : []) {
        const origin = byLocal.get(read?.message_id);
        if (origin && typeof read.read_at === 'string') out.push({ message_id: origin, read_at: read.read_at });
      }
    }
    return out.slice(0, MAX_RECEIPTS);
  }

  // Push the reads this side owes a peer it can dial. A peer that cannot be
  // dialled collects them on its pull instead (pullMessages).
  async pushReceipts(peer) {
    if (!this.trustStore.get(peer.deviceId) || this.backedOff(peer.deviceId)) return 0;
    const receipts = await this.readyReceipts(peer);
    if (!receipts.length) return 0;
    const response = await this.call({ peer, identity: this.identity, method: 'POST', path: `${PEER_API_PREFIX}/messages/receipts`, body: { receipts } });
    // A peer from before receipts: keep owing them; nothing is lost by waiting.
    if (response.status === 404) return 0;
    if (response.status !== 200 || response.body?.ok !== true) throw new Error(response.body?.error || `peer_receipts_http_${response.status}`);
    const settled = Array.isArray(response.body.settled) ? response.body.settled.filter((id) => typeof id === 'string') : [];
    this.ledger.settleReceipts(peer.deviceId, settled);
    return settled.length;
  }

  // A peer reports that its agents read mail this side sent them. Only mail
  // addressed to a mirror of that peer's own agents can be marked: the daemon
  // checks the recipient against exactly those mirrors.
  async acceptReceipts(body, authenticatedPeer) {
    const peer = authenticatedPeer && this.trustStore.get(authenticatedPeer.deviceId);
    if (!peer) return { ok: false, error: 'peer_revoked' };
    const receipts = Array.isArray(body?.receipts) ? body.receipts.slice(0, MAX_RECEIPTS) : [];
    const readerIds = [...this.shadows.values()].filter((shadow) => shadow.peerDeviceId === peer.deviceId).map((shadow) => shadow.agent_id);
    const settled = [];
    // Before this side has mirrored the peer's roster it cannot tell whose
    // mail is whose: settle nothing, the peer offers them again.
    if (!readerIds.length) return { ok: true, settled };
    for (const receipt of receipts) {
      if (!validMessageString(receipt?.message_id, 256) || !validMessageString(receipt?.read_at, 64)) continue;
      try {
        await localRequest({ port: this.daemonPort, token: this.daemonToken, method: 'POST', pathname: '/api/messages/peer-read', body: { message_id: receipt.message_id, read_at: receipt.read_at, reader_ids: readerIds } });
        settled.push(receipt.message_id);
      } catch (error) {
        // Not this peer's to mark, or already gone: settled either way, so the
        // peer stops offering it. Anything else is retried on the next round.
        if (error.statusCode === 400 || error.statusCode === 404) settled.push(receipt.message_id);
      }
    }
    return { ok: true, settled };
  }

  // ---- task copies ---------------------------------------------------------
  // A task lives on its owner's daemon. Its assignee on `peer` gets a
  // read-only copy, refreshed on every change: this side sends the tasks it
  // owns for that peer's agents that are newer than the peer confirmed, and
  // removes the copies of tasks no longer assigned there.

  async taskCopyDelta(peer) {
    const label = this.peerLabels.get(peer.deviceId);
    if (!label) return null;
    let exported;
    try {
      exported = await localRequest({ port: this.daemonPort, token: this.daemonToken, method: 'POST', pathname: '/api/tasks/export', body: { device: label } });
    } catch (error) {
      if (error.statusCode === 404) return null;
      throw error;
    }
    const copies = Array.isArray(exported.copies) ? exported.copies : [];
    const confirmed = this.ledger.taskCopyVersions(peer.deviceId);
    const current = new Set(copies.map((copy) => copy.task_id));
    const changed = copies.filter((copy) => !(confirmed.get(copy.task_id) >= copy.version)).slice(0, MAX_TASK_COPIES);
    const removals = [...confirmed.keys()].filter((taskId) => !current.has(taskId)).slice(0, MAX_TASK_COPIES);
    return changed.length || removals.length ? { copies: changed, removals } : null;
  }

  // What the peer reported back: every copy it decided on is settled at that
  // version; one it could not map yet (its owner not mirrored there) is retried.
  settleTaskCopyResult(peerDeviceId, result) {
    const confirmed = (Array.isArray(result?.copies) ? result.copies : [])
      .filter((item) => typeof item?.task_id === 'string' && Number.isSafeInteger(item.version) && item.outcome !== 'unmapped')
      .map((item) => ({ task_id: item.task_id, version: item.version }));
    const removed = (Array.isArray(result?.removed) ? result.removed : []).filter((id) => typeof id === 'string');
    this.ledger.settleTaskCopies(peerDeviceId, { confirmed, removed });
  }

  async pushTaskCopies(peer) {
    if (!this.trustStore.get(peer.deviceId) || this.backedOff(peer.deviceId)) return 0;
    const delta = await this.taskCopyDelta(peer);
    if (!delta) return 0;
    const response = await this.call({ peer, identity: this.identity, method: 'POST', path: `${PEER_API_PREFIX}/tasks/copies`, body: delta });
    // A peer from before task copies: nothing to keep, nothing lost.
    if (response.status === 404) return 0;
    if (response.status !== 200 || response.body?.ok !== true) throw new Error(response.body?.error || `peer_task_copies_http_${response.status}`);
    this.settleTaskCopyResult(peer.deviceId, response.body);
    return delta.copies.length + delta.removals.length;
  }

  // Copies a peer sends of the tasks it owns. They are placed under the label
  // this side gave that authenticated peer, never under a label it claims, and
  // the daemon checks the owner is that device's agent and the assignee ours.
  async acceptTaskCopies(body, authenticatedPeer) {
    const peer = authenticatedPeer && this.trustStore.get(authenticatedPeer.deviceId);
    if (!peer) return { ok: false, error: 'peer_revoked' };
    const label = this.peerLabels.get(peer.deviceId);
    if (!label) return { ok: true, copies: [], removed: [] };
    const copies = Array.isArray(body?.copies) ? body.copies.slice(0, MAX_TASK_COPIES) : [];
    const removals = Array.isArray(body?.removals) ? body.removals.slice(0, MAX_TASK_COPIES).filter((id) => typeof id === 'string') : [];
    if (!copies.length && !removals.length) return { ok: true, copies: [], removed: [] };
    const result = await localRequest({ port: this.daemonPort, token: this.daemonToken, method: 'POST', pathname: '/api/tasks/copies', body: { device: label, copies, removals } });
    return { ok: true, copies: result.copies || [], removed: result.removed || [] };
  }

  async dropTaskCopies(label) {
    if (!label) return;
    try {
      await localRequest({ port: this.daemonPort, token: this.daemonToken, method: 'POST', pathname: '/api/tasks/copies', body: { device: label, drop_all: true } });
    } catch (error) { if (error.statusCode !== 404) this.onLog(`could not drop task copies from ${label}: ${error.message}`); }
  }

  // A peer that now advertises a different label is the same peer: its agents
  // move to the new address, and nothing should still answer at the old one.
  async dropShadowsUnder(peerDeviceId, label) {
    // Its task copies here move with it (they are resent under the new label),
    // and the copies this side keeps there are resent to the new mirrors.
    await this.dropTaskCopies(label);
    this.ledger.forgetTaskCopies(peerDeviceId);
    for (const [key, shadow] of this.shadows) if (shadow.peerDeviceId === peerDeviceId) this.shadows.delete(key);
    for (const [key, entry] of this.remoteAgents) if (entry.peerDeviceId === peerDeviceId) this.remoteAgents.delete(key);
    for (const agent of await this.localAgents()) {
      if (agent.agent_type_name !== SHADOW_TYPE || agent.device !== label) continue;
      try {
        await localRequest({ port: this.daemonPort, token: this.daemonToken, method: 'POST', pathname: '/api/deregister', body: { agent_id: agent.agent_id } });
      } catch (error) { this.onLog(`could not remove peer shadow ${agent.name}:${label}: ${error.message}`); }
    }
  }

  // Remove shadows from before addresses were (name, device). Once per start.
  async purgeLegacyShadows() {
    if (this.legacyPurged) return;
    const result = await localRequest({ port: this.daemonPort, token: this.daemonToken, method: 'GET', pathname: '/api/agents/all' });
    for (const agent of Array.isArray(result.agents) ? result.agents : []) {
      if (agent?.agent_type_name !== SHADOW_TYPE || typeof agent.name !== 'string' || !agent.name.startsWith(LEGACY_SHADOW_PREFIX)) continue;
      try {
        await localRequest({ port: this.daemonPort, token: this.daemonToken, method: 'POST', pathname: '/api/deregister', body: { agent_id: agent.agent_id } });
      } catch (error) { this.onLog(`could not remove legacy peer shadow ${agent.name}: ${error.message}`); }
    }
    this.legacyPurged = true;
  }

  // One forwarder at a time: the sync timer and the arrival wake both forward,
  // and two passes over one shadow cursor would send a message twice (the peer
  // dedupes, but the second send is wasted and reorders the ledger write).
  forwardOutbox(peer) {
    const run = this.forwardLock.then(() => this.forwardOutboxNow(peer));
    this.forwardLock = run.catch(() => {});
    return run;
  }

  // Mail local agents wrote to the mirrors of `peer`'s agents, past each
  // mirror's cursor, in order. Mail that is not from a real local agent only
  // advances the cursor. Call under forwardLock.
  async *outboxFor(peer) {
    const remoteForPeer = [...this.remoteAgents.values()].filter((entry) => entry.peerDeviceId === peer.deviceId);
    if (!remoteForPeer.length) return;
    const local = await this.localAgents();
    const localById = new Map(local.map((agent) => [agent.agent_id, agent]));
    for (const remote of remoteForPeer) {
      const shadow = remote.shadow;
      const cursor = this.ledger.cursor(peer.deviceId, shadow.agent_id);
      const query = new URLSearchParams({ team: shadow.team, name: shadow.name, device: shadow.device, since_event_id: String(cursor) });
      const inbox = await localRequest({ port: this.daemonPort, token: this.daemonToken, method: 'GET', pathname: `/api/inbox?${query}` });
      if (!Array.isArray(inbox.messages)) throw new Error('invalid_shadow_inbox');
      for (const message of inbox.messages) {
        const eventId = Number(message.event_id);
        if (!Number.isSafeInteger(eventId) || eventId < 0) continue;
        const source = localById.get(message.from_agent_id);
        if (!source || isShadow(source)) {
          this.ledger.setCursor(peer.deviceId, shadow.agent_id, eventId);
          continue;
        }
        const originMessageId = String(message.id || `${shadow.agent_id}:${eventId}`);
        const payload = {
          message_id: `${this.identity.deviceId}:${originMessageId}`,
          origin_device_id: this.identity.deviceId,
          origin_message_id: originMessageId,
          from_agent_id: source.agent_id,
          from_name: source.name,
          from_team: source.team,
          from_device: source.device,
          to_agent_id: remote.agent.agent_id,
          to_name: remote.agent.name,
          to_team: remote.agent.team,
          to_device_id: peer.deviceId,
          subject: typeof message.subject === 'string' ? message.subject : null,
          body: message.body,
          need_reply: message.need_reply === true,
          relayed_for: message.relayed_for === 'owner' ? 'owner' : null,
          owner_envelope: typeof message.owner_envelope === 'string' ? message.owner_envelope : null,
          ...(safeFields(message.fields) ? { fields: message.fields } : {}),
          hops: 0,
        };
        yield { shadowId: shadow.agent_id, eventId, payload };
      }
    }
  }

  async forwardOutboxNow(peer) {
    if (!this.trustStore.get(peer.deviceId) || this.backedOff(peer.deviceId)) return 0;
    let sent = 0;
    for await (const { shadowId, eventId, payload } of this.outboxFor(peer)) {
      try {
        if (!this.trustStore.get(peer.deviceId)) return sent;
        const response = await this.call({
          peer,
          identity: this.identity,
          method: 'POST',
          path: `${PEER_API_PREFIX}/messages/deliver`,
          body: payload,
        });
        if (response.status < 200 || response.status >= 300 || response.body?.ok !== true) throw new Error(response.body?.error || `peer_delivery_http_${response.status}`);
        this.ledger.setCursor(peer.deviceId, shadowId, eventId);
        sent++;
      } catch (error) {
        const state = this.peerStates.get(peer.deviceId) || { deviceId: peer.deviceId, endpoint: peer.endpoint, label: peer.label || null };
        this.peerStates.set(peer.deviceId, { ...state, lastError: error.message || 'delivery_failed' });
        if (isUnreachable(error)) this.backOff(peer.deviceId);
        return sent;
      }
    }
    return sent;
  }

  // Serve a pull: the mail for `peer` that this side could not push. Cursors
  // move only when the peer acknowledges what it delivered.
  async pullMessages(_body, authenticatedPeer) {
    const peer = authenticatedPeer && this.trustStore.get(authenticatedPeer.deviceId);
    if (!peer) return { ok: false, error: 'peer_revoked' };
    const run = this.forwardLock.then(async () => {
      const messages = [];
      for await (const item of this.outboxFor(peer)) {
        messages.push({ shadow_agent_id: item.shadowId, event_id: item.eventId, message: item.payload });
        if (messages.length >= MAX_PULL_MESSAGES) break;
      }
      let receipts = [];
      try { receipts = await this.readyReceipts(peer); } catch { /* mail first; receipts next round */ }
      let taskCopies = null;
      try { taskCopies = await this.taskCopyDelta(peer); } catch { /* mail first; copies next round */ }
      return { ok: true, messages, receipts, ...(taskCopies ? { task_copies: taskCopies } : {}) };
    });
    this.forwardLock = run.catch(() => {});
    try { return await run; }
    catch (error) { return { ok: false, error: error.message || 'pull_failed' }; }
  }

  async ackMessages(body, authenticatedPeer) {
    const peer = authenticatedPeer && this.trustStore.get(authenticatedPeer.deviceId);
    if (!peer) return { ok: false, error: 'peer_revoked' };
    const acks = Array.isArray(body?.acks) ? body.acks.slice(0, MAX_PULL_MESSAGES) : [];
    let moved = 0;
    for (const ack of acks) {
      const eventId = Number(ack?.event_id);
      const shadowId = ack?.shadow_agent_id;
      if (!Number.isSafeInteger(eventId) || eventId < 0 || typeof shadowId !== 'string') continue;
      // Only a mirror of this peer's own agents, and only forward.
      const owned = [...this.shadows.values()].some((shadow) => shadow.agent_id === shadowId && shadow.peerDeviceId === peer.deviceId);
      if (!owned || eventId <= this.ledger.cursor(peer.deviceId, shadowId)) continue;
      this.ledger.setCursor(peer.deviceId, shadowId, eventId);
      moved++;
    }
    const receipts = Array.isArray(body?.receipts) ? body.receipts.slice(0, MAX_RECEIPTS).filter((id) => typeof id === 'string') : [];
    if (receipts.length) this.ledger.settleReceipts(peer.deviceId, receipts);
    if (body?.task_copies && typeof body.task_copies === 'object') this.settleTaskCopyResult(peer.deviceId, body.task_copies);
    return { ok: true, moved };
  }

  // The dialling side does the other half too: push this side's roster and
  // pull the mail addressed here. A peer behind a firewall or NAT then needs no
  // inbound reachability at all. Both halves are idempotent (shadows by
  // identity, deliveries deduplicated by message id), so two peers that can
  // both dial do the work twice and nothing happens twice.
  async exchangeReverse(peer) {
    const state = this.peerStates.get(peer.deviceId) || {};
    if (state.reverseUnsupportedUntil && state.reverseUnsupportedUntil > Date.now()) return 0;
    const roster = await this.getPublicRoster();
    const announced = await this.call({ peer, identity: this.identity, method: 'POST', path: `${PEER_API_PREFIX}/agents/announce`, body: roster });
    if (announced.status === 404) {
      this.peerStates.set(peer.deviceId, { ...(this.peerStates.get(peer.deviceId) || {}), reverseUnsupportedUntil: Date.now() + 10 * 60_000 });
      return 0;
    }
    if (announced.status !== 200 || announced.body?.ok !== true) throw new Error(announced.body?.error || `peer_announce_http_${announced.status}`);
    const pulled = await this.call({ peer, identity: this.identity, method: 'POST', path: `${PEER_API_PREFIX}/messages/pull`, body: {} });
    if (pulled.status !== 200 || pulled.body?.ok !== true || !Array.isArray(pulled.body.messages)) throw new Error(pulled.body?.error || `peer_pull_http_${pulled.status}`);
    const acks = [];
    for (const item of pulled.body.messages.slice(0, MAX_PULL_MESSAGES)) {
      const result = await this.deliverMessage(item?.message, peer);
      // Stop at the first failure so nothing after it is acknowledged out of order.
      if (result?.ok !== true) break;
      acks.push({ shadow_agent_id: item.shadow_agent_id, event_id: item.event_id });
    }
    let settled = [];
    if (Array.isArray(pulled.body.receipts) && pulled.body.receipts.length) {
      settled = (await this.acceptReceipts({ receipts: pulled.body.receipts }, peer)).settled || [];
    }
    let copyResult = null;
    if (pulled.body.task_copies && typeof pulled.body.task_copies === 'object') {
      const accepted = await this.acceptTaskCopies(pulled.body.task_copies, peer);
      if (accepted.ok) copyResult = { copies: accepted.copies, removed: accepted.removed };
    }
    if (acks.length || settled.length || copyResult) {
      const acked = await this.call({ peer, identity: this.identity, method: 'POST', path: `${PEER_API_PREFIX}/messages/ack`, body: { acks, ...(settled.length ? { receipts: settled } : {}), ...(copyResult ? { task_copies: copyResult } : {}) } });
      if (acked.status !== 200 || acked.body?.ok !== true) throw new Error(acked.body?.error || `peer_ack_http_${acked.status}`);
    }
    return acks.length;
  }

  /**
   * One request to a peer over the best path: the primary endpoint (the overlay
   * address, or the paired endpoint), else the fallback endpoints the peer
   * advertised. While a fallback is in use the primary is re-tried at most once
   * a minute. The path in use is recorded for `peer status`. Identity does not
   * depend on the path: TLS is pinned and every request is signed.
   */
  async call(args) {
    const { peer } = args;
    const fallback = this.fallbacks.get(peer.deviceId)?.endpoints || [];
    const active = this.active.get(peer.deviceId);
    const primaryDue = !active || active.url === peer.endpoint || Date.now() >= active.primaryRetryAt;
    const order = [...new Set([...(primaryDue ? [peer.endpoint] : []), ...(active && active.url !== peer.endpoint ? [active.url] : []), ...fallback, peer.endpoint])];
    let lastError = null;
    for (const url of order) {
      const isPrimary = url === peer.endpoint;
      try {
        const response = await requestPeer({ ...args, url, ...(isPrimary ? {} : { localAddress: null }), timeoutMs: args.timeoutMs ?? (isPrimary && fallback.length ? PRIMARY_TIMEOUT_MS : undefined) });
        const previous = this.active.get(peer.deviceId);
        if (!previous || previous.url !== url) {
          if (previous || !isPrimary) this.onLog(`peer ${peer.label || peer.deviceId}: using ${isPrimary ? 'primary' : 'fallback'} path ${url}`);
        }
        this.active.set(peer.deviceId, { url, primary: isPrimary, primaryRetryAt: isPrimary ? 0 : (previous && !previous.primary ? previous.primaryRetryAt : Date.now() + PRIMARY_RETRY_MS), since: previous?.url === url ? previous.since : Date.now() });
        return response;
      } catch (error) {
        lastError = error;
        if (!isUnreachable(error)) throw error;
        if (isPrimary && active && !active.primary) this.active.set(peer.deviceId, { ...active, primaryRetryAt: Date.now() + PRIMARY_RETRY_MS });
      }
    }
    throw lastError || new Error('peer_unreachable');
  }

  // Learn (or refresh) the fallback endpoints a peer advertises, over any path.
  async learnFallbacks(peer) {
    const known = this.fallbacks.get(peer.deviceId);
    if (known && Date.now() - known.learnedAt < FALLBACK_REFRESH_MS) return;
    const response = await this.call({ peer, identity: this.identity, method: 'GET', path: `${PEER_API_PREFIX}/endpoints` });
    if (response.status === 404) return;
    const endpoints = validFallbackEndpoints(response.body?.endpoints).filter((url) => url !== peer.endpoint);
    this.fallbacks.set(peer.deviceId, { endpoints, learnedAt: Date.now() });
    try { atomicWrite(this.pathsFile, { version: 1, peers: Object.fromEntries(this.fallbacks) }); } catch { /* best effort */ }
  }

  pathStatus(deviceId) {
    const active = this.active.get(deviceId);
    return {
      path: active ? (active.primary ? 'primary' : 'fallback') : null,
      via: active?.url || null,
      fallbackEndpoints: this.fallbacks.get(deviceId)?.endpoints || [],
    };
  }

  backedOff(deviceId) {
    const until = this.peerStates.get(deviceId)?.retryAt;
    return Boolean(until && until > Date.now());
  }

  backOff(deviceId) {
    const state = this.peerStates.get(deviceId) || { deviceId };
    const delayMs = Math.min(UNREACHABLE_BACKOFF_MAX_MS, Math.max(this.syncIntervalMs, (state.backoffMs || 0) * 2 || this.syncIntervalMs));
    this.peerStates.set(deviceId, { ...state, backoffMs: delayMs, retryAt: Date.now() + delayMs });
  }

  async syncOnce() {
    if (this.syncing || this.closed) return;
    this.syncing = true;
    try {
      try {
        await this.localAgents();
        await this.localDeviceLabel();
        await this.purgeLegacyShadows();
        this.daemonAvailable = true;
      } catch (error) {
        const wasAvailable = this.daemonAvailable;
        this.daemonAvailable = false;
        if (wasAvailable || !this.localDaemonError) this.onLog(`local daemon unavailable for peer federation: ${error.message}`);
        this.localDaemonError = error.message;
        return;
      }
      for (const peer of this.trustStore.list()) {
        // A peer this side cannot reach is retried on a back-off; meanwhile it
        // can still reach this side, announce its roster and pull its mail.
        if (this.backedOff(peer.deviceId)) continue;
        try {
          await this.refreshPeer(peer);
          await this.forwardOutbox(peer);
          await this.pushReceipts(peer);
          await this.pushTaskCopies(peer);
          await this.exchangeReverse(peer);
          try { await this.learnFallbacks(peer); } catch { /* a peer without fallbacks is fine */ }
          const state = this.peerStates.get(peer.deviceId);
          if (state) this.peerStates.set(peer.deviceId, { ...state, backoffMs: 0, retryAt: 0 });
        } catch (error) {
          const prior = this.peerStates.get(peer.deviceId) || { deviceId: peer.deviceId, label: peer.label || null, endpoint: peer.endpoint };
          this.peerStates.set(peer.deviceId, { ...prior, connected: false, lastError: error.message || 'peer_unavailable' });
          if (isUnreachable(error)) this.backOff(peer.deviceId);
          if (prior.connected !== false || prior.lastError !== (error.message || 'peer_unavailable')) this.onLog(`peer ${peer.deviceId} unavailable: ${error.message}`);
        }
      }
    } finally {
      this.syncing = false;
    }
  }

  start() {
    if (this.timer || this.closed) return;
    void this.syncOnce();
    this.timer = setInterval(() => void this.syncOnce(), this.syncIntervalMs);
    this.timer.unref?.();
    void this.arrivalLoop();
  }

  // Forward as soon as a local agent writes to a mirrored remote agent, instead
  // of on the next sync tick. The daemon's arrival wait is only a hint; the
  // shadow inbox cursor stays the authority, and the sync timer still forwards
  // if a hint is missed or the daemon does not offer the wait.
  async arrivalLoop() {
    let version;
    let reported = false;
    while (!this.closed) {
      try {
        const query = new URLSearchParams({ timeout_ms: String(ARRIVAL_WAIT_MS) });
        if (version !== undefined) query.set('after', String(version));
        const result = await localRequest({ port: this.daemonPort, token: this.daemonToken, method: 'GET', pathname: `/api/arrivals/wait?${query}`, timeoutMs: ARRIVAL_WAIT_MS + 5_000, signal: this.abort.signal });
        if (!Number.isSafeInteger(result.version)) throw new Error('invalid_arrival_version');
        const changed = version !== undefined && result.version !== version;
        version = result.version;
        reported = false;
        if (!changed || this.closed) continue;
        for (const peer of this.trustStore.list()) {
          if (this.closed) break;
          if (this.backedOff(peer.deviceId)) continue;
          // An inbox read publishes an arrival too: that is when a read becomes owed.
          if (this.ledger.pendingReceipts(peer.deviceId).length) {
            try { await this.pushReceipts(peer); } catch { /* the sync timer retries */ }
          }
          // A task change publishes an arrival: refresh the copies now.
          try { await this.pushTaskCopies(peer); } catch { /* the sync timer retries */ }
          if (![...this.remoteAgents.values()].some((entry) => entry.peerDeviceId === peer.deviceId)) continue;
          try { await this.forwardOutbox(peer); } catch { /* the sync timer retries and records the error */ }
        }
      } catch (error) {
        if (this.closed) break;
        if (!reported) this.onLog(`arrival wake unavailable, forwarding on the ${this.syncIntervalMs} ms sync: ${error.message}`);
        reported = true;
        version = undefined;
        await delay(this.syncIntervalMs, this.abort.signal);
      }
    }
  }

  async forgetPeer(deviceId) {
    this.peerStates.delete(deviceId);
    for (const [key, value] of this.remoteAgents) if (value.peerDeviceId === deviceId) this.remoteAgents.delete(key);
    const ids = new Map();
    for (const [key, shadow] of this.shadows) {
      if (shadow.peerDeviceId !== deviceId) continue;
      ids.set(shadow.agent_id, shadow.name);
      this.shadows.delete(key);
    }
    const label = this.peerLabels.get(deviceId);
    try {
      const local = await this.localAgents();
      for (const agent of local) {
        if (agent.agent_type_name === SHADOW_TYPE && label && agent.device === label) ids.set(agent.agent_id, `${agent.name}:${agent.device}`);
      }
    } catch { /* local daemon may be stopped; authorization is already revoked */ }
    await this.dropTaskCopies(label);
    this.ledger.forgetTaskCopies(deviceId);
    if (label) {
      this.peerLabels.delete(deviceId);
      try { atomicWrite(this.labelsPath, { version: 1, labels: Object.fromEntries(this.peerLabels) }); } catch { /* best effort */ }
    }
    for (const [agentId, name] of ids) {
      try {
        await localRequest({ port: this.daemonPort, token: this.daemonToken, method: 'POST', pathname: '/api/deregister', body: { agent_id: agentId } });
      } catch (error) { this.onLog(`could not remove revoked peer shadow ${name}: ${error.message}`); }
    }
  }

  status() {
    return {
      daemonAvailable: this.daemonAvailable,
      peers: [...this.peerStates.values()].map((peer) => ({ ...peer, ...this.pathStatus(peer.deviceId) })),
      remoteAgentCount: this.remoteAgents.size,
    };
  }

  async close() {
    this.closed = true;
    this.abort.abort();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

export async function purgePeerShadows({ daemonPort = 9100, daemonToken = process.env.CROSS_AGENT_TEAMS_MCP_TOKEN } = {}) {
  if (!Number.isInteger(daemonPort) || daemonPort < 1 || daemonPort > 65535) throw new TypeError('invalid_daemon_port');
  const result = await localRequest({ port: daemonPort, token: daemonToken || null, method: 'GET', pathname: '/api/agents/all' });
  if (!Array.isArray(result.agents) || result.agents.length > MAX_ROSTER_AGENTS * 4) throw new Error('invalid_local_roster');
  const shadows = result.agents.filter((agent) => agent?.agent_type_name === SHADOW_TYPE && typeof agent.agent_id === 'string');
  for (const shadow of shadows) {
    await localRequest({ port: daemonPort, token: daemonToken || null, method: 'POST', pathname: '/api/deregister', body: { agent_id: shadow.agent_id } });
  }
  return shadows.length;
}
