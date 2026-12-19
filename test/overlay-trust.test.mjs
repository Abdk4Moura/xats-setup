// Trust from the overlay ("overlay-members"): a peer is trusted iff the
// overlay's membership provider says it is a device of this network, and the
// connection proves it is that device. The provider interface is exercised
// with a fake provider; tunlion and tailscale parsing with real CLI output
// shapes (tailscale's status and whois are stubbed: no tailnet here).
//
// The overlay is modelled on loopback: each device's "overlay address" is its
// own 127.0.0.x, and a device only ever sends from its own address, which is
// the property tunlion's L3 gate enforces on the real overlay (a link's packets
// must carry that link's key-derived source address).
import './helpers/hermetic.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { startPeerRuntime } from '../lib/peer-runtime.mjs';
import { PEER_API_PREFIX, createPeerAuthHeaders, readPeerInfo, requestPeer, signedPeerInfo } from '../lib/peer-transport.mjs';
import https from 'node:https';
import { createDeviceIdentity } from '../lib/peer-identity.mjs';
import { loadOrCreatePeerTlsIdentity } from '../lib/peer-tls.mjs';
import {
  OverlayMembership,
  OverlayTrustStore,
  canonicalIp,
  dialHostForMember,
  effectiveTrustMode,
} from '../lib/overlay-trust.mjs';
import {
  TunlionClient,
  TunlionMembership,
  overlayAddressFromKey,
  parseTunlionMembers,
  parseTunlionSelf,
  tunlionConfigDir,
  tunlionSignedName,
  watchTunlionMembership,
} from '../lib/tunlion.mjs';
import { TailscaleMembership, parseTailscaleMembers } from '../lib/tailscale.mjs';
import { defaultPeerConfig, normalizePeerConfig } from '../lib/peer-config.mjs';
import { OVERLAY_ADDRESSES, PUBLIC_ADDRESSES, LOOPBACK_TEST_ADDRESSES } from './helpers/loopback-aliases.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const daemonEntry = path.join(repoRoot, 'daemon', 'dist', 'cli.js');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------ pure parts ------------------------------ */

// Real rows from a live mesh (`tunlion devices --json`, schema 2), trimmed.
const KEY_BUILD1 = 'faa5bb4f8746192f8c246d2e201ce2ad07e475e6d30b17dc8769134e6dee14ac';
const KEY_DOVM = '3d0d9df3f6e1f3ae884ee7368b02f29f2eeb8311a1221e83f8c3746a04857f55';
const KEY_PIXEL = '915bfe2d67573ce190c0f2f4ced2cf6e1f7171bdb2e6e101e73de058601b762f';
const KEY_NONAME = '1bec8e212651f3ccd9ff4bff1fd7b7bca77e3e0d0b9d1cf94728cc3d7bf140d0';
const KEY_CI = '0c72fad6e3714ef1cbb10c8bf1dd1885dc8396411928beaa24469aac018dea78';
const DEVICES = {
  ok: true,
  schema: 2,
  verb: 'devices',
  data: {
    devices: [
      { name: 'build-1 (key faa5 bb4f)', key: KEY_BUILD1, address: 'fdf1:1af7:c30d:4739:2fe6:9e19:e915:4b10', membership: { by: 'owner' }, state: 'active', ephemeral: false, mesh: 'build-1 (key faa5 bb4f).3n4j7hk24h', online: true },
      { name: 'pixel-6a-915b (key 915b fe2d)', key: KEY_PIXEL, address: 'fdf1:1af7:c30d:1de9:8e04:cf63:4fc5:fc46', membership: { by: 'owner' }, state: 'active', ephemeral: false, mesh: 'x.3n4j7hk24h', online: false },
      { name: 'key 1bec 8e21', key: KEY_NONAME, address: 'fdf1:1af7:c30d:2f14:fa91:e251:ef1a:5ad', membership: { by: 'owner' }, state: 'active', ephemeral: false, mesh: 'key 1bec 8e21.3n4j7hk24h' },
      { name: 'ci-worker-dovm-90459', key: KEY_CI, address: 'fdf1:1af7:c30d:c4d3:190a:2dc5:ef76:8ccd', membership: { by: 'key', ephemeral: true, groups: ['ci'] }, state: 'active', ephemeral: true, tier: 'KEY' },
      { name: 'paired-only', tier: 'PAIRED', state: 'active' },
    ],
  },
};

test('the overlay address is derived from the device key exactly as tunlion derives it', () => {
  assert.equal(overlayAddressFromKey(KEY_BUILD1), 'fdf1:1af7:c30d:4739:2fe6:9e19:e915:4b10');
  assert.equal(overlayAddressFromKey(KEY_DOVM), 'fdf1:1af7:c30d:bf95:7742:2ad9:809a:f390');
  assert.equal(overlayAddressFromKey(KEY_NONAME), 'fdf1:1af7:c30d:2f14:fa91:e251:ef1a:5ad');
  assert.throws(() => overlayAddressFromKey('zz'), /invalid_tunlion_key/);
  assert.equal(canonicalIp('::ffff:127.0.0.3'), '127.0.0.3');
  assert.equal(canonicalIp('[FDF1:1AF7:C30D:0:0:0:0:1]'), 'fdf1:1af7:c30d::1');
});

test('members are the owner-enrolled, active, non-ephemeral devices, named by their signed name', () => {
  const { members, others } = parseTunlionMembers(DEVICES);
  assert.deepEqual(members.map((m) => m.key), [KEY_BUILD1, KEY_PIXEL, KEY_NONAME]);
  assert.deepEqual(members.map((m) => m.label), ['build-1', 'pixel-6a-915b', null]);
  assert.equal(members[0].host, 'build-1.3n4j7hk24h');
  assert.deepEqual(others.map((o) => o.reason).sort(), ['no_key', 'not_owner_enrolled']);
  // A row whose address is not the one its key derives is not bound to anything.
  const forged = structuredClone(DEVICES);
  forged.data.devices[0].address = 'fdf1:1af7:c30d::1';
  assert.ok(!parseTunlionMembers(forged).members.some((m) => m.key === KEY_BUILD1));
  assert.throws(() => parseTunlionMembers({ ok: false, error: { code: 'no_identity' } }), /tunlion_devices_unavailable/);
  assert.equal(tunlionSignedName('mac (key b014 e03d)', 'b014e03dd70855ce3365427b4686df352c0458f0ed20411cae07eba3343be206'), 'mac');
  assert.equal(tunlionSignedName('mac (key ffff ffff)', 'b014e03dd70855ce3365427b4686df352c0458f0ed20411cae07eba3343be206'), null);
  assert.equal(tunlionSignedName('Abdul MacBook'), 'abdul-macbook');
  assert.equal(parseTunlionSelf({ ok: true, name: 'dovm', overlayV6: 'fdf1:1af7:c30d:bf95:7742:2ad9:809a:f390', l3: { mode: 'kernel' } }).label, 'dovm');
  assert.throws(() => parseTunlionSelf({ ok: true, name: 'x', overlayV6: 'fdf1::1', l3: { mode: 'none' } }), /tunlion_daemon_not_running/);
});

