// Read receipts, activity, typed fields and task reports across two real
// daemons joined by two paired peer bridges.
//
// alice lives on daemon "alpha" (an MCP session), bob on daemon "beta". A read
// is the recipient's own implicit inbox read on ITS daemon; the sender sees it
// on its own daemon once beta's bridge reports it, by push (the arrival wake,
// no sync tick) or, when beta cannot dial alpha, on alpha's pull.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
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
  throw lastError || new Error('coordination_peer_e2e_timeout');
}

async function startDaemon(base, device) {
  const dir = path.join(base, `daemon-${device}`);
  fs.mkdirSync(dir, { recursive: true });
  const port = await freePort();
  const logs = [];
  const child = spawn(process.execPath, [daemonEntry, 'daemon', '--port', String(port), '--host', '127.0.0.1',
    '--db', path.join(dir, 'data.db'), '--pid-file', path.join(dir, 'daemon.pid'), '--device', device, '--no-loopback-companion'], {
    env: { ...process.env, CROSS_AGENT_TEAMS_MCP_HOME: dir, CROSS_AGENT_TEAMS_MCP_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (data) => logs.push(data.toString()));
  child.stderr.on('data', (data) => logs.push(data.toString()));
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(logs.join(''));
    return (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) })).ok;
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

async function mcpAgent(port, name) {
  const client = new Client({ name: `coord-peer-${name}`, version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  const call = async (tool, args = {}) => JSON.parse((await client.callTool({ name: tool, arguments: args })).content[0].text);
  const reg = await call('register_agent', { name, team: 'default', agent_type: 'custom', agent_type_name: 'coord-test' });
  assert.equal(reg.name, name, JSON.stringify(reg));
  return { id: reg.agent_id, call, close: () => client.close() };
}

test('peer federation carries read receipts, activity, typed fields and task reports', { timeout: 150_000 }, async (t) => {
  if (!fs.existsSync(daemonEntry)) return t.skip(`bundled daemon missing: ${daemonEntry}`);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-coord-peer-'));
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) { try { await close(); } catch { /* best effort */ } }
    fs.rmSync(base, { recursive: true, force: true });
  });

  const daemonA = await startDaemon(base, 'alpha');
  closers.push(() => daemonA.close());
  const daemonB = await startDaemon(base, 'beta');
  closers.push(() => daemonB.close());
  const alice = await mcpAgent(daemonA.port, 'alice');
  closers.push(alice.close);
  await ok(daemonA.port, 'POST', '/api/register', { name: 'carol', team: 'default', agent_type: 'custom' });
  const bob = await ok(daemonB.port, 'POST', '/api/register', { name: 'bob', team: 'default', agent_type: 'custom' });

  const dirA = path.join(base, 'peer-a');
  const dirB = path.join(base, 'peer-b');
  const quiet = () => {};
  // A sync tick far longer than the test: what arrives inside it came from the
  // arrival wake, or from a sync the test runs itself.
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
  const bobAtA = await waitFor(async () => {
    await sync();
    const roster = await ok(daemonA.port, 'GET', '/api/agents/all');
    const shadowB = (await ok(daemonB.port, 'GET', '/api/agents/all')).agents.some((a) => a.name === 'alice' && a.device === 'alpha');
    return shadowB && roster.agents.find((a) => a.name === 'bob' && a.device === 'beta');
  });

  const atBob = async (bodyText) => waitFor(async () => {
    const inbox = await ok(daemonB.port, 'GET', '/api/inbox?team=default&name=bob&since_event_id=0');
    return inbox.messages.find((m) => m.body === bodyText);
  }, 10_000);
  // bob's own read: the implicit inbox read on beta, the same service get_inbox runs.
  const bobReads = () => ok(daemonB.port, 'GET', '/api/inbox?team=default&name=bob');

  await t.test('typed fields cross the bridge; a read on beta reaches the sender on alpha by push', async () => {
    const sent = await alice.call('send_message', { to_agent_name: 'bob:beta', body: 'review please', fields: { pr: 7, branch: 'work/x', commit: 'deadbeef' } });
    assert.ok(sent.message_id, JSON.stringify(sent));
    const arrived = await atBob('review please');
    assert.deepEqual(arrived.fields, { pr: 7, branch: 'work/x', commit: 'deadbeef' });
    assert.equal(arrived.from_name, 'alice');
    assert.deepEqual((await alice.call('get_delivery_status', { message_id: sent.message_id })).reads, [], 'not read yet');

    const t0 = Date.now();
    await bobReads();
    // No sync here: beta's bridge wakes on the read and pushes the receipt.
    const status = await waitFor(async () => {
      const s = await alice.call('get_delivery_status', { message_id: sent.message_id });
      return s.reads.length ? s : null;
    }, 5_000);
    assert.ok(Date.now() - t0 < 3_000, `receipt took ${Date.now() - t0} ms`);
    assert.equal(status.reads[0].agent_id, bobAtA.agent_id, 'the read is bob\'s, as alpha knows him');
    assert.equal(status.recipients[0].read_at, status.reads[0].read_at);
    assert.equal(peerB.federation.ledger.pendingReceipts(peerA.federation.identity.deviceId).length, 0, 'beta no longer owes it');
  });

  await t.test('a peer alpha can dial but that cannot dial alpha: alpha collects the receipt on its pull', async () => {
    const original = peerB.federation.pushReceipts.bind(peerB.federation);
    peerB.federation.pushReceipts = async () => 0;
    try {
      const sent = await alice.call('send_message', { to_agent_name: 'bob:beta', body: 'pull path' });
      await atBob('pull path');
      await bobReads();
      await delay(300);
      assert.deepEqual((await alice.call('get_delivery_status', { message_id: sent.message_id })).reads, [], 'not pushed');
      assert.equal(peerB.federation.ledger.pendingReceipts(peerA.federation.identity.deviceId).length, 1);
      await peerA.federation.syncOnce();
      const status = await alice.call('get_delivery_status', { message_id: sent.message_id });
      assert.equal(status.reads.length, 1);
      assert.equal(status.reads[0].agent_id, bobAtA.agent_id);
      assert.equal(peerB.federation.ledger.pendingReceipts(peerA.federation.identity.deviceId).length, 0, 'acked on the pull');
    } finally {
      peerB.federation.pushReceipts = original;
    }
  });

  await t.test('a peer cannot mark read mail that was not sent to its own agents', async () => {
    const toCarol = await alice.call('send_message', { to_agent_name: 'carol', body: 'local only' });
    const result = await peerA.federation.acceptReceipts(
      { receipts: [{ message_id: toCarol.message_id, read_at: new Date().toISOString() }] },
      { deviceId: peerB.federation.identity.deviceId },
    );
    assert.equal(result.ok, true);
    assert.deepEqual((await alice.call('get_delivery_status', { message_id: toCarol.message_id })).reads, []);
  });

  await t.test('activity reported on beta shows on bob\'s row on alpha', async () => {
    await ok(daemonB.port, 'POST', '/api/activity', { agent_id: bob.agent_id, source: 'claude-mod', state: 'busy', tool: 'Edit' });
    const row = await waitFor(async () => {
      await sync();
      const found = (await alice.call('list_agents', { verbose: true })).agents.find((a) => a.agent_id === bobAtA.agent_id);
      return found?.activity?.last_tool === 'Edit' ? found : null;
    });
    assert.equal(row.activity.state, 'busy');
    assert.equal(row.activity.source, 'peer');
    const sent = await alice.call('send_message', { to_agent_name: 'bob:beta', body: 'are you busy' });
    assert.equal(sent.recipient_activity.state, 'busy');
    assert.equal(sent.recipient_activity.last_tool, 'Edit');
  });

  await t.test('a remote assignee reports a task state by message', async () => {
    const task = await alice.call('create_task', { title: 'cross-device task', assignee: 'bob:beta', fields: { branch: 'w1/x' } });
    assert.equal(task.assignee.agent_id, bobAtA.agent_id);
    const notice = await waitFor(async () => {
      const inbox = await ok(daemonB.port, 'GET', '/api/inbox?team=default&name=bob&since_event_id=0');
      return inbox.messages.find((m) => m.fields?.task_id === task.task_id);
    }, 10_000);
    assert.equal(notice.fields.branch, 'w1/x');
    const report = await ok(daemonB.port, 'POST', '/api/send', {
      from: { team: 'default', name: 'bob' },
      to: { name: 'alice:alpha' },
      body: 'done, merged',
      fields: { task_id: task.task_id, task_state: 'done', pr: 9 },
    });
    assert.equal(report.task_update, undefined, 'beta does not hold the task');
    const done = await waitFor(async () => {
      const current = await alice.call('get_task', { task_id: task.task_id });
      return current.state === 'done' ? current : null;
    }, 10_000);
    const last = done.history.at(-1);
    assert.equal(last.actor.agent_id, bobAtA.agent_id);
    assert.ok(last.via_message_id);
  });
});
