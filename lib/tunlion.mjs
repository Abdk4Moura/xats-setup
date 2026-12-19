// tunlion.mjs — the tunlion membership provider for overlay-members trust
// (see overlay-trust.mjs for the interface).
//
//   * Membership: a device is a member iff this machine's tunlion daemon lists it
//     as enrolled by the owner (`membership.by == "owner"`, active, not
//     ephemeral). Join-key members (CI runners, leases) are not trusted: they run
//     code nobody reviewed, and they are not the owner's devices.
//   * Address: tunlion's overlay IPv6 address is self-certifying,
//     `fdf1:1af7:c30d::/48 || SHA-256("filament/overlay-addr/v1\0" || key)[..10]`,
//     so the bridge derives it from the member key itself.
//   * Binding: tunlion installs a route to an overlay address only for the link
//     that proved the key the address hashes from (address-is-key, a signature by
//     that key, bound to the link's channel binding), and its inbound L3 gate
//     drops every packet from a link whose source is not that link's own overlay
//     address. So, over tunlion's kernel interface, a connection *to* addr(M)
//     reaches only the holder of M's device key, and a connection *from* addr(M)
//     was sent by it. The bridge binds a member's xats key by dialling addr(M)
//     and reading its signed /info, or from a hello signed with the xats key that
//     arrives from addr(M).
//   * Name: the owner-signed device name.
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { resolveOverlayBinary } from './overlay-discovery.mjs';
import { OverlayMembership, canonicalIp, deviceLabelFrom } from './overlay-trust.mjs';

export { canonicalIp };

// PROTOCOL LITERALS from tunlion (crates/filament-overlay/src/lib.rs).
const OVERLAY_PREFIX = Buffer.from([0xfd, 0xf1, 0x1a, 0xf7, 0xc3, 0x0d]);
const ADDR_DOMAIN = Buffer.from('filament/overlay-addr/v1\0', 'latin1');
const KEY_RE = /^[0-9a-f]{64}$/;

/** The overlay IPv6 address tunlion derives from a device key (hex). */
export function overlayAddressFromKey(keyHex) {
  if (typeof keyHex !== 'string' || !KEY_RE.test(keyHex)) throw new Error('invalid_tunlion_key');
  const digest = createHash('sha256').update(ADDR_DOMAIN).update(Buffer.from(keyHex, 'hex')).digest();
  const bytes = Buffer.concat([OVERLAY_PREFIX, digest.subarray(0, 10)]);
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(bytes.readUInt16BE(i).toString(16));
  return canonicalIp(groups.join(':'));
}

/**
 * The owner-signed name of a device row. tunlion shows a row as
 * `name (key xxxx xxxx)` when another known device shares the name, and as
 * `key xxxx xxxx` when the owner gave it none. Returns a xats device label or null.
 */
export function tunlionSignedName(rowName, keyHex = null) {
  if (typeof rowName !== 'string') return null;
  let name = rowName.trim();
  const suffix = name.match(/\s+\(key ([0-9a-f ]+)\)$/i);
  if (suffix) {
    const digits = suffix[1].replace(/\s+/g, '').toLowerCase();
    if (keyHex && !keyHex.startsWith(digits)) return null;
    name = name.slice(0, suffix.index);
  }
  if (/^key [0-9a-f]{4} [0-9a-f]{4}$/i.test(name)) return null;
  return deviceLabelFrom(name);
}

/** The mesh label (`3n4j7hk24h`) from a row's `mesh` host, if any. */
function meshLabel(mesh) {
  if (typeof mesh !== 'string') return null;
  const dot = mesh.lastIndexOf('.');
  const label = dot >= 0 ? mesh.slice(dot + 1) : '';
  return /^[a-z0-9-]{1,63}$/i.test(label) ? label.toLowerCase() : null;
}

/** A tunlion time (unix seconds, or an ISO string) in ms, or null. */
function tunlionTimeMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value * 1000;
  if (typeof value === 'string' && value) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * When a row stops being active by time alone: its certificate or its access
 * ends. tunlion's `state` turns from active at that moment without writing any
 * store, so no change signal reports it; the membership answer carries it.
 */
function rowEndsAt(row) {
  const ends = [tunlionTimeMs(row.certExpires), tunlionTimeMs(row.accessUntil)].filter((ms) => ms !== null);
  return ends.length ? Math.min(...ends) : null;
}

/**
 * Parse `tunlion devices --json` into the owner's members.
 * Returns { members, others } where others carries why a row is not a member.
 */