test('a user whose own tunlion has no identity reads the mesh daemon through sudo -n', async () => {
  const calls = [];
  const exec = async (binary, args) => {
    calls.push([binary, ...args].join(' '));
    if (binary === 'sudo') return JSON.stringify(DEVICES);
    return JSON.stringify({ ok: false, error: { code: 'no_identity' } });
  };
  // The sudo route needs a root-owned, non-writable binary; use one every Unix has.
  const rootBin = ['/usr/bin/env', '/bin/sh'].find((file) => { try { const s = fs.statSync(file); return s.uid === 0 && (s.mode & 0o022) === 0; } catch { return false; } });
  if (!rootBin) return;
  const client = new TunlionClient({ env: { PATH: '' }, exec, binary: rootBin, uid: 1000, exists: () => false });
  const payload = await client.devices();
  assert.equal(payload.data.devices.length, 5);
  assert.deepEqual(calls, [`${rootBin} devices --json`, `sudo -n -- ${rootBin} devices --json`]);
  await client.devices();
  assert.deepEqual(calls.slice(2), [`${rootBin} devices --json`, `sudo -n -- ${rootBin} devices --json`], 'the same order every time: no route sticks');
  // A binary this user could replace never runs under sudo.
  const userBin = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xats-ub-')), 'tunlion');
  fs.writeFileSync(userBin, '#!/bin/sh\n', { mode: 0o755 });
  const unsafe = new TunlionClient({ env: { PATH: '' }, exec, binary: userBin, uid: 1000, exists: () => false });
  if (process.getuid?.() !== 0) assert.ok(!unsafe.routes().some((route) => route.prefix.includes(userBin)));
  assert.equal(new TunlionClient({ env: { XATS_TUNLION: 'off' }, binary: '/x/tunlion' }).available(), false);
});

test('a peer running as root never reads tunlion through sudo, even after a direct read fails', async () => {
  // dovm, 2026-12-19: the root peer service ran `sudo -n -- tunlion devices
  // --json` every 15 s. sudo from root reaches nothing the direct call does not;
  // one slow direct answer had made the sudo route the remembered one.
  const calls = [];
  let fail = true;
  const exec = async (binary, args) => {
    calls.push([binary, ...args].join(' '));
    if (binary !== 'sudo' && fail) { fail = false; throw new Error('timeout'); }
    return JSON.stringify(DEVICES);
  };
  const rootBin = ['/usr/bin/env', '/bin/sh'].find((file) => { try { const s = fs.statSync(file); return s.uid === 0 && (s.mode & 0o022) === 0; } catch { return false; } });
  if (!rootBin) return;
  const client = new TunlionClient({ env: { PATH: '' }, exec, binary: rootBin, uid: 0, exists: () => false });
  assert.deepEqual(client.routes().map((route) => route.name), ['direct']);
  await assert.rejects(client.devices(), /timeout/);
  await client.devices();
  assert.deepEqual(calls, [`${rootBin} devices --json`, `${rootBin} devices --json`]);
});

test('a stale membership answer trusts nobody', async () => {
  let now = 1_000;
  const membership = new TunlionMembership({ client: { devices() {}, self() {} }, now: () => now, maxAgeMs: 100 });
  membership.set({ members: parseTunlionMembers(DEVICES).members, self: { address: '127.0.0.9' } });
  assert.ok(membership.memberById(KEY_BUILD1));
  now += 101;
  assert.equal(membership.memberById(KEY_BUILD1), null);
  assert.deepEqual(membership.members(), []);
});

test('tunlion config dir follows tunlion own rule on every platform', () => {
  const home = '/home/u';
  assert.equal(tunlionConfigDir({ env: { TUNLION_CONFIG_DIR: '/srv/t' }, platform: 'linux', home }), '/srv/t');
  assert.equal(tunlionConfigDir({ env: { XDG_CONFIG_HOME: '/x/cfg' }, platform: 'linux', home }), '/x/cfg/tunlion');
  assert.equal(tunlionConfigDir({ env: { XDG_CONFIG_HOME: 'relative' }, platform: 'linux', home }), '/home/u/.config/tunlion', 'a relative XDG_CONFIG_HOME is ignored');
  assert.equal(tunlionConfigDir({ env: {}, platform: 'linux', home }), '/home/u/.config/tunlion');
  assert.equal(tunlionConfigDir({ env: {}, platform: 'darwin', home: '/Users/u' }), '/Users/u/Library/Application Support/tunlion');
  assert.equal(tunlionConfigDir({ env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, platform: 'win32', home: 'C:\\Users\\u' }), 'C:\\Users\\u\\AppData\\Roaming\\tunlion\\config');
});

test('tunlion is read over its read socket when one answers: no process, no sudo', async () => {
  const sockets = [];
  const execs = [];
  const client = new TunlionClient({
    env: { PATH: '' }, binary: '/usr/bin/env', uid: 1000, platform: 'linux', home: '/home/u',
    exists: (file) => file === '/home/u/.config/tunlion/read.sock',
    readSocket: async (socket, verb) => { sockets.push(`${socket} ${verb}`); return verb === 'devices' ? DEVICES : { ok: true, overlayV6: 'fdf1::9', l3: { mode: 'kernel' } }; },
    exec: async (binary, args) => { execs.push([binary, ...args].join(' ')); throw new Error('not reached'); },
  });
  assert.equal((await client.devices()).data.devices.length, 5);
  await client.self();
  assert.deepEqual(sockets, ['/home/u/.config/tunlion/read.sock devices', '/home/u/.config/tunlion/read.sock addr']);
  assert.deepEqual(execs, []);
});

test('membership changes are signalled by the access store and the key revocations only', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-tunlion-watch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'access'));
  fs.writeFileSync(path.join(dir, 'access', 'objects.log'), 'a');
  let signals = 0;
  const watcher = watchTunlionMembership(dir, () => { signals += 1; });
  t.after(() => watcher?.close());
  assert.ok(watcher);
  const settle = async () => { await delay(150); const n = signals; signals = 0; return n; };
  await settle();
  // tunlion rewrites these every few seconds; they never decide membership.
  fs.writeFileSync(path.join(dir, 'devices.json'), '{}');
  fs.writeFileSync(path.join(dir, 'access', 'local.json'), '{}');
  assert.equal(await settle(), 0, 'devices.json and local.json are not signals');
  fs.appendFileSync(path.join(dir, 'access', 'objects.log'), 'b');
  assert.ok(await settle() > 0, 'an appended access object');
  fs.writeFileSync(path.join(dir, 'access', 'objects.log.tmp'), 'c');
  fs.renameSync(path.join(dir, 'access', 'objects.log.tmp'), path.join(dir, 'access', 'objects.log'));
  assert.ok(await settle() > 0, 'a compacted (replaced) access store');
  fs.writeFileSync(path.join(dir, 'revoked-keys.json'), '[]');
  assert.ok(await settle() > 0, 'a key revocation');
  assert.equal(watchTunlionMembership(path.join(dir, 'missing'), () => {}), null, 'nothing to watch: no signal, the slow read stands');
});

