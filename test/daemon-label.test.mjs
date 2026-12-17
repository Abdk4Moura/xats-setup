import './helpers/hermetic.mjs';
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

async function startDaemon({ device = null, timeoutMs = 20_000, root = null, env = { XATS_OVERLAY_NAME: 'off' } } = {}) {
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
    env: { ...process.env, CROSS_AGENT_TEAMS_MCP_HOME: home, ...env },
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

test('with no overlay, the derived device label is the short hostname, not a provider FQDN', { timeout: 60_000 }, async (t) => {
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
  // A bare name held only on another device resolves there.
  const remoteOnly = await post(started.base, '/api/send', { from: { team: 'default', name: 'alice' }, to: { team: 'default', name: 'bob' }, body: 'r', auto_poke: false });
  assert.equal(remoteOnly.data.recipients?.[0], shadow.data.agent_id);
  // Same live name on two devices: a bare name never silently picks this
  // device; it is refused with both candidates. name:device is exact.
  const localBob = await post(started.base, '/api/register', { name: 'bob', team: 'default', agent_type: 'custom' });
  const bare = await post(started.base, '/api/send', { from: { team: 'default', name: 'alice' }, to: { team: 'default', name: 'bob' }, body: 'b', auto_poke: false });
  assert.equal(bare.data.error, 'ambiguous_address');
  assert.deepEqual(bare.data.candidates.map((c) => c.device).sort(), ['elsewhere', 'home']);
  const exact = await post(started.base, '/api/send', { from: { team: 'default', name: 'alice' }, to: { team: 'default', name: 'bob:elsewhere' }, body: 'e', auto_poke: false });
  assert.equal(exact.status, 200);
  assert.equal(exact.data.recipients[0], shadow.data.agent_id);
  const exactLocal = await post(started.base, '/api/send', { from: { team: 'default', name: 'alice' }, to: { team: 'default', name: 'bob:home' }, body: 'l', auto_poke: false });
  assert.equal(exactLocal.data.recipients[0], localBob.data.agent_id);
  // Only remote holders of a name, more than one: refused with candidates.
  await post(started.base, '/api/register', { name: 'carol', team: 'default', role: '__peer_shadow__', agent_type: 'custom', device: 'one' });
  await post(started.base, '/api/register', { name: 'carol', team: 'default', role: '__peer_shadow__', agent_type: 'custom', device: 'two' });
  const ambiguous = await post(started.base, '/api/send', { from: { team: 'default', name: 'alice' }, to: { team: 'default', name: 'carol' }, body: 'c', auto_poke: false });
  assert.equal(ambiguous.data.error, 'ambiguous_address');
  assert.deepEqual(ambiguous.data.candidates.map((c) => c.device).sort(), ['one', 'two']);
});

// A fake overlay CLI that prints `output`, kept in `<binary>.out` so a test can
// change the answer between runs. The daemon runs the overlay binary directly,
// without a shell. On POSIX the fake is a shell script. Windows runs only real
// executables that way, so there the fake is a copy of node.exe named after
// the overlay, answered by a preload (FAKE_OVERLAY_ENV) before any script loads.
const FAKE_OVERLAY_PRELOAD = path.join(os.tmpdir(), `xats-fake-overlay-${process.pid}.cjs`);
fs.writeFileSync(FAKE_OVERLAY_PRELOAD, [
  "const path = require('node:path'), fs = require('node:fs');",
  "if (/^(tunlion|tailscale)(\\.exe)?$/i.test(path.basename(process.execPath))) {",
  "  process.stdout.write(fs.readFileSync(process.execPath + '.out', 'utf8'));",
  '  process.exit(0);',
  '}',
].join('\n'));
process.on('exit', () => { try { fs.rmSync(FAKE_OVERLAY_PRELOAD, { force: true }); } catch { /* best effort */ } });
// NODE_OPTIONS treats a backslash as an escape, so the Windows path goes in
// with forward slashes, which Windows accepts.
const FAKE_OVERLAY_ENV = process.platform === 'win32'
  ? { NODE_OPTIONS: `--require "${FAKE_OVERLAY_PRELOAD.replaceAll('\\', '/')}"` } : {};

function fakeOverlay(dir, name, output) {
  const file = process.platform === 'win32' ? path.join(dir, `${name}.exe`) : path.join(dir, name);
  if (process.platform === 'win32') fs.copyFileSync(process.execPath, file);
  else fs.writeFileSync(file, '#!/bin/sh\ncat "$0.out"\n', { mode: 0o755 });
  fs.writeFileSync(`${file}.out`, `${output}\n`);
  return file;
}

test('the default device label is the overlay name for this device (tunlion, then tailscale), and survives the overlay being down', { timeout: 90_000 }, async (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-overlay-bin-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const tunlion = fakeOverlay(bin, 'tunlion', '{"ok":true,"verb":"addr","name":"build-1","overlayV6":"fdf1:1af7:c30d::1","l3":{"mode":"kernel","state":"ready"}}');
  const first = await startDaemon({ env: { ...FAKE_OVERLAY_ENV, XATS_OVERLAY_NAME: 'on', XATS_TUNLION: 'on', XATS_TUNLION_BIN: tunlion, XATS_TAILSCALE: 'off', XATS_TUNLION_SUDO: 'off' } });
  if (first.skip) return t.skip(first.skip);
  assert.equal((await fetch(`${first.base}/health`).then((r) => r.json())).device, 'build-1');
  first.proc.kill('SIGKILL');
  await new Promise((r) => first.proc.once('exit', r));
  // tunlion installed but its daemon not answering: the last name is kept.
  fs.writeFileSync(`${tunlion}.out`, '{"ok":true,"name":"build-1","overlayV6":"fdf1::9","l3":{"mode":"none","state":"down"}}\n');
  const again = await startDaemon({ root: first.root, env: { ...FAKE_OVERLAY_ENV, XATS_OVERLAY_NAME: 'on', XATS_TUNLION: 'on', XATS_TUNLION_BIN: tunlion, XATS_TAILSCALE: 'off', XATS_TUNLION_SUDO: 'off' } });
  t.after(() => again.proc.kill('SIGKILL'));
  assert.equal((await fetch(`${again.base}/health`).then((r) => r.json())).device, 'build-1');
  // tailscale names it when tunlion is absent.
  const tailscale = fakeOverlay(bin, 'tailscale', '{"BackendState":"Running","Self":{"HostName":"Abduls-MacBook","DNSName":"mac.tail1234.ts.net."}}');
  const ts = await startDaemon({ env: { ...FAKE_OVERLAY_ENV, XATS_OVERLAY_NAME: 'on', XATS_TUNLION: 'off', XATS_TAILSCALE: 'on', XATS_TAILSCALE_BIN: tailscale } });
  t.after(() => ts.proc.kill('SIGKILL'));
  assert.equal((await fetch(`${ts.base}/health`).then((r) => r.json())).device, 'mac');
  // An explicit --device still wins.
  const explicit = await startDaemon({ device: 'chosen', env: { ...FAKE_OVERLAY_ENV, XATS_OVERLAY_NAME: 'on', XATS_TUNLION_BIN: tunlion, XATS_TAILSCALE_BIN: tailscale } });
  t.after(() => explicit.proc.kill('SIGKILL'));
  assert.equal((await fetch(`${explicit.base}/health`).then((r) => r.json())).device, 'chosen');
});