export function parseTunlionMembers(payload) {
  const rows = payload?.data?.devices ?? payload?.devices;
  if (payload?.ok !== true || !Array.isArray(rows)) throw new Error('tunlion_devices_unavailable');
  const members = [];
  const others = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const key = typeof row.key === 'string' ? row.key.toLowerCase() : null;
    const why = !key || !KEY_RE.test(key) ? 'no_key'
      : row.membership?.by !== 'owner' ? 'not_owner_enrolled'
        : row.ephemeral === true ? 'ephemeral'
          : row.state !== 'active' ? `state_${String(row.state)}`
            : null;
    if (why) { others.push({ name: typeof row.name === 'string' ? row.name : null, reason: why }); continue; }
    const address = overlayAddressFromKey(key);
    // tunlion's own address for the row must be the one the key derives; a
    // disagreement means this is not a row to bind anything to.
    if (row.address && canonicalIp(row.address) !== address) {
      others.push({ name: row.name, reason: 'address_mismatch' });
      continue;
    }
    const label = tunlionSignedName(row.name, key);
    const zone = meshLabel(row.mesh);
    members.push({
      id: key,
      key,
      keyName: typeof row.keyName === 'string' ? row.keyName : key.slice(0, 20),
      name: typeof row.name === 'string' ? row.name : null,
      label,
      address,
      host: label && zone ? `${label}.${zone}` : null,
      online: row.online === true,
      endsAt: rowEndsAt(row),
    });
  }
  return { members, others };
}

/** Parse `tunlion addr --json` (this device). */
export function parseTunlionSelf(payload) {
  if (payload?.ok !== true) throw new Error('tunlion_addr_unavailable');
  if (payload?.l3?.mode === 'none') throw new Error('tunlion_daemon_not_running');
  const address = canonicalIp(payload.overlayV6);
  if (!address) throw new Error('tunlion_addr_unavailable');
  return { name: typeof payload.name === 'string' ? payload.name : null, label: tunlionSignedName(payload.name), address, l3: payload.l3 || null };
}

function defaultExec(binary, args, { timeoutMs }) {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      // tunlion prints its JSON error envelope on stdout with a nonzero exit.
      const text = String(stdout || '');
      if (text.trim().startsWith('{')) resolve(text);
      else reject(error || new Error('tunlion_no_output'));
    });
  });
}

/**
 * tunlion's config directory, by tunlion's own rule (cli/src/platform/mod.rs
 * Paths::config_dir): TUNLION_CONFIG_DIR, else the platform config dir of
 * directories::ProjectDirs("", "", "tunlion").
 */
export function tunlionConfigDir({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  if (env.TUNLION_CONFIG_DIR) return env.TUNLION_CONFIG_DIR;
  if (platform === 'win32') return path.win32.join(env.APPDATA || path.win32.join(home, 'AppData', 'Roaming'), 'tunlion', 'config');
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Application Support', 'tunlion');
  const xdg = env.XDG_CONFIG_HOME;
  return path.posix.join(xdg && path.posix.isAbsolute(xdg) ? xdg : path.posix.join(home, '.config'), 'tunlion');
}

/** The system service's read socket (tunlion's SYSTEM_READ_SOCKET, in its RUNTIME_DIRECTORY). */
export const TUNLION_SYSTEM_READ_SOCKET = '/run/tunlion/read.sock';

/**
 * Ask a tunlion read socket for a read verb. The socket answers only read
 * verbs, to any local account, without the daemon loop: one JSON line each
 * way, `{ op: "read", verb }` in, `{ ok, value }` out, where value is the
 * document the CLI prints for the verb.
 */
function defaultReadSocket(socketPath, verb, { timeoutMs }) {
  return new Promise((resolve, reject) => {
    let text = '';
    const socket = net.connect(socketPath);
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error('tunlion_read_socket_timeout')));
    socket.on('connect', () => socket.write(`${JSON.stringify({ op: 'read', verb })}\n`));
    socket.on('data', (chunk) => {
      text += chunk;
      if (text.length > 32 * 1024 * 1024) socket.destroy(new Error('tunlion_read_socket_overflow'));
    });
    socket.on('error', reject);
    socket.on('end', () => {
      try {
        const reply = JSON.parse(text);
        if (reply?.ok === true) resolve(reply.value);
        else reject(new Error(typeof reply?.error === 'string' ? reply.error : 'tunlion_read_refused'));
      } catch (error) { reject(error); }
    });
  });
}

/**
 * A tunlion binary that is safe to run as root: owned by root and writable by
 * nobody else. A binary this user can replace must never run under sudo.
 */
export function rootOwnedBinary(candidates, stat = (file) => fs.statSync(file)) {
  if (process.platform === 'win32') return null;
  for (const file of candidates) {
    if (typeof file !== 'string' || !file.startsWith('/')) continue;
    try {
      const info = stat(file);
      if (info.isFile() && info.uid === 0 && (info.mode & 0o022) === 0) return file;
    } catch { /* next */ }
  }
  return null;
}

/**
 * Runs read-only tunlion queries, in a fixed order: the daemon's read sockets
 * (no process, no privilege), then the CLI, then, for a user other than root
 * whose own tunlion has no identity (the mesh daemon runs as another user, as
 * on a shared build box), `sudo -n` for the same read-only verb; that needs a
 * sudoers line and never prompts. The order is the same on every call: a route
 * that answered once after an earlier one failed is not preferred afterwards.
 */