test('a membership answer holds until a change signal or a member end time, and is re-read by then', () => {
  let now = 1_000_000;
  const membership = new TunlionMembership({ client: { devices() {}, self() {} }, now: () => now, watch: () => null });
  assert.equal(membership.refreshMs, 5 * 60_000, 'tunlion is re-read at most every 5 minutes without a signal');
  const members = parseTunlionMembers(DEVICES).members;
  members[0].endsAt = now + 60_000;
  members[1].endsAt = now - 1;
  membership.set({ members, self: { address: '127.0.0.9' } });
  assert.equal(membership.memberById(KEY_PIXEL), null, 'a member whose end time passed is no member');
  assert.ok(membership.memberById(KEY_BUILD1));
  assert.equal(membership.nextRefreshAt(), now + 60_000, 'read again when the first member ends');
  now += 60_000;
  assert.equal(membership.memberById(KEY_BUILD1), null, 'past that end time the answer trusts nobody');
  members[0].endsAt = null;
  membership.set({ members, self: { address: '127.0.0.9' } });
  assert.equal(membership.nextRefreshAt(), now + 5 * 60_000);
  now += 4 * 60_000;
  assert.ok(membership.memberById(KEY_BUILD1), 'no signal, no end: the answer holds between reads');
  membership.invalidate();
  assert.equal(membership.memberById(KEY_BUILD1), null, 'a change signal makes it trust nobody until it is read again');
  // tunlion rows carry the end time: the certificate's, or the access's if sooner.
  const timed = structuredClone(DEVICES);
  timed.data.devices[0].certExpires = 2_000_000_000;
  timed.data.devices[0].accessUntil = 1_900_000_000;
  assert.equal(parseTunlionMembers(timed).members[0].endsAt, 1_900_000_000_000);
});

test('a mesh name is dialled only when it resolves to the member own overlay address', async () => {
  const member = { host: 'build-1.mesh', address: 'fdf1:1af7:c30d:4739:2fe6:9e19:e915:4b10', addresses: ['fdf1:1af7:c30d:4739:2fe6:9e19:e915:4b10'] };
  assert.equal(await dialHostForMember(member, { resolve: async () => [{ address: member.address }] }), 'build-1.mesh');
  assert.equal(await dialHostForMember(member, { resolve: async () => [{ address: '203.0.113.7' }] }), member.address);
  assert.equal(await dialHostForMember(member, { resolve: async () => [{ address: member.address }, { address: '203.0.113.7' }] }), member.address);
  assert.equal(await dialHostForMember(member, { resolve: async () => { throw new Error('ENOTFOUND'); } }), member.address);
});

test('policy: auto means overlay members when a provider answers, manual otherwise; unknown values stay manual', () => {
  assert.equal(defaultPeerConfig().autoApprove, 'auto');
  assert.equal(effectiveTrustMode('auto', { providerAnswers: true }), 'overlay-members');
  assert.equal(effectiveTrustMode('auto', { providerAnswers: false }), 'manual');
  assert.equal(effectiveTrustMode('manual', { providerAnswers: true }), 'manual');
  assert.equal(effectiveTrustMode('overlay-members', { providerAnswers: false }), 'overlay-members');
  assert.equal(normalizePeerConfig({ autoApprove: 'yolo' }).autoApprove, 'manual');
  assert.equal(normalizePeerConfig({ autoApprove: 'overlay-members' }).autoApprove, 'overlay-members');
  assert.equal(normalizePeerConfig({ overlayRestrict: 'tag:xats' }).overlayRestrict, 'tag:xats');
  assert.equal(normalizePeerConfig({ overlayRestrict: 'everyone' }).overlayRestrict, '');
});

// `tailscale status --json` and `tailscale whois --json`, trimmed to the fields used.
const TS_STATUS = {
  BackendState: 'Running',
  Self: { ID: 'nSELF', HostName: 'dovm', DNSName: 'dovm.tail1234.ts.net.', TailscaleIPs: ['100.64.0.1', 'fd7a:115c:a1e0::1'], UserID: 1 },
  Peer: {
    'nodekey:aa': { ID: 'nMAC', PublicKey: 'nodekey:aa', HostName: 'Abduls-MacBook', DNSName: 'mac.tail1234.ts.net.', TailscaleIPs: ['100.64.0.2', 'fd7a:115c:a1e0::2'], UserID: 1, Online: true },
    'nodekey:bb': { ID: 'nCI', PublicKey: 'nodekey:bb', HostName: 'ci', DNSName: 'ci.tail1234.ts.net.', TailscaleIPs: ['100.64.0.3'], UserID: 2, Tags: ['tag:ci'], Online: true },
    'nodekey:cc': { ID: 'nSHARED', PublicKey: 'nodekey:cc', HostName: 'friend', DNSName: 'friend.other.ts.net.', TailscaleIPs: ['100.64.0.4'], UserID: 3, ShareeNode: true },
  },
};

test('tailscale: tailnet nodes are members by machine name; shared-in nodes never; restrict narrows', () => {
  const all = parseTailscaleMembers(TS_STATUS);
  assert.deepEqual(all.members.map((m) => m.label), ['mac', 'ci']);
  assert.equal(all.self.label, 'dovm');
  assert.equal(all.self.address, '100.64.0.1');
  assert.ok(all.others.some((o) => o.reason === 'shared_from_another_tailnet'));
  assert.deepEqual(parseTailscaleMembers(TS_STATUS, { restrict: 'same-user' }).members.map((m) => m.label), ['mac']);
  assert.deepEqual(parseTailscaleMembers(TS_STATUS, { restrict: 'tag:ci' }).members.map((m) => m.label), ['ci']);
  assert.throws(() => parseTailscaleMembers({ ...TS_STATUS, BackendState: 'NeedsLogin' }), /tailscale_needslogin/);
});

test('tailscale: whois names the node that sent a connection; anything else is unknown', async () => {
  const whois = {
    '100.64.0.2': { Node: { ID: 7, StableID: 'nMAC', Key: 'nodekey:aa', Addresses: ['100.64.0.2/32', 'fd7a:115c:a1e0::2/128'] } },
    '100.64.0.4': { Node: { ID: 9, StableID: 'nSHARED', Key: 'nodekey:cc', Addresses: ['100.64.0.4/32'] } },
    // A lying answer: the node does not own the address asked about.
    '100.64.0.9': { Node: { ID: 7, StableID: 'nMAC', Key: 'nodekey:aa', Addresses: ['100.64.0.2/32'] } },
  };
  const client = { available: () => true, status: async () => TS_STATUS, whois: async (ip) => { if (!whois[ip]) throw new Error('no match'); return whois[ip]; } };
  const membership = new TailscaleMembership({ client });
  await membership.refresh();
  assert.equal((await membership.identify('100.64.0.2'))?.label, 'mac');
  assert.equal((await membership.identify('::ffff:100.64.0.2'))?.label, 'mac');
  assert.equal(await membership.identify('100.64.0.4'), null, 'a shared-in node is not a member');
  assert.equal(await membership.identify('100.64.0.9'), null);
  assert.equal(await membership.identify('100.64.0.77'), null);
});

