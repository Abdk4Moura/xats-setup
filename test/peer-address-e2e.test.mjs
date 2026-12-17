// Guard: an agent's address is (name, device label), the same on every machine.
//
// Two real bundled daemons with distinct device labels, two peer bridges paired
// over loopback. An agent on A sends to `name:device` of an agent on B; B sees the
// sender under its real name and device, replies to `from_name:from_device`, and
// the reply arrives at A under B's real name and device. Bare names resolve when
// unambiguous. No address an agent types ever contains a bridge-internal key.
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
import { startPeerRuntime, callPeerControl } from '../lib/peer-runtime.mjs';
import { mainPeer } from '../lib/peer-cli.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const daemonEntry = path.join(repoRoot, 'daemon', 'dist', 'cli.js');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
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
  throw lastError || new Error('peer_address_e2e_timeout');
}

async function startDaemon(base, device) {
  const dir = path.join(base, `daemon-${device}`);
  fs.mkdirSync(dir, { recursive: true });
  const port = await freePort();
  const logs = [];
  const child = spawn(process.execPath, [daemonEntry, 'daemon', '--port', String(port), '--host', '127.0.0.1',
    '--db', path.join(dir, 'data.db'), '--pid-file', path.join(dir, 'daemon.pid'), '--device', device], {
    env: { ...process.env, CROSS_AGENT_TEAMS_MCP_HOME: dir, CROSS_AGENT_TEAMS_MCP_TOKEN: '' },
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
  const data = await response.json();
  return { status: response.status, data };
}

async function ok(port, method, pathname, body) {
  const { status, data } = await api(port, method, pathname, body);
  if (status < 200 || status >= 300) throw new Error(`${method} ${pathname} -> ${status} ${JSON.stringify(data)}`);
  return data;
}

test('peer federation: name:device addresses resolve on every machine and replies use from_name:from_device', { timeout: 120_000 }, async (t) => {
  if (!fs.existsSync(daemonEntry)) return t.skip(`bundled daemon missing: ${daemonEntry}`);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-peer-address-'));
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) { try { await close(); } catch { /* best effort */ } }
    fs.rmSync(base, { recursive: true, force: true });
  });

  const daemonA = await startDaemon(base, 'alpha');
  closers.push(() => daemonA.close());
  const daemonB = await startDaemon(base, 'beta');
  closers.push(() => daemonB.close());
  await ok(daemonA.port, 'POST', '/api/register', { name: 'alice', team: 'default', agent_type: 'custom' });
  await ok(daemonB.port, 'POST', '/api/register', { name: 'bob', team: 'default', agent_type: 'custom' });

  const dirA = path.join(base, 'peer-a');
  const dirB = path.join(base, 'peer-b');
  const quiet = () => {};
  // A sync tick far longer than the test: delivery inside it can only come from
  // the arrival wake, which is what the latency assertion below guards.
  const peerA = await startPeerRuntime({ stateDir: dirA, host: '127.0.0.1', port: 0, mdns: false, daemonPort: daemonA.port, daemonToken: '', onLog: quiet, federationSyncIntervalMs: 600_000 });
  closers.push(() => peerA.close());
  const peerB = await startPeerRuntime({ stateDir: dirB, host: '127.0.0.1', port: 0, mdns: false, daemonPort: daemonB.port, daemonToken: '', onLog: quiet, federationSyncIntervalMs: 600_000 });
  closers.push(() => peerB.close());
  const invitePath = path.join(base, 'peer.invite');
  const silent = { stateDir: dirA, log: quiet };
  await mainPeer(['invite', '--endpoint', `https://127.0.0.1:${peerA.peerPort}`, '--out', invitePath], silent);
  const pairing = mainPeer(['pair', '--invite-file', invitePath, '--endpoint', `https://127.0.0.1:${peerB.peerPort}`], { stateDir: dirB, log: quiet });
  const pending = await waitFor(async () => (await callPeerControl({ stateDir: dirA, endpoint: '/pending' })).pending[0]);
  await mainPeer(['approve', pending.pendingId], silent);
  await pairing;

  const sync = async () => { await peerA.federation.syncOnce(); await peerB.federation.syncOnce(); };

  // Both bridges have mirrored the other side.
  await waitFor(async () => {
    await sync();
    const a = await ok(daemonA.port, 'GET', '/api/agents/all');
    const b = await ok(daemonB.port, 'GET', '/api/agents/all');
    return a.agents.some((agent) => agent.agent_type_name === 'xats-peer-shadow') &&
      b.agents.some((agent) => agent.agent_type_name === 'xats-peer-shadow');
  });

  // A remote agent is listed under its real name and its real device label.
  const rosterA = await ok(daemonA.port, 'GET', '/api/agents/all');
  const bobAtA = rosterA.agents.find((agent) => agent.agent_type_name === 'xats-peer-shadow');
  assert.equal(bobAtA.name, 'bob', 'remote agent keeps its real name');
  assert.equal(bobAtA.device, 'beta', 'remote agent keeps its real device label');

  // A -> B by name:device.
  const sent = await api(daemonA.port, 'POST', '/api/send', {
    from: { team: 'default', name: 'alice' },
    to: { team: 'default', name: 'bob:beta' },
    body: 'ping by name:device',
  });
  assert.equal(sent.status, 200, `send to bob:beta: ${JSON.stringify(sent.data)}`);
  const atBob = await waitFor(async () => {
    await sync();
    const inbox = await ok(daemonB.port, 'GET', '/api/inbox?team=default&name=bob&since_event_id=0');
    return inbox.messages.find((message) => message.body === 'ping by name:device');
  });
  assert.equal(atBob.from_name, 'alice', 'inbound from_name is the sender real name');
  assert.equal(atBob.from_device, 'alpha', 'inbound from_device is the sender real device');

  // B replies exactly as the reply rule says: to `from_name:from_device`.
  const reply = await api(daemonB.port, 'POST', '/api/send', {
    from: { team: 'default', name: 'bob' },
    to: { team: 'default', name: `${atBob.from_name}:${atBob.from_device}` },
    body: 'pong to from_name:from_device',
  });
  assert.equal(reply.status, 200, `reply to ${atBob.from_name}:${atBob.from_device}: ${JSON.stringify(reply.data)}`);
  const atAlice = await waitFor(async () => {
    await sync();
    const inbox = await ok(daemonA.port, 'GET', '/api/inbox?team=default&name=alice&since_event_id=0');
    return inbox.messages.find((message) => message.body === 'pong to from_name:from_device');
  });
  assert.equal(atAlice.from_name, 'bob');
  assert.equal(atAlice.from_device, 'beta');

  // A bare name resolves when it is unambiguous across local agents and peers.
  const bare = await api(daemonA.port, 'POST', '/api/send', {
    from: { team: 'default', name: 'alice' },
    to: { team: 'default', name: 'bob' },
    body: 'ping by bare name',
  });
  assert.equal(bare.status, 200, `send to bare bob: ${JSON.stringify(bare.data)}`);
  await waitFor(async () => {
    await sync();
    const inbox = await ok(daemonB.port, 'GET', '/api/inbox?team=default&name=bob&since_event_id=0');
    return inbox.messages.find((message) => message.body === 'ping by bare name');
  });

  // Delivery follows the send, not the next sync tick: the sending bridge wakes
  // on the commit. No manual sync here, and the timer is 10 minutes.
  const t0 = Date.now();
  const fast = await api(daemonA.port, 'POST', '/api/send', {
    from: { team: 'default', name: 'alice' },
    to: { team: 'default', name: 'bob:beta' },
    body: 'woken, not polled',
  });
  assert.equal(fast.status, 200);
  await waitFor(async () => {
    const inbox = await ok(daemonB.port, 'GET', '/api/inbox?team=default&name=bob&since_event_id=0');
    return inbox.messages.find((message) => message.body === 'woken, not polled');
  }, 5_000);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 2_000, `cross-bridge delivery took ${elapsed} ms`);
});
