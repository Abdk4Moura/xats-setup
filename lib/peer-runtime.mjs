import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { loadOrCreateDeviceIdentity, PeerPairingManager, PeerTrustStore } from './peer-pairing.mjs';
import { loadOrCreatePeerTlsIdentity } from './peer-tls.mjs';
import { createPairRequest, createDiscoveryPairRequest, getTrustedPeerRecord, verifyPeerInvite } from './peer-identity.mjs';
import { createPeerHttpsServer, PEER_API_PREFIX, readPeerInfo, requestPeer, signedPeerInfo } from './peer-transport.mjs';
import { startXatsMdns } from './mdns-discovery.mjs';
import { attachXatsOverlay, detectProvider, providerCommand, whichInPath, resolveOverlayBinary } from './overlay-discovery.mjs';
import { loadPeerConfig, effectiveOverlay } from './peer-config.mjs';
import { PeerFederation } from './peer-federation.mjs';
import { OverlayTrustStore, STALE_BINDING_MAX_MS, canonicalIp, dialHostForMember, effectiveTrustMode } from './overlay-trust.mjs';
import { TunlionClient, TunlionMembership, TUNLION_REFRESH_MS, watchTunlionMembership } from './tunlion.mjs';
import { TailscaleClient, TailscaleMembership } from './tailscale.mjs';

const CONTROL_PREFIX = '/xats/control/v1';
const DEFAULT_PEER_PORTS = Array.from({ length: 11 }, (_, i) => 9110 + i);
const CONTROL_MAX_BODY = 64 * 1024;

function atomicPrivateWrite(filePath, contents) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  try { fs.chmodSync(path.dirname(filePath), 0o700); } catch { /* best effort */ }
  const temp = `${filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, contents);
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

function loadControlToken(filePath) {
  try {
    const token = fs.readFileSync(filePath, 'utf8').trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('invalid_control_token');
    try { fs.chmodSync(filePath, 0o600); } catch { /* best effort */ }
    return token;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const token = randomBytes(32).toString('base64url');
  try {
    const fd = fs.openSync(filePath, 'wx', 0o600);
    fs.writeFileSync(fd, `${token}\n`);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    return token;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return loadControlToken(filePath);
  }
}

function endpointForAddress(address, port) {
  const host = address.includes(':') ? `[${address}]` : address;
  return `https://${host}:${port}`;
}

export function getPeerEndpointOptions(port) {
  const result = [];
  for (const [interfaceName, addresses] of Object.entries(os.networkInterfaces())) {
    for (const item of addresses || []) {
      const address = item.address.split('%')[0];
      if (item.internal || !isIP(address) || address.startsWith('fe80:') || address.startsWith('169.254.')) continue;
      result.push({ interface: interfaceName, address, family: item.family, url: endpointForAddress(address, port) });
    }
  }
  return result.sort((a, b) => {
    const aV4 = a.family === 'IPv4' || a.family === 4;
    const bV4 = b.family === 'IPv4' || b.family === 4;
    return Number(bV4) - Number(aV4) || a.interface.localeCompare(b.interface);
  });
}

function readJson(req, maxBytes = CONTROL_MAX_BODY) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(declared) && declared > maxBytes) {
      reject(Object.assign(new Error('request_body_too_large'), { statusCode: 413 }));
      req.destroy();
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('request_body_too_large'), { statusCode: 413 }));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(Object.assign(new Error('invalid_json'), { statusCode: 400 })); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