/* ------------------------------- the mesh -------------------------------- */

// The mesh tests give each device its own loopback address. Linux and
// Windows route all of 127.0.0.0/8 to loopback; macOS needs `ifconfig lo0
// alias` (the CI job adds them). Probe by binding rather than guess by platform.
async function canBind(address) {
  const server = net.createServer();
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, address, resolve));
    return true;
  } catch { return false; }
  finally { if (server.listening) await new Promise((resolve) => server.close(resolve)); }
}
// The addresses come from one list (test/helpers/loopback-aliases.mjs), which
// the macOS CI job also aliases.
const LOOPBACK_ALIASES = (await Promise.all(LOOPBACK_TEST_ADDRESSES.map(canBind))).every(Boolean);

// Loopback literals in this file that are never bound: 127.0.0.1 is always
// there, and 127.0.0.9 is only membership data.
const NOT_BOUND = new Set(['127.0.0.1', '127.0.0.9']);
test('every loopback address the mesh tests use is in the shared alias list', () => {
  const source = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
  const used = new Set([...source.matchAll(/127\.0\.\d{1,3}\.\d{1,3}(?![\d/])/g)].map((match) => match[0]));
  const missing = [...used].filter((address) => !NOT_BOUND.has(address) && !LOOPBACK_TEST_ADDRESSES.includes(address));
  assert.deepEqual(missing, [], 'add these to test/helpers/loopback-aliases.mjs so CI aliases them');
});

// The provider interface, with nothing behind it but a table.
class FakeMembership extends OverlayMembership {
  constructor(self) {
    // Tests drive reads through rounds(); no read is due on its own.
    super({ name: 'fake', refreshMs: 600_000 });
    this.answer = { members: [], self };
    this.down = false;
  }
  async fetch() {
    if (this.down) throw new Error('overlay_down');
    return this.answer;
  }
}

function member(key, label, address) {
  return { id: key, name: label, label, address, addresses: [address], host: null, online: true };
}

async function freePort(host) {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, host, resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitFor(check, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try { const result = await check(); if (result) return result; }
    catch (error) { lastError = error; }
    await delay(100);
  }
  throw lastError || new Error('tunlion_trust_timeout');
}

async function startDaemon(base, device) {
  const dir = path.join(base, `daemon-${device}`);
  fs.mkdirSync(dir, { recursive: true });
  const port = await freePort('127.0.0.1');
  const logs = [];
  const child = spawn(process.execPath, [daemonEntry, 'daemon', '--port', String(port), '--host', '127.0.0.1',
    '--db', path.join(dir, 'data.db'), '--pid-file', path.join(dir, 'daemon.pid'), '--device', device], {
    env: { ...process.env, CROSS_AGENT_TEAMS_MCP_HOME: dir, CROSS_AGENT_TEAMS_MCP_TOKEN: '', XATS_TUNLION: 'off' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (data) => logs.push(data.toString()));
  child.stderr.on('data', (data) => logs.push(data.toString()));
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(logs.join(''));
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
    return response.ok;
  });
  return {
    port,
    async close() {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      await Promise.race([once(child, 'exit'), delay(7000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    },
  };
}

async function api(port, method, pathname, body) {
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  return { status: response.status, data: await response.json() };
}

async function ok(port, method, pathname, body) {
  const { status, data } = await api(port, method, pathname, body);
  if (status < 200 || status >= 300) throw new Error(`${method} ${pathname} -> ${status} ${JSON.stringify(data)}`);
  return data;
}

// Three devices: alpha and beta are the owner's; gamma is on the overlay but
// not a member of alpha's mesh.
async function mesh(t, { provider = (self) => new FakeMembership(self), fallback = false } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-tunlion-'));
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) { try { await close(); } catch { /* best effort */ } }
    fs.rmSync(base, { recursive: true, force: true });
  });
  const keys = { alpha: 'a'.repeat(64), beta: 'b'.repeat(64), gamma: 'c'.repeat(64) };
  const addr = OVERLAY_ADDRESSES;
  const port = await freePort('127.0.0.1');
  const devices = {};
  for (const name of ['alpha', 'beta', 'gamma']) {
    // The daemon's own label differs from the tunlion name on purpose: the
    // address other machines use must be the tunlion name.
    const daemon = await startDaemon(base, `${name}-box`);
    closers.push(() => daemon.close());
    const membership = provider({ name, label: name, address: addr[name] }, name);
    const runtime = await startPeerRuntime({
      stateDir: path.join(base, `peer-${name}`),
      port,
      mdns: false,
      daemonPort: daemon.port,
      daemonToken: '',
      onLog: () => {},
      federationSyncIntervalMs: 600_000,
      trustMode: 'overlay-members',
      membershipProvider: membership,
      memberRoundMs: 600_000,
      memberDialPorts: [port],
      fallback: typeof fallback === 'function' ? fallback(name) : fallback,
    });
    closers.push(() => runtime.close());
    devices[name] = { daemon, membership, runtime, key: keys[name], address: addr[name] };
  }
  if (devices.alpha.membership instanceof FakeMembership) {
    const owners = [member(keys.alpha, 'alpha', addr.alpha), member(keys.beta, 'beta', addr.beta)];
    devices.alpha.membership.answer.members = owners;
    devices.beta.membership.answer.members = owners;
    // gamma believes alpha is in its mesh; alpha does not list gamma.
    devices.gamma.membership.answer.members = [member(keys.alpha, 'alpha', addr.alpha), member(keys.gamma, 'gamma', addr.gamma)];
  }
  for (const device of Object.values(devices)) await device.membership.refresh();
  return { base, devices, port, addr, keys };
}

const rounds = async (...runtimes) => { for (const runtime of runtimes) await runtime.memberRound(); };
const syncs = async (...runtimes) => { for (const runtime of runtimes) await runtime.federation.syncOnce(); };