export class TunlionClient {
  constructor({
    env = process.env, exec = defaultExec, readSocket = defaultReadSocket, binary = null, timeoutMs = 10_000,
    exists = (file) => fs.existsSync(file), uid = process.getuid?.() ?? null, platform = process.platform, home = os.homedir(),
  } = {}) {
    this.env = env;
    this.exec = exec;
    this.readSocket = readSocket;
    this.timeoutMs = timeoutMs;
    this.exists = exists;
    this.uid = uid;
    this.platform = platform;
    this.configDir = tunlionConfigDir({ env, platform, home });
    this.binary = binary || env.XATS_TUNLION_BIN || resolveOverlayBinary('tunlion', env, exists);
  }

  /** The read sockets this user can try: its own daemon's, then the system service's. */
  readSockets() {
    if (this.platform === 'win32') return [];
    return [path.posix.join(this.configDir, 'read.sock'), TUNLION_SYSTEM_READ_SOCKET];
  }

  available() {
    if (this.env.XATS_TUNLION === 'off') return false;
    return Boolean(this.binary) || this.readSockets().some((file) => this.exists(file));
  }

  routes() {
    const routes = this.readSockets().filter((file) => this.exists(file)).map((file) => ({ name: 'socket', socket: file, prefix: [] }));
    if (this.binary) routes.push({ name: 'direct', binary: this.binary, prefix: [] });
    // sudo runs the binary as root; a process that already runs as root reaches
    // nothing more through it.
    const elevated = this.uid === 0 || !this.binary || this.env.XATS_TUNLION_SUDO === 'off'
      ? null
      : rootOwnedBinary([this.binary, '/usr/local/bin/tunlion', '/usr/bin/tunlion']);
    if (elevated) routes.push({ name: 'sudo', binary: 'sudo', prefix: ['-n', '--', elevated] });
    return routes;
  }

  async json(verb, accept = (payload) => payload?.ok === true) {
    if (!this.available()) throw new Error('tunlion_unavailable');
    let lastError = null;
    for (const route of this.routes()) {
      try {
        const payload = route.socket
          ? await this.readSocket(route.socket, verb, { timeoutMs: this.timeoutMs })
          : JSON.parse(await this.exec(route.binary, [...route.prefix, verb, '--json'], { timeoutMs: this.timeoutMs }));
        if (accept(payload)) return payload;
        lastError = new Error(payload?.error?.code || 'tunlion_answer_refused');
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error('tunlion_unavailable');
  }

  async devices() {
    return this.json('devices', (payload) => payload?.ok === true && Array.isArray(payload?.data?.devices));
  }

  async self() {
    return this.json('addr', (payload) => payload?.ok === true && payload?.l3?.mode !== 'none' && Boolean(payload?.overlayV6));
  }
}

/**
 * Where tunlion writes what decides membership: the signed access store
 * (`access/objects.log`, appended, or replaced on compaction) and the key
 * revocations (`revoked-keys.json`). Nothing else changes a member's key,
 * enrolment, name or standing; time-based ends are carried by the answer.
 */
export const TUNLION_MEMBERSHIP_FILES = [['access', 'objects.log'], ['revoked-keys.json']];

/**
 * Call onChange whenever a file that decides membership is created, written,
 * replaced or removed. Watches the directories (a replaced file keeps its
 * name, not its inode). Returns { close } or null when either directory cannot
 * be watched (another account's tunlion, no access store yet): then the slow
 * poll is the only signal.
 */
export function watchTunlionMembership(configDir, onChange, { watch = fs.watch, onError = () => {} } = {}) {
  const byDir = new Map();
  for (const parts of TUNLION_MEMBERSHIP_FILES) {
    const dir = path.join(configDir, ...parts.slice(0, -1));
    if (!byDir.has(dir)) byDir.set(dir, new Set());
    byDir.get(dir).add(parts.at(-1));
  }
  const watchers = [];
  const close = () => { for (const watcher of watchers.splice(0)) { try { watcher.close(); } catch { /* closed */ } } };
  try {
    for (const [dir, names] of byDir) {
      const watcher = watch(dir, { persistent: false }, (_event, file) => {
        // No name (some platforms) cannot be ruled out, so it counts.
        if (!file || names.has(String(file))) onChange();
      });
      watcher.on?.('error', (error) => { close(); onError(error); });
      watchers.push(watcher);
    }
  } catch {
    close();
    return null;
  }
  return { close };
}

/** How often tunlion membership is re-read with no change signal, at most. */
export const TUNLION_REFRESH_MS = 5 * 60_000;

/** tunlion membership: the owner's enrolled devices, read from the local daemon. */
export class TunlionMembership extends OverlayMembership {
  constructor({ client, watch = watchTunlionMembership, ...options } = {}) {
    super({ name: 'tunlion', refreshMs: TUNLION_REFRESH_MS, maxAgeMs: 2 * TUNLION_REFRESH_MS, ...options });
    if (!client) throw new TypeError('tunlion_client_required');
    this.client = client;
    this.watchFiles = watch;
  }

  watch(onChange, options) {
    return this.client.configDir ? this.watchFiles(this.client.configDir, onChange, options) : null;
  }

  available() {
    return typeof this.client.available === 'function' ? this.client.available() : true;
  }

  async fetch() {
    const { members, others } = parseTunlionMembers(await this.client.devices());
    const self = parseTunlionSelf(await this.client.self());
    return { members, others, self };
  }
}
