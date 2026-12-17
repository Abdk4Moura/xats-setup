// peer-config.mjs — one settings file for the peer runtime, shared by the
// runtime, the CLI, and the agent-facing /xats command.
//
// Trust policies the runtime enforces:
//   auto             overlay-members when a membership provider answers here
//                    (tunlion, tailscale), else manual
//   overlay-members  a peer is trusted iff the overlay says it is a device of
//                    this network, and the connection proves it is that device
//                    (see overlay-trust.mjs); `overlayRestrict` narrows tailscale
//                    to `same-user` or a `tag:<name>`
//   manual           explicit pairing and approval (overlays without a sound
//                    membership answer: netbird, zerotier, static, none)
// `shared` and `open` are saved settings only (they behave as manual) until the
// runtime actually enforces them. Keep this comment aligned with docs/SECURITY.md.
import fs from 'node:fs';
import path from 'node:path';

export const PEER_POLICIES = ['auto', 'overlay-members', 'manual', 'shared', 'open'];
// What an unknown or corrupt value falls back to: never something permissive.
export const DEFAULT_POLICY = 'manual';
// What a machine with no saved choice uses.
export const INITIAL_POLICY = 'auto';

const CONFIG_FILE = 'config.json';
const MAX_PEERS = 64;

function configPath(stateDir) {
  return path.join(stateDir, CONFIG_FILE);
}

export function defaultPeerConfig() {
  return {
    version: 1,
    overlay: 'auto',
    overlayPeers: [],
    trustedOverlays: [],
    autoApprove: INITIAL_POLICY,
    overlayRestrict: '',
    port: null,
  };
}

/** Validate and normalise an arbitrary object into a usable config. */
export function normalizePeerConfig(raw) {
  const base = defaultPeerConfig();
  if (!raw || typeof raw !== 'object') return base;

  const overlay = typeof raw.overlay === 'string' && raw.overlay.trim() ? raw.overlay.trim() : base.overlay;
  const autoApprove = raw.autoApprove === undefined ? base.autoApprove : PEER_POLICIES.includes(raw.autoApprove) ? raw.autoApprove : DEFAULT_POLICY;
  const overlayPeers = Array.isArray(raw.overlayPeers)
    ? raw.overlayPeers
        .filter((entry) => typeof entry === 'string' && entry.trim())
        .slice(0, MAX_PEERS)
        .map((entry) => entry.trim())
    : [];
  const trustedOverlays = Array.isArray(raw.trustedOverlays)
    ? raw.trustedOverlays
        .filter((entry) => typeof entry === 'string' && entry.trim())
        .slice(0, MAX_PEERS)
        .map((entry) => entry.trim())
    : [];
  const port = Number.isInteger(raw.port) && raw.port > 0 && raw.port <= 65535 ? raw.port : null;

  const overlayRestrict = raw.overlayRestrict === 'same-user' || (typeof raw.overlayRestrict === 'string' && /^tag:[A-Za-z0-9_-]{1,64}$/.test(raw.overlayRestrict)) ? raw.overlayRestrict : '';

  return { version: 1, overlay, overlayPeers, trustedOverlays, autoApprove, overlayRestrict, port };
}

export function loadPeerConfig(stateDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath(stateDir), 'utf8'));
    return normalizePeerConfig(raw);
  } catch {
    // A missing or corrupt file must never stop the listener from starting.
    return defaultPeerConfig();
  }
}

export function savePeerConfig(stateDir, next) {
  const normalized = normalizePeerConfig(next);
  fs.mkdirSync(stateDir, { recursive: true });
  const file = configPath(stateDir);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
  return normalized;
}

/** Set one dotted key (`policy.autoApprove`, `overlay`, `port`). */
export function setPeerConfigValue(stateDir, key, value) {
  const current = loadPeerConfig(stateDir);
  const next = { ...current };
  switch (key) {
    case 'policy':
    case 'autoApprove':
    case 'policy.autoApprove':
      if (!PEER_POLICIES.includes(value)) throw new Error(`invalid policy: ${value} (use ${PEER_POLICIES.join('|')})`);
      next.autoApprove = value;
      break;
    case 'overlay':
      next.overlay = String(value);
      break;
    case 'trustedOverlays':
      next.trustedOverlays = String(value)
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);
      break;
    case 'overlayPeers':
      next.overlayPeers = String(value)
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);
      break;
    case 'overlayRestrict': {
      const restrict = String(value);
      if (restrict !== '' && restrict !== 'same-user' && !/^tag:[A-Za-z0-9_-]{1,64}$/.test(restrict)) throw new Error(`invalid overlayRestrict: ${value} (use same-user|tag:<name>|"")`);
      next.overlayRestrict = restrict;
      break;
    }
    case 'port': {
      const port = Number.parseInt(String(value), 10);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`invalid port: ${value}`);
      next.port = port;
      break;
    }
    default:
      throw new Error(`unknown setting: ${key} (policy|overlay|overlayPeers|trustedOverlays|overlayRestrict|port)`);
  }
  return savePeerConfig(stateDir, next);
}

/**
 * Precedence for the overlay provider: an explicit env var wins (a one-off run
 * should be able to override the saved default), then the config, then `auto`.
 */
export function effectiveOverlay(env, config) {
  if (env?.XATS_OVERLAY) return env.XATS_OVERLAY;
  return config?.overlay || 'auto';
}

/**
 * Policy predicate retained for tests/planned behavior. The pairing runtime
 * does not call this function today; all candidates require explicit approval.
 */
export function policyAllowsAutoApprove(policy, candidate, config = {}) {
  const level = PEER_POLICIES.includes(policy) ? policy : DEFAULT_POLICY;
  if (level === 'open') return true;
  if (level === 'shared') {
    const trusted = Array.isArray(config?.trustedOverlays) ? config.trustedOverlays : [];
    const source = candidate && typeof candidate.source === 'string' ? candidate.source : '';
    return Boolean(source) && trusted.includes(source);
  }
  return false;
}