test('owner devices federate with no pairing, addressed by their tunlion names', { timeout: 120_000, skip: !LOOPBACK_ALIASES && 'needs 127.0.0.0/8 aliases' }, async (t) => {
  if (!fs.existsSync(daemonEntry)) return t.skip(`bundled daemon missing: ${daemonEntry}`);
  const { devices } = await mesh(t);
  const { alpha, beta } = devices;
  assert.equal(alpha.runtime.trustMode, 'overlay-members');
  assert.equal(alpha.runtime.status().trust.listen, '127.0.0.2', 'listens on the overlay address only');
  await ok(alpha.daemon.port, 'POST', '/api/register', { name: 'alice', team: 'default', agent_type: 'custom' });
  await ok(beta.daemon.port, 'POST', '/api/register', { name: 'bob', team: 'default', agent_type: 'custom' });

  await rounds(alpha.runtime, beta.runtime);
  assert.equal(alpha.runtime.trustStore.list().length, 1);
  assert.equal(alpha.runtime.trustStore.list()[0].label, 'beta');
  assert.equal(fs.existsSync(path.join(path.dirname(alpha.runtime.federation.labelsPath), 'peers.json')), false, 'no pairing record written');

  await waitFor(async () => {
    await syncs(alpha.runtime, beta.runtime);
    const roster = await ok(alpha.daemon.port, 'GET', '/api/agents/all');
    return roster.agents.some((agent) => agent.name === 'bob' && agent.device === 'beta');
  });
  const sent = await api(alpha.daemon.port, 'POST', '/api/send', { from: { team: 'default', name: 'alice' }, to: { team: 'default', name: 'bob:beta' }, body: 'hello beta' });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  const atBob = await waitFor(async () => {
    await syncs(alpha.runtime, beta.runtime);
    return (await ok(beta.daemon.port, 'GET', '/api/inbox?team=default&name=bob&since_event_id=0')).messages.find((m) => m.body === 'hello beta');
  });
  assert.equal(atBob.from_device, 'alpha', 'the sender is known by its tunlion name');
  const reply = await api(beta.daemon.port, 'POST', '/api/send', { from: { team: 'default', name: 'bob' }, to: { team: 'default', name: `${atBob.from_name}:${atBob.from_device}` }, body: 'hello alpha' });
  assert.equal(reply.status, 200, JSON.stringify(reply.data));
  await waitFor(async () => {
    await syncs(alpha.runtime, beta.runtime);
    return (await ok(alpha.daemon.port, 'GET', '/api/inbox?team=default&name=alice&since_event_id=0')).messages.find((m) => m.body === 'hello alpha' && m.from_device === 'beta');
  });

});

test('a membership change signal is read at once; nothing else reads it before the interval', { timeout: 120_000, skip: !LOOPBACK_ALIASES && 'needs 127.0.0.0/8 aliases' }, async (t) => {
  if (!fs.existsSync(daemonEntry)) return t.skip(`bundled daemon missing: ${daemonEntry}`);
  let signal = null;
  class SignalledMembership extends FakeMembership {
    constructor(self) { super(self); this.reads = 0; }
    async fetch() { this.reads += 1; return super.fetch(); }
    watch(onChange) { if (this.name === 'fake' && this.answer.self.label === 'alpha') signal = onChange; return { close() {} }; }
  }
  const { devices, keys, addr } = await mesh(t, { provider: (self) => new SignalledMembership(self) });
  const { alpha, beta } = devices;
  await rounds(alpha.runtime, beta.runtime);
  assert.equal(alpha.runtime.trustStore.list().length, 1, 'beta bound');
  assert.ok(alpha.membership.nextRefreshAt() - Date.now() > 60_000, 'no read is due for minutes');
  assert.equal(typeof signal, 'function', 'the runtime listens for the overlay change signal');
  const reads = alpha.membership.reads;
  alpha.membership.answer.members = [member(keys.alpha, 'alpha', addr.alpha)];
  signal();
  assert.equal(alpha.membership.fresh(), false, 'the signal makes the answer trust nobody at once');
  await waitFor(async () => alpha.runtime.trustStore.list().length === 0);
  assert.equal(alpha.membership.reads, reads + 1, 'one read per signal');
});

test('a device that is not a member is refused, however it introduces itself', { timeout: 120_000, skip: !LOOPBACK_ALIASES && 'needs 127.0.0.0/8 aliases' }, async (t) => {
  if (!fs.existsSync(daemonEntry)) return t.skip(`bundled daemon missing: ${daemonEntry}`);
  const { devices } = await mesh(t);
  const { alpha, gamma } = devices;
  // gamma dials alpha and says hello from its own overlay address.
  await rounds(alpha.runtime, gamma.runtime);
  assert.equal(alpha.runtime.trustStore.list().some((peer) => peer.deviceId === gamma.runtime.identity.deviceId), false, 'alpha never trusts gamma');
  // gamma did bind alpha (alpha is in gamma's view), but alpha refuses its requests.
  const alphaAtGamma = gamma.runtime.trustStore.list()[0];
  assert.ok(alphaAtGamma, 'gamma reached alpha');
  const roster = await requestPeer({ peer: alphaAtGamma, identity: gamma.runtime.identity, method: 'GET', path: `${PEER_API_PREFIX}/agents/roster`, localAddress: gamma.address });
  assert.equal(roster.status, 403);
  assert.equal(roster.body.error, 'peer_not_trusted');
  const hello = await requestPeer({ peer: alphaAtGamma, identity: gamma.runtime.identity, method: 'POST', path: `${PEER_API_PREFIX}/overlay/hello`, body: { info: signedPeerInfo(gamma.runtime.identity, gamma.runtime.tlsIdentity), endpoint: `https://127.0.0.4:${gamma.runtime.peerPort}` }, localAddress: gamma.address });
  assert.equal(hello.status, 403);
  assert.equal(hello.body.error, 'not_an_overlay_member');
  const pair = await requestPeer({ peer: alphaAtGamma, identity: gamma.runtime.identity, method: 'POST', path: `${PEER_API_PREFIX}/pair/request`, body: { mode: 'discovery' }, localAddress: gamma.address });
  assert.equal(pair.status, 403);
  assert.equal(pair.body.error, 'pairing_disabled_overlay_members');
});

