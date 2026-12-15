import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'daemon', 'dist', 'cli.js');

function findDeps() {
  for (const dir of [process.env.XATS_SETUP_TEST_DEPS, path.join(os.homedir(), '.xats', 'daemon', 'node_modules')].filter(Boolean)) {
    try { if (fs.statSync(path.join(dir, 'fastify')).isDirectory()) return dir; } catch { /* next */ }
  }
  return null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

async function startDaemon({ device = null, timeoutMs = 20_000, root = null } = {}) {
  const deps = findDeps();
  if (!deps) return { skip: 'daemon dependencies not installed (set XATS_SETUP_TEST_DEPS)' };
  if (root === null) {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-label-'));
    fs.symlinkSync(deps, path.join(root, 'node_modules'), 'dir');
    fs.copyFileSync(CLI, path.join(root, 'cli.js'));
  }
  const cli = path.join(root, 'cli.js');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const port = await freePort();
  const args = [cli, 'daemon', '--port', String(port), '--db', path.join(root, 'data.db')];
  if (device !== null) args.push('--device', device);
  const proc = spawn(process.execPath, args, {
    env: { ...process.env, CROSS_AGENT_TEAMS_MCP_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  proc.stderr.on('data', (c) => { stderr += String(c); });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`daemon exited early (code ${proc.exitCode})\n--- stderr ---\n${stderr.slice(-1500)}`);
    }
    try { const res = await fetch(`${base}/health`); if (res.ok) return { proc, base, stderr, root }; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  proc.kill('SIGKILL');
  throw new Error(`daemon never became healthy\n--- stderr ---\n${stderr.slice(-1500)}`);
}

test('the daemon starts from the hostname alone, whatever the host is called', { timeout: 60_000 }, async (t) => {
  // Regression: a 67-character macOS runner hostname made resolveLocalDeviceLabel
  // throw invalid_device_label, so the daemon exited before serving anything. A
  // hostname is not a contract; it must never prevent startup.
  const started = await startDaemon();
  if (started.skip) return t.skip(started.skip);
  t.after(() => started.proc.kill('SIGKILL'));
  const health = await fetch(`${started.base}/health`).then((r) => r.json());
  assert.equal(health.ok, true);
  assert.ok(health.uptime_seconds !== undefined);
});

test('an explicit unusable device label is still refused', { timeout: 60_000 }, async (t) => {
  // Explicit labels remain a contract: the caller asked for this name, so a
  // silent rename would be worse than a clear failure.
  const deps = findDeps();
  if (!deps) return t.skip('daemon dependencies not installed (set XATS_SETUP_TEST_DEPS)');
  await assert.rejects(() => startDaemon({ device: 'x'.repeat(80), timeoutMs: 15_000 }), /invalid_device_label|exited early/);
});

async function stop(proc) {
  if (proc.exitCode !== null) return;
  const exited = new Promise((resolve) => proc.once('exit', resolve));
  proc.kill('SIGTERM');
  await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
  if (proc.exitCode === null) proc.kill('SIGKILL');
}

async function post(base, pathname, body) {
  const res = await fetch(`${base}${pathname}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, data: await res.json() };
}

test('the derived device label is the short hostname, not a provider FQDN', { timeout: 60_000 }, async (t) => {
  const started = await startDaemon();
  if (started.skip) return t.skip(started.skip);
  t.after(() => started.proc.kill('SIGKILL'));
  const health = await fetch(`${started.base}/health`).then((r) => r.json());
  const short = os.hostname().split('.')[0].trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  if (short.length > 0 && short.length <= 64) assert.equal(health.device, short);
  assert.ok(!health.device.includes('.'));
});

test('changing the device label keeps every local identity (session key, agent id, mailbox)', { timeout: 60_000 }, async (t) => {
  const first = await startDaemon({ device: 'old-label' });
  if (first.skip) return t.skip(first.skip);
  t.after(() => { first.proc.kill('SIGKILL'); });
  const reg = await post(first.base, '/api/register', { name: 'keeper', team: 'default', agent_type: 'custom', session_key: 'sess-keeper' });
  assert.equal(reg.status, 200);
  const other = await post(first.base, '/api/register', { name: 'sender', team: 'default', agent_type: 'custom' });
  assert.equal(other.status, 200);
  const sent = await post(first.base, '/api/send', { from: { team: 'default', name: 'sender' }, to: { team: 'default', name: 'keeper' }, body: 'kept across relabel', auto_poke: false });
  assert.equal(sent.status, 200);
  await stop(first.proc);

  const second = await startDaemon({ device: 'new-label', root: first.root });
  t.after(() => second.proc.kill('SIGKILL'));
  const health = await fetch(`${second.base}/health`).then((r) => r.json());
  assert.equal(health.device, 'new-label');
  const again = await post(second.base, '/api/register', { name: 'keeper', team: 'default', agent_type: 'custom', session_key: 'sess-keeper' });
  assert.equal(again.data.agent_id, reg.data.agent_id, 'same session keeps the same agent id');
  assert.equal(again.data.name, 'keeper', 'no suffixed second identity');
  const who = await post(second.base, '/api/whoami', { agent_id: reg.data.agent_id });
  assert.equal(who.data.device, 'new-label');
  const inbox = await fetch(`${second.base}/api/inbox?team=default&name=keeper&since_event_id=0`).then((r) => r.json());
  assert.ok(inbox.messages.some((m) => m.body === 'kept across relabel'), 'mailbox survives');
  const roster = await fetch(`${second.base}/api/agents/all`).then((r) => r.json());
  assert.ok(roster.agents.every((a) => a.device === 'new-label'), 'no row stranded under the old label');
});

test('a loopback register may name another device only for a peer shadow', { timeout: 60_000 }, async (t) => {
  const started = await startDaemon({ device: 'home' });
  if (started.skip) return t.skip(started.skip);
  t.after(() => started.proc.kill('SIGKILL'));
  const spoof = await post(started.base, '/api/register', { name: 'mallory', team: 'default', agent_type: 'custom', device: 'elsewhere' });
  assert.equal(spoof.status, 400);
  assert.equal(spoof.data.error, 'device_spoofing_from_loopback');
  const bad = await post(started.base, '/api/register', { name: 'x', team: 'default', role: '__peer_shadow__', agent_type: 'custom', device: 'has:colon' });
  assert.equal(bad.data.error, 'invalid_device_label');
  const shadow = await post(started.base, '/api/register', { name: 'bob', team: 'default', role: '__peer_shadow__', agent_type: 'custom', agent_type_name: 'xats-peer-shadow', device: 'elsewhere' });
  assert.equal(shadow.status, 200);
  const local = await post(started.base, '/api/register', { name: 'alice', team: 'default', agent_type: 'custom' });
  assert.equal(local.status, 200);
  // Same name on two devices: bare name prefers the local holder, name:device is exact.
  await post(started.base, '/api/register', { name: 'bob', team: 'default', agent_type: 'custom' });
  const bare = await post(started.base, '/api/send', { from: { team: 'default', name: 'alice' }, to: { team: 'default', name: 'bob' }, body: 'b', auto_poke: false });
  const exact = await post(started.base, '/api/send', { from: { team: 'default', name: 'alice' }, to: { team: 'default', name: 'bob:elsewhere' }, body: 'e', auto_poke: false });
  assert.equal(exact.status, 200);
  assert.equal(exact.data.recipients[0], shadow.data.agent_id);
  assert.notEqual(bare.data.recipients[0], shadow.data.agent_id);
  // Only remote holders of a name, more than one: refused with candidates.
  await post(started.base, '/api/register', { name: 'carol', team: 'default', role: '__peer_shadow__', agent_type: 'custom', device: 'one' });
  await post(started.base, '/api/register', { name: 'carol', team: 'default', role: '__peer_shadow__', agent_type: 'custom', device: 'two' });
  const ambiguous = await post(started.base, '/api/send', { from: { team: 'default', name: 'alice' }, to: { team: 'default', name: 'carol' }, body: 'c', auto_poke: false });
  assert.equal(ambiguous.data.error, 'ambiguous_address');
  assert.deepEqual(ambiguous.data.candidates.map((c) => c.device).sort(), ['one', 'two']);
});