function tokenMatches(req, token) {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function peerRecordFromInfo(info, endpoint, label = null) {
  return getTrustedPeerRecord({
    deviceId: info.device_id,
    publicKey: info.public_key,
    tlsCertificate: info.tls_certificate,
    tlsFingerprint: info.tls_fingerprint,
    endpoint,
  }, { label });
}

function encodeInviteBundle(invite, secret) {
  return `xats-pair-v1:${Buffer.from(JSON.stringify({ invite, secret })).toString('base64url')}`;
}

export function decodeInviteBundle(code) {
  if (typeof code !== 'string' || !code.startsWith('xats-pair-v1:')) throw new Error('invalid_invite_code');
  let bundle;
  try { bundle = JSON.parse(Buffer.from(code.slice('xats-pair-v1:'.length), 'base64url').toString('utf8')); }
  catch { throw new Error('invalid_invite_code'); }
  if (!bundle || !verifyPeerInvite(bundle.invite) || typeof bundle.secret !== 'string' || Buffer.from(bundle.secret, 'base64url').length !== 32) {
    throw new Error('invalid_or_expired_invite');
  }
  return bundle;
}

function persistedPeerPort(stateDir, requestedPort) {
  if (Number.isInteger(requestedPort) && requestedPort >= 0 && requestedPort <= 65535) return requestedPort;
  try {
    const value = Number(fs.readFileSync(path.join(stateDir, 'peer-port'), 'utf8').trim());
    if (Number.isInteger(value) && value > 0 && value <= 65535) return value;
  } catch { /* first run */ }
  return null;
}

function resolveDaemonPort(stateDir, requestedPort) {
  if (Number.isInteger(requestedPort) && requestedPort > 0 && requestedPort <= 65535) return requestedPort;
  try {
    const value = Number(fs.readFileSync(path.join(path.dirname(stateDir), 'port'), 'utf8').trim());
    if (Number.isInteger(value) && value > 0 && value <= 65535) return value;
  } catch { /* use the daemon default */ }
  return 9100;
}

async function choosePeerListener({ identity, tlsIdentity, trustStore, pairingManager, federation, host, port, memberHello = null, getEndpoints = null, pairing = true, portSet: explicitPorts = null }) {
  let lastError;
  const portSet = explicitPorts || (port === 0 ? [0] : port ? [port] : DEFAULT_PEER_PORTS);
  for (const candidatePort of portSet) {
    const service = createPeerHttpsServer({
      identity,
      tlsIdentity,
      trustStore,
      host,
      port: candidatePort,
      handlers: {
        pairRequest: async (body) => {
          // With overlay trust, trust comes from the overlay's membership and nothing else.
          if (memberHello || !pairing) return { statusCode: 403, error: memberHello ? 'pairing_disabled_overlay_members' : 'pairing_not_on_this_listener' };
          try {
            const result = body?.mode === 'discovery'
              ? pairingManager.submitDiscoveryRequest(body.request)
              : pairingManager.submitRequest(body?.inviteId, body?.request);
            return { statusCode: 202, status: 'pending', pendingId: result.pendingId, mode: result.mode, peer: result.peer };
          } catch (error) {
            const statusCode = /unavailable|expired/.test(error.message) ? 410 : /already_paired|replayed/.test(error.message) ? 409 : 400;
            return { statusCode, error: error.message };
          }
        },
        ...(getEndpoints ? { getEndpoints } : {}),
        pairStatus: async (body) => {
          if (typeof body?.pendingId !== 'string' || !/^[a-f0-9]{32}$/.test(body.pendingId)) return { statusCode: 400, error: 'invalid_pending_id' };
          return pairingManager.status(body.pendingId);
        },
        getRoster: () => federation.getPublicRoster(),
        deliverMessage: (body, peer) => federation.deliverMessage(body, peer),
        acceptRoster: (body, peer) => federation.acceptRoster(body, peer),
        pullMessages: (body, peer) => federation.pullMessages(body, peer),
        ackMessages: (body, peer) => federation.ackMessages(body, peer),
        acceptReceipts: (body, peer) => federation.acceptReceipts(body, peer),
        acceptTaskCopies: (body, peer) => federation.acceptTaskCopies(body, peer),
        ...(memberHello ? { memberHello } : {}),
      },
    });
    try {
      const address = await service.listen();
      return { service, address, port: address.port };
    } catch (error) {
      lastError = error;
      if (error.code !== 'EADDRINUSE') throw error;
    }
  }
  throw lastError || new Error('peer_port_unavailable');
}

export async function pairUsingInvite({ stateDir, code, endpoint = null, label = null, timeoutMs = 5 * 60_000 } = {}) {
  const { invite, secret } = decodeInviteBundle(code);
  const ownIdentity = loadOrCreateDeviceIdentity(path.join(stateDir, 'identity.json'));
  const ownTls = await loadOrCreatePeerTlsIdentity(path.join(stateDir, 'tls-identity.json'), { deviceId: ownIdentity.deviceId });
  const trustStore = new PeerTrustStore(path.join(stateDir, 'peers.json'));
  const localPort = Number(fs.readFileSync(path.join(stateDir, 'peer-port'), 'utf8'));
  const options = getPeerEndpointOptions(localPort);
  const localEndpoint = endpoint || options[0]?.url;
  if (!localEndpoint) throw new Error('no_reachable_local_endpoint; pass --endpoint');
  const peer = getTrustedPeerRecord(invite);
  const request = createPairRequest(invite, secret, ownIdentity, { tlsIdentity: ownTls, endpoint: localEndpoint });
  const submitted = await requestPeer({
    peer,
    identity: ownIdentity,
    url: invite.endpoint,
    method: 'POST',
    path: `${PEER_API_PREFIX}/pair/request`,
    body: { inviteId: invite.inviteId, request },
  });
  if (submitted.status !== 202 || typeof submitted.body.pendingId !== 'string') throw new Error(submitted.body.error || 'pair_request_rejected');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await requestPeer({
      peer,
      identity: ownIdentity,
      url: invite.endpoint,
      method: 'POST',
      path: `${PEER_API_PREFIX}/pair/status`,
      body: { pendingId: submitted.body.pendingId },
    });
    if (result.body.status === 'approved') {
      const peer = { ...invite, endpoint: invite.endpoint, pairedAt: Date.now(), label };
      try {
        await callPeerControl({ stateDir, method: 'POST', endpoint: '/trust', body: { peer } });
      } catch (error) {
        if (error.code !== 'ECONNREFUSED') throw error;
        trustStore.trust(peer);
      }
      return { status: 'paired', deviceId: invite.deviceId, endpoint: invite.endpoint };
    }
    if (result.body.status === 'denied') throw new Error('pairing_denied_by_peer');
    if (result.body.status === 'not_found') throw new Error('pairing_request_expired_or_unknown');
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error('pairing_approval_timeout');
}

async function pairDiscovered({ candidates, trustStore, identity, tlsIdentity, endpoint, deviceId, label }) {
  const matchingCandidates = candidates.filter((item) => item.deviceId === deviceId);
  if (!matchingCandidates.length) throw new Error('candidate_not_found');
  let remoteEndpoint = null;
  let remotePeer = null;
  let lastError = null;
  for (const candidate of matchingCandidates) {
    const candidateEndpoint = endpointForAddress(candidate.endpoint.host, candidate.endpoint.port);
    try {
      const info = await readPeerInfo(candidateEndpoint, { expectedDeviceId: deviceId });
      remotePeer = peerRecordFromInfo(info, candidateEndpoint);
      remoteEndpoint = candidateEndpoint;
      break;
    } catch (error) { lastError = error; }
  }
  if (!remotePeer || !remoteEndpoint) throw lastError || new Error('candidate_not_reachable');
  const localEndpoint = endpoint;
  if (!localEndpoint) throw new Error('no_reachable_local_endpoint');
  const request = createDiscoveryPairRequest(identity, { tlsIdentity, endpoint: localEndpoint });
  const submitted = await requestPeer({
    peer: remotePeer,
    identity,
    url: remoteEndpoint,
    method: 'POST',
    path: `${PEER_API_PREFIX}/pair/request`,
    body: { mode: 'discovery', request },
  });
  if (submitted.status !== 202 || typeof submitted.body.pendingId !== 'string') throw new Error(submitted.body.error || 'pair_request_rejected');
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const result = await requestPeer({
      peer: remotePeer,
      identity,
      url: remoteEndpoint,
      method: 'POST',
      path: `${PEER_API_PREFIX}/pair/status`,
      body: { pendingId: submitted.body.pendingId },
    });
    if (result.body.status === 'approved') {
      trustStore.trust({ ...remotePeer, label });
      return { status: 'paired', deviceId, endpoint: remoteEndpoint };
    }
    if (result.body.status === 'denied') throw new Error('pairing_denied_by_peer');
    if (result.body.status === 'not_found') throw new Error('pairing_request_expired_or_unknown');
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error('pairing_approval_timeout');
}

function createControlServer({ token, pairingManager, trustStore, identity, federation, getRuntimeStatus, pairCandidate }) {
  return http.createServer(async (req, res) => {
    try {
      if (req.socket.remoteAddress !== '127.0.0.1' && req.socket.remoteAddress !== '::ffff:127.0.0.1' && req.socket.remoteAddress !== '::1') return sendJson(res, 403, { error: 'loopback_only' });
      if (!tokenMatches(req, token)) return sendJson(res, 401, { error: 'control_auth_required' });
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.search || url.hash || !url.pathname.startsWith(`${CONTROL_PREFIX}/`)) return sendJson(res, 404, { error: 'not_found' });
      if (req.method === 'GET' && url.pathname === `${CONTROL_PREFIX}/status`) return sendJson(res, 200, getRuntimeStatus());
      if (req.method === 'GET' && url.pathname === `${CONTROL_PREFIX}/candidates`) return sendJson(res, 200, { candidates: getRuntimeStatus().candidates });
      if (req.method === 'GET' && url.pathname === `${CONTROL_PREFIX}/pending`) return sendJson(res, 200, { pending: pairingManager.listPending() });
      if (req.method === 'GET' && url.pathname === `${CONTROL_PREFIX}/peers`) return sendJson(res, 200, { peers: trustStore.list().map(({ tlsCertificate, ...peer }) => peer) });
      const body = req.method === 'POST' ? await readJson(req) : {};
      if (req.method === 'POST' && url.pathname === `${CONTROL_PREFIX}/invite`) {
        if (typeof body.endpoint !== 'string') return sendJson(res, 400, { error: 'endpoint_required' });
        const created = pairingManager.createInvite({ ttlMs: body.ttlMs, endpoint: body.endpoint });
        return sendJson(res, 200, { code: encodeInviteBundle(created.invite, created.secret), expiresAt: created.invite.expiresAt });
      }
      if (req.method === 'POST' && url.pathname === `${CONTROL_PREFIX}/approve`) {
        const peer = pairingManager.approve(body.pendingId, { label: body.label || null });
        const { tlsCertificate, ...safePeer } = peer;
        return sendJson(res, 200, { ok: true, peer: safePeer });
      }
      if (req.method === 'POST' && url.pathname === `${CONTROL_PREFIX}/trust`) {
        const peer = trustStore.trust(body.peer);
        const { tlsCertificate, ...safePeer } = peer;
        return sendJson(res, 200, { ok: true, peer: safePeer });
      }
      if (req.method === 'POST' && url.pathname === `${CONTROL_PREFIX}/deny`) return sendJson(res, pairingManager.deny(body.pendingId) ? 200 : 404, { ok: pairingManager.status(body.pendingId).status === 'denied' });
      if (req.method === 'POST' && url.pathname === `${CONTROL_PREFIX}/revoke`) {
        const revoked = trustStore.revoke(body.deviceId);
        if (revoked) await federation.forgetPeer(body.deviceId);
        return sendJson(res, revoked ? 200 : 404, { ok: revoked });
      }
      if (req.method === 'POST' && url.pathname === `${CONTROL_PREFIX}/pair`) {
        const result = await pairCandidate(body);
        return sendJson(res, 200, result);
      }
      if (req.method === 'POST' && url.pathname === `${CONTROL_PREFIX}/exit`) {
        sendJson(res, 200, { ok: true });
        process.nextTick(() => process.emit('SIGTERM'));
        return;
      }
      return sendJson(res, 404, { error: 'not_found' });
    } catch (error) {
      if (!res.headersSent) sendJson(res, Number(error?.statusCode) || 400, { error: error.message || 'peer_control_error' });
      else res.destroy();
    }
  });
}