test('the binding cannot be spoofed by a non-member on the overlay', { timeout: 120_000, skip: !LOOPBACK_ALIASES && 'needs 127.0.0.0/8 aliases' }, async (t) => {
  if (!fs.existsSync(daemonEntry)) return t.skip(`bundled daemon missing: ${daemonEntry}`);
  const { devices } = await mesh(t);
  const { alpha, beta, gamma } = devices;
  await rounds(alpha.runtime, beta.runtime);
  const betaAtAlpha = alpha.runtime.trustStore.get(beta.runtime.identity.deviceId);
  assert.ok(betaAtAlpha, 'beta is bound at alpha');
  // What gamma (non-member, own overlay address) sees of alpha: its public info.
  const alphaUrl = `https://127.0.0.2:${alpha.runtime.peerPort}`;
  const alphaInfo = await readPeerInfo(alphaUrl, { localAddress: gamma.address });
  const alphaPin = { deviceId: alphaInfo.device_id, publicKey: alphaInfo.public_key, tlsCertificate: alphaInfo.tls_certificate, tlsFingerprint: alphaInfo.tls_fingerprint, endpoint: alphaUrl };

  // 1. Replay beta's public info in a hello: the request is not signed by beta's key.
  const betaInfo = await readPeerInfo(`https://127.0.0.3:${beta.runtime.peerPort}`, { localAddress: gamma.address });
  const replay = await requestPeer({ peer: alphaPin, identity: gamma.runtime.identity, method: 'POST', path: `${PEER_API_PREFIX}/overlay/hello`, body: { info: betaInfo, endpoint: `https://127.0.0.3:${beta.runtime.peerPort}` }, localAddress: gamma.address });
  assert.notEqual(replay.status, 200);
  assert.equal(alpha.runtime.trustStore.get(beta.runtime.identity.deviceId)?.deviceId, beta.runtime.identity.deviceId, 'beta binding untouched');

  // 2. Claim beta's device id on an ordinary request: the signature does not verify.
  const forgedHeaders = createPeerAuthHeaders(gamma.runtime.identity, { method: 'GET', path: `${PEER_API_PREFIX}/agents/roster` });
  forgedHeaders['x-xats-device-id'] = beta.runtime.identity.deviceId;
  const forged = await new Promise((resolve, reject) => {
    const req = https.request(`${alphaUrl}${PEER_API_PREFIX}/agents/roster`, { method: 'GET', headers: forgedHeaders, rejectUnauthorized: false, localAddress: gamma.address, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    req.on('error', reject);
    req.end();
  });
  // Refused before the signature is even checked: beta's id from gamma's address.
  assert.equal(forged.status, 403);
  assert.equal(forged.body.error, 'peer_source_mismatch');
  // And from beta's own address, gamma's signature does not pass for beta.
  const forgedFromBeta = createPeerAuthHeaders(gamma.runtime.identity, { method: 'GET', path: `${PEER_API_PREFIX}/agents/roster` });
  forgedFromBeta['x-xats-device-id'] = beta.runtime.identity.deviceId;
  const forged2 = await new Promise((resolve, reject) => {
    const req = https.request(`${alphaUrl}${PEER_API_PREFIX}/agents/roster`, { method: 'GET', headers: forgedFromBeta, rejectUnauthorized: false, localAddress: beta.address, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(forged2.status, 401);
  assert.equal(forged2.body.error, 'invalid_peer_signature');

  // 3. Even beta's own xats key is useless from anywhere but beta's overlay address.
  const stolen = await requestPeer({ peer: alphaPin, identity: beta.runtime.identity, method: 'GET', path: `${PEER_API_PREFIX}/agents/roster`, localAddress: gamma.address });
  assert.equal(stolen.status, 403);
  assert.equal(stolen.body.error, 'peer_source_mismatch');
  const genuine = await requestPeer({ peer: alphaPin, identity: beta.runtime.identity, method: 'GET', path: `${PEER_API_PREFIX}/agents/roster`, localAddress: beta.address });
  assert.equal(genuine.status, 200, 'the same request from beta address is accepted');

  // 4. A hello with a fresh key from a member's address is how a member
  //    re-keys; from a non-member address it binds nothing.
  const intruder = createDeviceIdentity();
  const intruderTls = await loadOrCreatePeerTlsIdentity(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xats-intruder-')), 'tls.json'), { deviceId: intruder.deviceId });
  const fresh = await requestPeer({ peer: alphaPin, identity: intruder, method: 'POST', path: `${PEER_API_PREFIX}/overlay/hello`, body: { info: signedPeerInfo(intruder, intruderTls), endpoint: 'https://127.0.0.3:1' }, localAddress: gamma.address });
  assert.equal(fresh.status, 403);
  assert.equal(alpha.runtime.trustStore.get(intruder.deviceId), null);
  assert.equal(alpha.runtime.trustStore.get(beta.runtime.identity.deviceId)?.deviceId, beta.runtime.identity.deviceId);
});

test('a device removed from the overlay loses xats trust at the next check, with no manual step', { timeout: 120_000, skip: !LOOPBACK_ALIASES && 'needs 127.0.0.0/8 aliases' }, async (t) => {
  if (!fs.existsSync(daemonEntry)) return t.skip(`bundled daemon missing: ${daemonEntry}`);
  const { devices, keys, addr } = await mesh(t);
  const { alpha, beta } = devices;
  await ok(beta.daemon.port, 'POST', '/api/register', { name: 'bob', team: 'default', agent_type: 'custom' });
  await rounds(alpha.runtime, beta.runtime);
  await waitFor(async () => {
    await syncs(alpha.runtime, beta.runtime);
    return (await ok(alpha.daemon.port, 'GET', '/api/agents/all')).agents.some((agent) => agent.name === 'bob' && agent.device === 'beta');
  });
  const alphaAtBeta = beta.runtime.trustStore.list()[0];

  // The owner removes beta: alpha's overlay no longer lists it.
  alpha.membership.answer.members = [member(keys.alpha, 'alpha', addr.alpha)];
  await rounds(alpha.runtime);
  assert.equal(alpha.runtime.trustStore.list().length, 0, 'binding gone');
  const roster = await requestPeer({ peer: alphaAtBeta, identity: beta.runtime.identity, method: 'GET', path: `${PEER_API_PREFIX}/agents/roster`, localAddress: beta.address });
  assert.equal(roster.status, 403, 'beta is refused');
  const hello = await requestPeer({ peer: alphaAtBeta, identity: beta.runtime.identity, method: 'POST', path: `${PEER_API_PREFIX}/overlay/hello`, body: { info: signedPeerInfo(beta.runtime.identity, beta.runtime.tlsIdentity), endpoint: `https://127.0.0.3:${beta.runtime.peerPort}` }, localAddress: beta.address });
  assert.equal(hello.status, 403, 'and cannot re-introduce itself');
  const agents = (await ok(alpha.daemon.port, 'GET', '/api/agents/all')).agents;
  assert.ok(!agents.some((agent) => agent.device === 'beta'), 'its agents are gone from alpha');

  // The overlay stops answering: members bound under its last answer stay
  // bound (the fallback path needs them), nobody new is bound, and the first
  // fresh answer still removes a departed member.
  alpha.membership.answer.members = [member(keys.alpha, 'alpha', addr.alpha), member(keys.beta, 'beta', addr.beta)];
  await rounds(alpha.runtime);
  assert.equal(alpha.runtime.trustStore.list().length, 1, 'back once the overlay lists it again');
  alpha.membership.snapshot.at -= alpha.membership.maxAgeMs + 1;
  alpha.membership.down = true;
  await rounds(alpha.runtime);
  assert.equal(alpha.runtime.trustStore.list().length, 1, 'a stale answer keeps what it bound');
  assert.equal(alpha.runtime.trustStore.list()[0].overlayFresh, false);
  const strangerHello = await requestPeer({ peer: alphaAtBeta, identity: devices.gamma.runtime.identity, method: 'POST', path: `${PEER_API_PREFIX}/overlay/hello`, body: { info: signedPeerInfo(devices.gamma.runtime.identity, devices.gamma.runtime.tlsIdentity), endpoint: 'https://127.0.0.4:1' }, localAddress: devices.gamma.address });
  assert.equal(strangerHello.status, 403, 'nobody new is bound while the overlay is down');
  alpha.membership.down = false;
  alpha.membership.answer.members = [member(keys.alpha, 'alpha', addr.alpha)];
  await rounds(alpha.runtime);
  assert.equal(alpha.runtime.trustStore.list().length, 0, 'a fresh answer without it removes it');
});

test('a member that cannot be dialled still federates by dialling out', { timeout: 120_000, skip: !LOOPBACK_ALIASES && 'needs 127.0.0.0/8 aliases' }, async (t) => {
  if (!fs.existsSync(daemonEntry)) return t.skip(`bundled daemon missing: ${daemonEntry}`);
  const { devices } = await mesh(t);
  const { alpha, beta } = devices;
  await ok(alpha.daemon.port, 'POST', '/api/register', { name: 'alice', team: 'default', agent_type: 'custom' });
  await ok(beta.daemon.port, 'POST', '/api/register', { name: 'bob', team: 'default', agent_type: 'custom' });
  // beta binds alpha and says hello; alpha binds beta from the hello.
  await rounds(beta.runtime);
  const betaRecord = alpha.runtime.trustStore.get(beta.runtime.identity.deviceId);
  assert.ok(betaRecord, 'alpha bound beta from its hello alone');
  // Now alpha cannot reach beta at all (a host firewall): point it at a dead port.
  alpha.runtime.trustStore.bind({ ...betaRecord, endpoint: 'https://127.0.0.3:1' }, betaRecord.overlayMember);

  await waitFor(async () => {
    await syncs(beta.runtime, alpha.runtime);
    const a = (await ok(alpha.daemon.port, 'GET', '/api/agents/all')).agents;
    const b = (await ok(beta.daemon.port, 'GET', '/api/agents/all')).agents;
    return a.some((agent) => agent.name === 'bob' && agent.device === 'beta') && b.some((agent) => agent.name === 'alice' && agent.device === 'alpha');
  });
  const sent = await api(alpha.daemon.port, 'POST', '/api/send', { from: { team: 'default', name: 'alice' }, to: { team: 'default', name: 'bob:beta' }, body: 'pulled, not pushed' });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  const atBob = await waitFor(async () => {
    await syncs(beta.runtime, alpha.runtime);
    return (await ok(beta.daemon.port, 'GET', '/api/inbox?team=default&name=bob&since_event_id=0')).messages.find((m) => m.body === 'pulled, not pushed');
  });
  assert.equal(atBob.from_device, 'alpha');
  await api(beta.daemon.port, 'POST', '/api/send', { from: { team: 'default', name: 'bob' }, to: { team: 'default', name: 'alice:alpha' }, body: 'pushed back' });
  await waitFor(async () => {
    await syncs(beta.runtime, alpha.runtime);
    return (await ok(alpha.daemon.port, 'GET', '/api/inbox?team=default&name=alice&since_event_id=0')).messages.find((m) => m.body === 'pushed back' && m.from_device === 'beta');
  });
  // Delivered exactly once although both paths ran.
  await syncs(beta.runtime, alpha.runtime, beta.runtime);
  const inbox = (await ok(beta.daemon.port, 'GET', '/api/inbox?team=default&name=bob&since_event_id=0')).messages.filter((m) => m.body === 'pulled, not pushed');
  assert.equal(inbox.length, 1);
});

test('the trust store holds no trust of its own', () => {
  const store = new OverlayTrustStore({ membership: new FakeMembership(null) });
  assert.throws(() => store.trust({}), /manual_trust_disabled_overlay_members/);
  assert.throws(() => store.bind({}, 'a'.repeat(64)), /not_an_overlay_member/);
});

test('tailscale provider end to end: whois decides who may introduce itself', { timeout: 120_000, skip: !LOOPBACK_ALIASES && 'needs 127.0.0.0/8 aliases' }, async (t) => {
  if (!fs.existsSync(daemonEntry)) return t.skip(`bundled daemon missing: ${daemonEntry}`);
  // A stubbed tailnet: alpha and beta are nodes; gamma is a node of another tailnet.
  const nodes = { alpha: { id: 'nA', ip: OVERLAY_ADDRESSES.alpha }, beta: { id: 'nB', ip: OVERLAY_ADDRESSES.beta }, gamma: { id: 'nG', ip: OVERLAY_ADDRESSES.gamma } };
  const status = (self) => ({
    BackendState: 'Running',
    Self: { ID: nodes[self].id, DNSName: `${self}.tail.ts.net.`, TailscaleIPs: [nodes[self].ip], UserID: 1 },
    Peer: Object.fromEntries(Object.entries(nodes).filter(([n]) => n !== self).map(([n, v]) => [`nodekey:${n}`, {
      ID: v.id, PublicKey: `nodekey:${n}`, DNSName: `${n}.tail.ts.net.`, TailscaleIPs: [v.ip], UserID: 1, Online: true, ShareeNode: n === 'gamma' || self === 'gamma',
    }])),
  });
  const whois = async (ip) => {
    const [name, v] = Object.entries(nodes).find(([, value]) => value.ip === ip) || [];
    if (!name) throw new Error('no match');
    return { Node: { StableID: v.id, Key: `nodekey:${name}`, Addresses: [`${ip}/32`] } };
  };
  const { devices } = await mesh(t, { provider: (_self, name) => new TailscaleMembership({ client: { available: () => true, status: async () => status(name), whois } }) });
  const { alpha, beta, gamma } = devices;
  await ok(beta.daemon.port, 'POST', '/api/register', { name: 'bob', team: 'default', agent_type: 'custom' });
  await rounds(alpha.runtime, beta.runtime, gamma.runtime);
  assert.deepEqual(alpha.runtime.trustStore.list().map((p) => p.label), ['beta']);
  await waitFor(async () => {
    await syncs(alpha.runtime, beta.runtime);
    return (await ok(alpha.daemon.port, 'GET', '/api/agents/all')).agents.some((agent) => agent.name === 'bob' && agent.device === 'beta');
  });
  const alphaUrl = `https://127.0.0.2:${alpha.runtime.peerPort}`;
  const info = await readPeerInfo(alphaUrl, { localAddress: gamma.address });
  const pin = { deviceId: info.device_id, publicKey: info.public_key, tlsCertificate: info.tls_certificate, tlsFingerprint: info.tls_fingerprint, endpoint: alphaUrl };
  const hello = await requestPeer({ peer: pin, identity: gamma.runtime.identity, method: 'POST', path: `${PEER_API_PREFIX}/overlay/hello`, body: { info: signedPeerInfo(gamma.runtime.identity, gamma.runtime.tlsIdentity), endpoint: `https://127.0.0.4:${gamma.runtime.peerPort}` }, localAddress: gamma.address });
  assert.equal(hello.status, 403, 'a node shared in from another tailnet is not a member');
});

test('setup turns the peer service on only when an overlay membership provider answers', async () => {
  const { overlayMembershipAnswers } = await import('../lib/overlay-trust-detect.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-detect-'));
  const tunlionUp = { available: () => true, devices: async () => DEVICES, self: async () => ({ ok: true, name: 'dovm', overlayV6: 'fdf1:1af7:c30d:bf95:7742:2ad9:809a:f390', l3: { mode: 'kernel' } }) };
  const tunlionDown = { available: () => true, devices: async () => { throw new Error('no_identity'); }, self: async () => { throw new Error('x'); } };
  const none = { available: () => false };
  const env = { XATS_OVERLAY: '' };
  assert.deepEqual((await overlayMembershipAnswers(dir, { env, tunlionClient: tunlionUp, tailscaleClient: none })).provider, 'tunlion');
  const down = await overlayMembershipAnswers(dir, { env, tunlionClient: tunlionDown, tailscaleClient: none });
  assert.equal(down.answers, false);
  assert.match(down.hint, /sudo -n/);
  assert.equal((await overlayMembershipAnswers(dir, { env, tunlionClient: none, tailscaleClient: { available: () => true, status: async () => TS_STATUS } })).provider, 'tailscale');
  // An explicit manual choice is respected.
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ version: 1, autoApprove: 'manual' }));
  assert.equal((await overlayMembershipAnswers(dir, { env, tunlionClient: tunlionUp, tailscaleClient: none })).answers, false);
});

test('when the overlay breaks, delivery moves to the fallback path by itself and status says so', { timeout: 150_000, skip: !LOOPBACK_ALIASES && 'needs 127.0.0.0/8 aliases' }, async (t) => {
  if (!fs.existsSync(daemonEntry)) return t.skip(`bundled daemon missing: ${daemonEntry}`);
  // Each device's "public" address is 127.0.1.x; its overlay address 127.0.0.x.
  const pub = PUBLIC_ADDRESSES;
  const fport = await freePort('127.0.0.1');
  const { devices } = await mesh(t, { fallback: (name) => ({ host: pub[name], port: fport, advertise: [`https://${pub[name]}:${fport}`] }) });
  const { alpha, beta } = devices;
  await ok(alpha.daemon.port, 'POST', '/api/register', { name: 'alice', team: 'default', agent_type: 'custom' });
  await ok(beta.daemon.port, 'POST', '/api/register', { name: 'bob', team: 'default', agent_type: 'custom' });
  await rounds(alpha.runtime, beta.runtime);
  await waitFor(async () => {
    await syncs(alpha.runtime, beta.runtime);
    return alpha.runtime.status().federation.peers.some((p) => p.fallbackEndpoints?.length) &&
      beta.runtime.status().federation.peers.some((p) => p.fallbackEndpoints?.length);
  });
  assert.equal(alpha.runtime.status().federation.peers[0].path, 'primary');

  // The overlay breaks on both sides: its listeners are gone and the overlay
  // stops answering membership.
  await alpha.runtime.closeOverlayListenerForTest();
  await beta.runtime.closeOverlayListenerForTest();
  for (const device of [alpha, beta]) {
    device.membership.snapshot.at -= device.membership.maxAgeMs + 1;
    device.membership.down = true;
  }
  const sent = await api(alpha.daemon.port, 'POST', '/api/send', { from: { team: 'default', name: 'alice' }, to: { team: 'default', name: 'bob:beta' }, body: 'over the fallback' });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  await waitFor(async () => {
    await syncs(alpha.runtime, beta.runtime);
    return (await ok(beta.daemon.port, 'GET', '/api/inbox?team=default&name=bob&since_event_id=0')).messages.find((m) => m.body === 'over the fallback');
  }, 60_000);
  const state = alpha.runtime.status().federation.peers[0];
  assert.equal(state.path, 'fallback');
  assert.equal(state.via, `https://${pub.beta}:${fport}`);
  await api(beta.daemon.port, 'POST', '/api/send', { from: { team: 'default', name: 'bob' }, to: { team: 'default', name: 'alice:alpha' }, body: 'back over the fallback' });
  await waitFor(async () => {
    await syncs(beta.runtime, alpha.runtime);
    return (await ok(alpha.daemon.port, 'GET', '/api/inbox?team=default&name=alice&since_event_id=0')).messages.find((m) => m.body === 'back over the fallback');
  }, 60_000);
  // The fallback listener trusts only bound peers: gamma is refused there.
  const gamma = devices.gamma;
  const info = await readPeerInfo(`https://${pub.alpha}:${fport}`);
  const pin = { deviceId: info.device_id, publicKey: info.public_key, tlsCertificate: info.tls_certificate, tlsFingerprint: info.tls_fingerprint, endpoint: `https://${pub.alpha}:${fport}` };
  const refused = await requestPeer({ peer: pin, identity: gamma.runtime.identity, method: 'GET', path: `${PEER_API_PREFIX}/agents/roster` });
  assert.equal(refused.status, 403);
  const hello = await requestPeer({ peer: pin, identity: gamma.runtime.identity, method: 'POST', path: `${PEER_API_PREFIX}/overlay/hello`, body: { info: signedPeerInfo(gamma.runtime.identity, gamma.runtime.tlsIdentity), endpoint: 'https://127.0.1.4:1' } });
  assert.notEqual(hello.status, 200, 'no binding is made on the fallback listener');
});

test('an overlay outage keeps last-answer bindings for at most 24 hours; a fresh answer removes a departed peer at once', async () => {
  const { STALE_BINDING_MAX_MS } = await import('../lib/overlay-trust.mjs');
  assert.equal(STALE_BINDING_MAX_MS, 24 * 3600_000);
  const H = 3600_000;
  let now = 1_000_000;
  class Clocked extends OverlayMembership {
    constructor() { super({ name: 'fake', now: () => now }); this.answer = { members: [], self: { address: '127.0.0.2' } }; }
    async fetch() { return this.answer; }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-stale-'));
  const file = path.join(dir, 'overlay-bindings.json');
  const identity = createDeviceIdentity();
  const tls = await loadOrCreatePeerTlsIdentity(path.join(dir, 'tls.json'), { deviceId: identity.deviceId });
  const record = { deviceId: identity.deviceId, publicKey: identity.publicKey, tlsCertificate: tls.certificate, tlsFingerprint: tls.fingerprint, endpoint: 'https://127.0.0.3:9110' };
  const membership = new Clocked();
  membership.answer.members = [member('b'.repeat(64), 'beta', '127.0.0.3')];
  await membership.refresh();
  const store = new OverlayTrustStore({ membership, file });
  store.bind(record, 'b'.repeat(64));
  const answeredAt = now;

  // The overlay goes quiet.
  now = answeredAt + 23 * H;
  assert.equal(membership.fresh(), false);
  assert.ok(store.get(identity.deviceId), 'still bound at 23 h');
  assert.equal(store.staleSince(), answeredAt);
  // The bound survives a restart while the overlay is still down.
  const restarted = new OverlayTrustStore({ membership: Object.assign(new Clocked(), { snapshot: null }), file });
  assert.ok(restarted.get(identity.deviceId), 'still bound at 23 h after a restart');
  now = answeredAt + 25 * H;
  assert.equal(store.get(identity.deviceId), null, 'refused at 25 h');
  assert.equal(restarted.get(identity.deviceId), null, 'refused at 25 h after a restart');
  assert.deepEqual(store.list(), []);

  // A fresh answer that still lists it restores it; one without it removes it at once.
  await membership.refresh();
  assert.ok(store.get(identity.deviceId));
  membership.answer.members = [];
  await membership.refresh();
  assert.deepEqual(store.reconcile(), [identity.deviceId]);
  assert.equal(store.get(identity.deviceId), null);
});
