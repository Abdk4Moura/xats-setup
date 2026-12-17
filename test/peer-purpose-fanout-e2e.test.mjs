// Guard (W2): the purpose label is carried to peer mirrors on other devices,
// list_agents shows it on remote rows, and send_fanout reaches local and
// remote agents in one call. Two real bundled daemons, two paired bridges.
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
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createRequire } from 'node:module';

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


const require = createRequire(new URL('../package.json', import.meta.url));
const Database = require('better-sqlite3');

async function mcpClient(port, registerArgs) {
  const client = new Client({ name: 'w2-e2e', version: '0.0.0' }, { capabilities: {} });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  const tool = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  const reg = await tool('register_agent', { agent_type: 'custom', agent_type_name: 'test', team: 'default', ...registerArgs });
  if (!reg.agent_id) throw new Error(`register failed: ${JSON.stringify(reg)}`);
  return { client, tool, reg };
}

test('peer federation: purpose labels travel to other devices and one fan-out reaches agents on both', { timeout: 120_000 }, async (t) => {
  if (!fs.existsSync(daemonEntry)) return t.skip(`bundled daemon missing: ${daemonEntry}`);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-w2-e2e-'));
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) { try { await close(); } catch { /* best effort */ } }
    fs.rmSync(base, { recursive: true, force: true });
  });

  const daemonA = await startDaemon(base, 'alpha');
  closers.push(() => daemonA.close());
  const daemonB = await startDaemon(base, 'beta');
  closers.push(() => daemonB.close());
  await ok(daemonA.port, 'POST', '/api/register', { name: 'local-lane', team: 'default', agent_type: 'custom' });
  // Set at session start, as the hook does with XATS_PURPOSE.
  await ok(daemonB.port, 'POST', '/api/register', { name: 'bob', team: 'default', agent_type: 'custom', purpose: 'lifecycle lane' });

  const dirA = path.join(base, 'peer-a');
  const dirB = path.join(base, 'peer-b');
  const quiet = () => {};
  const peerA = await startPeerRuntime({ stateDir: dirA, host: '127.0.0.1', port: 0, mdns: false, daemonPort: daemonA.port, daemonToken: '', onLog: quiet, federationSyncIntervalMs: 600_000 });
  closers.push(() => peerA.close());
  const peerB = await startPeerRuntime({ stateDir: dirB, host: '127.0.0.1', port: 0, mdns: false, daemonPort: daemonB.port, daemonToken: '', onLog: quiet, federationSyncIntervalMs: 600_000 });
  closers.push(() => peerB.close());
  const invitePath = path.join(base, 'peer.invite');
  await mainPeer(['invite', '--endpoint', `https://127.0.0.1:${peerA.peerPort}`, '--out', invitePath], { stateDir: dirA, log: quiet });
  const pairing = mainPeer(['pair', '--invite-file', invitePath, '--endpoint', `https://127.0.0.1:${peerB.peerPort}`], { stateDir: dirB, log: quiet });
  const pending = await waitFor(async () => (await callPeerControl({ stateDir: dirA, endpoint: '/pending' })).pending[0]);
  await mainPeer(['approve', pending.pendingId], { stateDir: dirA, log: quiet });
  await pairing;
  const sync = async () => { await peerA.federation.syncOnce(); await peerB.federation.syncOnce(); };

  const coord = await mcpClient(daemonA.port, { name: 'coord', purpose: 'coordinator' });
  closers.push(() => coord.client.close());

  // The remote row carries the remote label, not __peer_shadow__.
  const bobLine = await waitFor(async () => {
    await sync();
    const view = await coord.tool('list_agents', { device: 'beta' });
    return view.agents.find((line) => line.startsWith('bob ['));
  });
  assert.match(bobLine, /^bob \[[0-9a-f]{8}\] on beta: lifecycle lane \(remote, seen \d+s ago\)$/);
  // Compare the identity part only: the "seen Ns ago" age moves on between the
  // two reads (it crossed a second boundary on a loaded machine).
  const withoutAge = (line) => line.replace(/seen \d+s ago/, 'seen Ns ago');
  assert.deepEqual((await coord.tool('list_agents', { role: 'lifecycle' })).agents.map(withoutAge), [withoutAge(bobLine)], 'the label filters across devices');

  // A label changed on the remote side follows on the next sync.
  const bobClient = await mcpClient(daemonB.port, { name: 'bob' });
  closers.push(() => bobClient.client.close());
  assert.equal((await bobClient.tool('set_purpose', { purpose: 'liveness lane' })).ok, true);
  await waitFor(async () => {
    await sync();
    const view = await coord.tool('list_agents', { device: 'beta' });
    return view.agents.some((line) => /^bob \[.*: liveness lane \(remote/.test(line));
  });

  // Coordinator's own label reaches beta too.
  await waitFor(async () => {
    await sync();
    const view = await bobClient.tool('list_agents', { name: 'coord' });
    return view.agents.some((line) => /on alpha: coordinator \(remote/.test(line));
  });

  // One fan-out: a local agent and a remote one, each with its own part.
  const out = await coord.tool('send_fanout', {
    shared: 'Freeze merges until the deploy check passes.',
    recipients: [
      { to_agent_name: 'bob:beta', part: 'Run the round trip.' },
      { to_agent_name: 'local-lane', part: 'Hold the queue.' },
    ],
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  const atBob = await waitFor(async () => {
    await sync();
    const inbox = await ok(daemonB.port, 'GET', '/api/inbox?team=default&name=bob&since_event_id=0');
    return inbox.messages.find((m) => m.body.includes('Freeze merges'));
  });
  assert.equal(atBob.body, '[fan-out to 2 agents; shared part]\nFreeze merges until the deploy check passes.\n\n[your part]\nRun the round trip.');
  assert.equal(atBob.from_name, 'coord');
  assert.equal(atBob.from_device, 'alpha');
  const local = await ok(daemonA.port, 'GET', '/api/inbox?team=default&name=local-lane&since_event_id=0');
  assert.match(local.messages.at(-1).body, /Hold the queue\.$/);

  // Retention removed bob's mirror while bob was away; when the peer lists bob
  // again the mirror comes back instead of the bridge failing every sync.
  await coord.client.close();
  const dbA = new Database(path.join(base, 'daemon-alpha', 'data.db'));
  try { dbA.prepare(`DELETE FROM agents WHERE name='bob' AND device='beta'`).run(); }
  finally { dbA.close(); }
  for (const shadow of peerA.federation.shadows.values()) shadow.lastHeartbeatAt = 0;
  await waitFor(async () => {
    await sync();
    const roster = await ok(daemonA.port, 'GET', '/api/agents/all');
    return roster.agents.some((a) => a.name === 'bob' && a.device === 'beta' && a.purpose === 'liveness lane');
  });
});