// How long a start waits for a membership provider before `auto` settles on manual.
const MEMBERSHIP_START_ATTEMPTS = 3;
const MEMBER_DIAL_RETRY_MS = 60_000;
// Binding and hellos that keep far sides' bindings of this device fresh.
const MEMBER_ROUND_MS = 15_000;

// An overlay with no change signal is polled for discovery this often.
const OVERLAY_DISCOVERY_MS = 30_000;

/**
 * How discovery reads an overlay's device list. tunlion is read the way its
 * membership is: through the tunlion client (read socket first, never sudo as
 * root), when its membership files change, and otherwise every
 * TUNLION_REFRESH_MS. Other overlays run their CLI (runCommand null: the
 * caller's runner) every OVERLAY_DISCOVERY_MS.
 */
export function overlayDiscoverySource(provider, { tunlionClient = null, watchTunlion = watchTunlionMembership } = {}) {
  if (provider === 'tunlion') {
    const client = tunlionClient || new TunlionClient();
    return {
      intervalMs: TUNLION_REFRESH_MS,
      runCommand: async () => JSON.stringify(await client.devices()),
      watch: (onChange) => (client.configDir ? watchTunlion(client.configDir, onChange) : null),
    };
  }
  return { intervalMs: OVERLAY_DISCOVERY_MS, runCommand: null, watch: null };
}

/**
 * The membership providers to try for an overlay choice, in order. Only
 * overlays that can say soundly who sent a connection have one; netbird,
 * zerotier and static lists have none (their peers need manual approval).
 */
export function membershipCandidates(overlayChoice, { restrict = '', tunlionClient = null, tailscaleClient = null } = {}) {
  const tunlion = () => new TunlionMembership({ client: tunlionClient || new TunlionClient() });
  const tailscale = () => new TailscaleMembership({ client: tailscaleClient || new TailscaleClient(), restrict });
  if (overlayChoice === 'tunlion') return [tunlion()];
  if (overlayChoice === 'tailscale') return [tailscale()];
  if (overlayChoice === 'auto' || !overlayChoice) return [tunlion(), tailscale()].filter((provider) => provider.available());
  return [];
}

export async function startPeerRuntime({
  stateDir,
  host = null,
  port = null,
  controlHost = '127.0.0.1',
  controlPort = 0,
  mdns = true,
  mdnsStarter = startXatsMdns,
  federationEnabled = true,
  daemonPort = null,
  daemonToken = process.env.CROSS_AGENT_TEAMS_MCP_TOKEN,
  onLog = (message) => console.log(`[xats-peer] ${message}`),
  federationSyncIntervalMs = undefined,
  trustMode = null,
  membershipProvider = null,
  memberRoundMs = MEMBER_ROUND_MS,
  memberResolve = undefined,
  memberDialPorts = null,
  tunlionClient = null,
  tailscaleClient = null,
  fallback = undefined,
} = {}) {
  if (!stateDir) throw new TypeError('peer_state_dir_required');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(stateDir, 0o700); } catch { /* best effort */ }
  const identity = loadOrCreateDeviceIdentity(path.join(stateDir, 'identity.json'));
  const tlsIdentity = await loadOrCreatePeerTlsIdentity(path.join(stateDir, 'tls-identity.json'), { deviceId: identity.deviceId });
  const peerConfig = loadPeerConfig(stateDir);

  // Trust: the overlay's membership (one provider per overlay) when the policy
  // allows it and a provider answers; else manual pairing.
  let membership = membershipProvider;
  let mode = trustMode;
  const policy = trustMode || peerConfig.autoApprove;
  const wantsOverlay = policy === 'overlay-members' || policy === 'auto';
  if (wantsOverlay) {
    const providers = membership ? [membership] : membershipCandidates(effectiveOverlay(process.env, peerConfig), { restrict: peerConfig.overlayRestrict, tunlionClient, tailscaleClient });
    let answered = null;
    for (let attempt = 0; !answered && providers.length && attempt < MEMBERSHIP_START_ATTEMPTS; attempt++) {
      for (const provider of providers) {
        try { await provider.refresh(); answered = provider; break; }
        catch (error) { onLog(`${provider.name} membership did not answer (${error.message})`); }
      }
      if (!answered && attempt + 1 < MEMBERSHIP_START_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    // An explicit overlay-members policy keeps its provider and fails closed
    // until it answers; `auto` settles on manual when none does.
    // No answer now, but members were bound through this overlay before: keep
    // them (served from the last answer, over the fallback path) instead of
    // dropping to manual while the overlay is down. Nothing new is bound until
    // the overlay answers, and a fresh answer still removes departed members.
    const remembered = answered ? null : providers.find((provider) => {
      try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'overlay-bindings.json'), 'utf8'))?.provider === provider.name; }
      catch { return false; }
    });
    if (remembered) onLog(`${remembered.name} is not answering; keeping members bound under its last answer`);
    membership = answered || remembered || (policy === 'overlay-members' ? providers[0] || null : null);
    mode = effectiveTrustMode(policy, { providerAnswers: Boolean(answered || remembered) });
    if (mode === 'overlay-members' && !membership) mode = 'manual';
  } else {
    mode = 'manual';
  }
  const overlayTrust = mode === 'overlay-members';
  const trustStore = overlayTrust ? new OverlayTrustStore({ membership, file: path.join(stateDir, 'overlay-bindings.json') }) : new PeerTrustStore(path.join(stateDir, 'peers.json'));
  if (overlayTrust) onLog(`trust: ${membership.name} members (pairing and peers.json are not used)`);
  const pairingManager = new PeerPairingManager({ identity, tlsIdentity, trustStore });
  const actualDaemonPort = resolveDaemonPort(stateDir, daemonPort);
  const federation = new PeerFederation({ identity, trustStore, stateDir, daemonPort: actualDaemonPort, daemonToken, onLog, syncIntervalMs: federationSyncIntervalMs });
  const requestedPeerPort = persistedPeerPort(stateDir, port);

  // With overlay trust, listen on this device's overlay address only, so the port is
  // not reachable from any other network.
  const overlayAddress = overlayTrust ? membership.self()?.address || null : null;
  const listenHost = host ?? overlayAddress ?? '::';
  const memberHello = overlayTrust ? async ({ info, endpoint }, { remoteAddress }) => {
    const member = await membership.identify(remoteAddress);
    if (!member) return { statusCode: 403, error: 'not_an_overlay_member' };
    let peerPort = 9110;
    try {
      const parsed = new URL(endpoint);
      const value = Number(parsed.port);
      if (parsed.protocol === 'https:' && Number.isInteger(value) && value > 0 && value <= 65535) peerPort = value;
    } catch { /* default port */ }
    try {
      const replaced = trustStore.bind({
        deviceId: info.device_id,
        publicKey: info.public_key,
        tlsCertificate: info.tls_certificate,
        tlsFingerprint: info.tls_fingerprint,
        // The endpoint is the member's own address, whatever the hello says.
        endpoint: endpointForAddress(member.address, peerPort),
      }, member.id);
      if (replaced) await federation.forgetPeer(replaced);
      return { statusCode: 200, ok: true, device: membership.self()?.label || null };
    } catch (error) {
      return { statusCode: 409, error: error.message };
    }
  } : null;
  let listener;
  try {
    listener = await choosePeerListener({ identity, tlsIdentity, trustStore, pairingManager, federation, host: listenHost, port: requestedPeerPort, memberHello, getEndpoints: () => advertisedFallbacks() });
  } catch (error) {
    if (host !== null || listenHost === '::' || error.code !== 'EADDRNOTAVAIL') throw error;
    onLog(`overlay address ${listenHost} is not on this host (${error.code}); listening on all interfaces`);
    listener = await choosePeerListener({ identity, tlsIdentity, trustStore, pairingManager, federation, host: '::', port: requestedPeerPort, memberHello, getEndpoints: () => advertisedFallbacks() });
  }
  const boundToOverlay = Boolean(overlayAddress) && canonicalIp(listener.address.address) === overlayAddress;

  // Fallback path (independent of the overlay): when the main listener is bound
  // to the overlay address only, a second listener serves already-trusted peers
  // on the other interfaces. It never pairs or binds anyone: a peer must already
  // be trusted (pinned, or bound through the overlay) to use it.
  let fallbackListener = null;
  if (fallback !== false && listener.address.address !== '::' && listener.address.address !== '0.0.0.0') {
    const fallbackHost = fallback?.host ?? '::';
    const ports = fallback?.port !== undefined ? [fallback.port] : Array.from({ length: 5 }, (_, i) => listener.port + 1 + i);
    const pinnedOnly = { get: (deviceId) => trustStore.get(deviceId), list: () => trustStore.list() };
    try {
      fallbackListener = await choosePeerListener({ identity, tlsIdentity, trustStore: pinnedOnly, pairingManager, federation, host: fallbackHost, port: null, portSet: ports, pairing: false, getEndpoints: () => advertisedFallbacks() });
      onLog(`fallback peer listener on [${fallbackListener.address.address}]:${fallbackListener.port} (trusted peers only)`);
    } catch (error) {
      onLog(`no fallback listener (${error.code || error.message}); peers can still use the reverse path`);
    }
  }
  const fallbackPort = fallbackListener ? fallbackListener.port : listener.port;
  function advertisedFallbacks() {
    if (Array.isArray(fallback?.advertise)) return fallback.advertise;
    return getPeerEndpointOptions(fallbackPort)
      .filter((entry) => !/^(docker|br-|veth|virbr|tunlion|tailscale|utun|wg|zt|nb-)/.test(entry.interface))
      .map((entry) => entry.url);
  }
  if (overlayTrust && boundToOverlay) trustStore.localAddress = overlayAddress;
  atomicPrivateWrite(path.join(stateDir, 'peer-port'), `${listener.port}\n`);
  const candidates = new Map();
  let discovery = null;
  let meshDiscovery = null;
  let discoveryError = null;
  const acceptCandidate = (candidate, source) => {
    const key = `${candidate.deviceId}|${candidate.endpoint.host}|${candidate.endpoint.port}`;
    candidates.set(key, { ...candidate, source });
    onLog(`discovered ${source} candidate ${candidate.deviceId} at ${candidate.endpoint.host}:${candidate.endpoint.port}`);
  };
  const dropCandidate = (candidate) => candidates.delete(`${candidate.deviceId}|${candidate.endpoint.host}|${candidate.endpoint.port}`);

  // With overlay trust, the candidates are exactly the overlay's members;
  // each is bound by dialling its overlay address (or by its hello), and
  // removed members are cut off at the next membership read.
  let memberTimer = null;
  let membershipWatch = null;
  let memberClosed = false;
  const dialState = new Map();
  const ownEndpoint = () => (boundToOverlay ? endpointForAddress(overlayAddress, listener.port) : getPeerEndpointOptions(listener.port)[0]?.url) || null;
  const sendHello = async (record) => {
    const endpoint = ownEndpoint();
    const response = await requestPeer({
      peer: record,
      identity,
      method: 'POST',
      path: `${PEER_API_PREFIX}/overlay/hello`,
      body: { info: signedPeerInfo(identity, tlsIdentity), endpoint },
      timeoutMs: 5000,
      localAddress: trustStore.localAddress,
    });
    if (response.status !== 200 || response.body?.ok !== true) throw new Error(response.body?.error || `hello_http_${response.status}`);
  };
  const bindMember = async (member) => {
    const state = dialState.get(member.id) || { nextAt: 0, dialled: false };
    if (state.nextAt > Date.now()) return;
    const bound = trustStore.boundDeviceFor(member.id);
    const known = bound ? trustStore.get(bound) : null;
    if (known && state.dialled) {
      // Already bound by dialling: keep the far side's binding of us fresh (it
      // may have restarted, and it may not be able to dial us).
      try { await sendHello(known); }
      catch (error) {
        // A bridge without overlay trust answers not_found; it trusts us by its
        // own pairing, so there is nothing to retry or report each round.
        if (error.message === 'not_found') return;
        dialState.set(member.id, { ...state, dialled: false });
        onLog(`${membership.name} member ${member.label || String(member.id).slice(0, 20)}: hello failed (${error.message})`);
      }
      return;
    }
    const dialHost = await dialHostForMember(member, memberResolve ? { resolve: memberResolve } : undefined);
    let knownPort = null;
    try { knownPort = known ? Number(new URL(known.endpoint).port) : null; } catch { /* none */ }
    const ports = [...new Set([knownPort, ...(memberDialPorts || [listener.port, DEFAULT_PEER_PORTS[0]])].filter((value) => Number.isInteger(value) && value > 0))];
    for (const candidatePort of ports) {
      const url = endpointForAddress(dialHost, candidatePort);
      try {
        const info = await readPeerInfo(url, { timeoutMs: 4000, localAddress: trustStore.localAddress });
        if (info.device_id === identity.deviceId) return;
        const record = peerRecordFromInfo(info, url);
        const replaced = trustStore.bind(record, member.id);
        if (replaced) await federation.forgetPeer(replaced);
        dialState.set(member.id, { nextAt: 0, dialled: true });
        if (!known || known.deviceId !== record.deviceId) onLog(`${membership.name} member ${member.label || String(member.id).slice(0, 20)} bound at ${url}`);
        try { await sendHello(trustStore.get(record.deviceId)); }
        catch (error) { if (error.message !== 'not_found') onLog(`${membership.name} member ${member.label || String(member.id).slice(0, 20)}: hello failed (${error.message})`); }
        return;
      } catch { /* next port */ }
    }
    // Not reachable from here: it can still reach this side and say hello.
    dialState.set(member.id, { nextAt: Date.now() + MEMBER_DIAL_RETRY_MS, dialled: false });
  };
  // Membership is read when the overlay signals a change, when a member's end
  // time comes, and otherwise every provider.refreshMs (tunlion: 5 min, with a
  // change signal; tailscale: 15 s, without one). Binding and the hellos that
  // keep far sides' bindings fresh run on their own timer and read nothing.
  const readMembership = async () => {
    try { await membership.refresh(); }
    catch (error) { onLog(`${membership.name} membership not read (${error.message}); its members are untrusted until it answers`); }
    for (const deviceId of trustStore.reconcile()) {
      onLog(`peer ${deviceId} is no longer an overlay member; trust removed`);
      await federation.forgetPeer(deviceId);
    }
  };
  let membershipReading = null;
  let membershipAgain = false;
  let membershipTimer = null;
  const scheduleMembershipRead = () => {
    if (membershipTimer) clearTimeout(membershipTimer);
    if (memberClosed) return;
    membershipTimer = setTimeout(() => void refreshMembership().then(() => runMemberRound()), Math.max(0, membership.nextRefreshAt() - Date.now()));
    membershipTimer.unref?.();
  };
  // One read at a time; a signal that arrives during a read may describe a
  // change the read started too early to see, so it is read once more.
  const refreshMembership = () => {
    if (membershipReading) { membershipAgain = true; return membershipReading; }
    membershipReading = (async () => {
      do { membershipAgain = false; await readMembership(); } while (membershipAgain && !memberClosed);
    })().finally(() => { membershipReading = null; scheduleMembershipRead(); });
    return membershipReading;
  };
  const bindMembers = async () => {
    for (const member of membership.members()) {
      if (memberClosed) return;
      try { await bindMember(member); } catch (error) { onLog(`${membership.name} member ${member.label || String(member.id).slice(0, 20)}: ${error.message}`); }
    }
  };
  let memberRunning = null;
  const runMemberRound = () => {
    if (!memberRunning) memberRunning = bindMembers().finally(() => { memberRunning = null; });
    return memberRunning;
  };
  if (overlayTrust) {
    membershipWatch = membership.watch(() => {
      membership.invalidate();
      void refreshMembership().then(() => runMemberRound());
    }, { onError: (error) => onLog(`${membership.name} change signal lost (${error.message}); membership is re-read every ${Math.round(membership.refreshMs / 1000)} s`) });
    onLog(`${membership.name} membership: ${membershipWatch ? 'read on change' : 'no change signal'}, else every ${Math.round(membership.refreshMs / 1000)} s`);
    scheduleMembershipRead();
    memberTimer = setInterval(() => void runMemberRound(), memberRoundMs);
    memberTimer.unref?.();
  }

  // Overlay discovery, opt-in: any overlay (tunlion, tailscale, netbird, or a
  // static host list) replaces mDNS across the network. The overlay only says
  // who exists and what to dial; candidates still need explicit approval.
  const overlayChoice = overlayTrust ? 'off' : effectiveOverlay(process.env, peerConfig);
  if (overlayChoice !== 'off') {
    try {
      // The saved setting (or an env override) picks the provider; `auto` keeps
      // the old behaviour of taking the first overlay CLI found.
      const provider = overlayChoice && overlayChoice !== 'auto'
        ? overlayChoice
        : detectProvider({ which: (cmd) => whichInPath(cmd, process.env), env: process.env });
      if (!provider) {
        onLog('overlay discovery: no overlay CLI found (set XATS_OVERLAY or XATS_OVERLAY_PEERS)');
      } else {
        const { execFile } = await import('node:child_process');
        const command = providerCommand(provider);
        const source = overlayDiscoverySource(provider, { tunlionClient });
        // The same failure on every scan is reported once, until it changes.
        let lastDiscoveryError = null;
        meshDiscovery = attachXatsOverlay({
          provider,
          port: listener.port,
          intervalMs: source.intervalMs,
          watch: source.watch,
          runCommand: source.runCommand || (async ([cmd, args]) => new Promise((resolve, reject) => {
            // Service managers give us a minimal PATH; find the overlay CLI anyway.
            const binary = resolveOverlayBinary(cmd, process.env) || cmd;
            execFile(binary, args, { timeout: 10_000 }, (error, stdout) => {
              if (error) reject(error);
              else resolve(String(stdout));
            });
          })),
          onCandidate: (candidate) => { lastDiscoveryError = null; acceptCandidate(candidate, provider); },
          onLost: dropCandidate,
          onError: (error) => {
            const message = error?.message || String(error);
            if (message === lastDiscoveryError) return;
            lastDiscoveryError = message;
            onLog(`overlay discovery (${provider}): ${message}`);
          },
        });
        onLog(`overlay discovery active via ${provider} on :${listener.port}${command ? '' : ' (static list)'}`);
      }
    } catch (error) {
      onLog(`overlay discovery unavailable; invite pairing still works (${error.message})`);
    }
  }

  if (mdns && !overlayTrust) {
    try {
      discovery = await mdnsStarter({
        deviceId: identity.deviceId,
        port: listener.port,
        onCandidate: (candidate) => acceptCandidate(candidate, 'mdns'),
        onLost: dropCandidate,
        onError: (error) => {
          discoveryError = error?.message || String(error);
          onLog(`mDNS unavailable: ${discoveryError}`);
        },
      });
      onLog(`mDNS peer discovery active on :${listener.port}`);
    } catch (error) {
      onLog(`mDNS unavailable; invite pairing still works (${error.message})`);
    }
  }

  const token = loadControlToken(path.join(stateDir, 'control-token'));
  const pairCandidate = async ({ deviceId, label = null, endpoint = null } = {}) => {
    if (typeof deviceId !== 'string' || !/^[a-f0-9]{32}$/.test(deviceId)) throw new Error('device_id_required');
    const currentCandidates = [...candidates.values()];
    const localEndpoints = getPeerEndpointOptions(listener.port);
    return pairDiscovered({
      candidates: currentCandidates,
      trustStore,
      identity,
      tlsIdentity,
      endpoint: endpoint || localEndpoints[0]?.url,
      deviceId,
      label,
    });
  };
  const getRuntimeStatus = () => ({
    ok: true,
    deviceId: identity.deviceId,
    peerPort: listener.port,
    controlPort: null,
    endpoints: getPeerEndpointOptions(listener.port),
    mdns: Boolean(discovery) && !discoveryError,
    mdnsError: discoveryError,
    candidates: overlayTrust
      ? membership.members().map((member) => ({ deviceId: member.label || String(member.id).slice(0, 20), endpoint: { host: member.address, port: listener.port }, source: membership.name, online: member.online }))
      : [...candidates.values()],
    trust: overlayTrust ? { mode, listen: listener.address.address, membership: membership.status(), staleSince: trustStore.staleSince(), staleBindingMaxMs: STALE_BINDING_MAX_MS } : { mode },
    fallback: { listen: fallbackListener ? `[${fallbackListener.address.address}]:${fallbackListener.port}` : null, advertised: advertisedFallbacks() },
    pending: pairingManager.listPending(),
    peers: trustStore.list().map(({ tlsCertificate, ...peer }) => peer),
    daemonPort: actualDaemonPort,
    federation: federation.status(),
  });
  const controlServer = createControlServer({ token, pairingManager, trustStore, identity, federation, getRuntimeStatus, pairCandidate });
  await new Promise((resolve, reject) => {
    controlServer.once('error', reject);
    controlServer.listen(controlPort, controlHost, resolve);
  });
  const actualControlPort = controlServer.address().port;
  atomicPrivateWrite(path.join(stateDir, 'control-port'), `${actualControlPort}\n`);
  onLog(`secure peer listener on [${listener.address.address}]:${listener.port}; local control at 127.0.0.1:${actualControlPort}`);
  if (overlayTrust) await runMemberRound();
  if (federationEnabled) federation.start();

  let closed = false;
  return {
    identity,
    tlsIdentity,
    trustStore,
    pairingManager,
    peerPort: listener.port,
    fallbackPort: fallbackListener ? fallbackListener.port : null,
    controlPort: actualControlPort,
    controlToken: token,
    candidates,
    federation,
    membership,
    trustMode: mode,
    // Tests: take the overlay path away (as when the overlay interface goes down).
    closeOverlayListenerForTest: async () => { await listener.service.close(); },
    // One full round, as the timers would run it: read membership, then bind.
    memberRound: async () => { await refreshMembership(); await runMemberRound(); },
    status: getRuntimeStatus,
    close: async () => {
      if (closed) return;
      closed = true;
      memberClosed = true;
      if (memberTimer) clearInterval(memberTimer);
      if (membershipTimer) clearTimeout(membershipTimer);
      membershipWatch?.close();
      if (membershipReading) await membershipReading.catch(() => {});
      if (memberRunning) await memberRunning.catch(() => {});
      if (discovery) await discovery.close();
      if (meshDiscovery) meshDiscovery.stop();
      await federation.close();
      await new Promise((resolve) => controlServer.close(() => resolve()));
      await listener.service.close().catch(() => {});
      if (fallbackListener) await fallbackListener.service.close();
      const controlPortPath = path.join(stateDir, 'control-port');
      try {
        if (Number(fs.readFileSync(controlPortPath, 'utf8').trim()) === actualControlPort) fs.rmSync(controlPortPath, { force: true });
      } catch { /* stale or already removed */ }
    },
  };
}

export async function callPeerControl({ stateDir, method = 'GET', endpoint, body = null } = {}) {
  const port = Number(fs.readFileSync(path.join(stateDir, 'control-port'), 'utf8').trim());
  const token = fs.readFileSync(path.join(stateDir, 'control-token'), 'utf8').trim();
  const raw = body == null ? null : Buffer.from(JSON.stringify(body));
  const url = `http://127.0.0.1:${port}${CONTROL_PREFIX}${endpoint}`;
  return new Promise((resolve, reject) => {
    const req = http.request(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(raw ? { 'content-type': 'application/json', 'content-length': raw.length } : {}),
      },
      timeout: 15 * 60_000,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (res.statusCode >= 400) reject(new Error(data.error || `peer_control_http_${res.statusCode}`));
          else resolve(data);
        } catch (error) { reject(error); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('peer_control_timeout')));
    req.on('error', reject);
    if (raw) req.write(raw);
    req.end();
  });
}
