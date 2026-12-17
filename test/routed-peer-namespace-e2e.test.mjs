import './helpers/hermetic.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function namespaceCapability() {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function' || process.getuid() !== 0) return 'requires Linux root with network namespace capability';
  const probe = `xptest${process.pid.toString(36).slice(-6)}`;
  const added = spawnSync('ip', ['netns', 'add', probe], { encoding: 'utf8' });
  if (added.status !== 0) return (added.stderr || added.error?.message || 'ip netns add failed').trim();
  spawnSync('ip', ['netns', 'del', probe], { encoding: 'utf8' });
  return null;
}

test('routed invite E2E: isolated peer subnets pair and federate through a router namespace', { timeout: 120_000 }, async (t) => {
  const unavailable = namespaceCapability();
  if (unavailable) return t.skip(unavailable);
  const child = spawn(process.execPath, [path.join(repoRoot, 'test', 'manual-routed-peer-e2e.mjs')], {
    cwd: repoRoot,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGTERM');
  });
  const stdout = [];
  const stderr = [];
  child.stdout.on('data', (data) => stdout.push(data.toString()));
  child.stderr.on('data', (data) => stderr.push(data.toString()));
  const result = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  const output = stdout.join('');
  assert.equal(result.code, 0, `routed E2E exited ${result.signal || result.code}:\n${output}\n${stderr.join('')}`);
  const proofLine = output.split(/\r?\n/).find((line) => line.trim().startsWith('{') && line.includes('"ok"'));
  assert.ok(proofLine, `expected machine-readable routed E2E proof:\n${output}`);
  const proof = JSON.parse(proofLine);
  assert.equal(proof.ok, true);
  assert.match(proof.topology, /distinct subnets via a forwarding router/);
  assert.match(proof.topology, /own hostname and PID namespace/);
  assert.match(proof.routeAtoB, /via 10\.245\./);
  assert.match(proof.routeBtoA, /via 10\.246\./);
  assert.deepEqual(proof.hostNames, ['xats-peer-left', 'xats-peer-right']);
  for (const url of proof.peerEndpoints) {
    assert.doesNotMatch(url, /127\.0\.0\.1|\[::1\]/, `peer endpoint must be a routed address: ${url}`);
  }
  for (const [leg, bytes] of Object.entries(proof.routerTransitBytes)) {
    assert.ok(bytes > 0, `router leg ${leg} must carry transit bytes, saw ${bytes}`);
  }
  assert.equal(proof.delivery, 'message across two routed namespaces');
  assert.equal(proof.filament, false);
});

// An interrupted run leaves nothing behind: no namespace, no process inside
// one, no veth, no scratch directory. SIGKILL is the case no in-process handler
// can catch (the sentinel cleans up); SIGTERM runs the handler.
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const netnsNames = () => (spawnSync('ip', ['netns', 'list'], { encoding: 'utf8' }).stdout || '')
  .split('\n').map((line) => line.split(/\s+/)[0]).filter(Boolean);
const linkExists = (name) => spawnSync('ip', ['link', 'show', name], { stdio: 'ignore' }).status === 0;

for (const signal of ['SIGKILL', 'SIGTERM']) {
  test(`routed E2E teardown: a run interrupted by ${signal} leaves no namespace, process, link or scratch dir`, { timeout: 120_000 }, async (t) => {
    const unavailable = namespaceCapability();
    if (unavailable) return t.skip(unavailable);
    const readyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xats-routed-teardown-')), 'ready.json');
    t.after(() => fs.rmSync(path.dirname(readyFile), { recursive: true, force: true }));
    const child = spawn(process.execPath, [path.join(repoRoot, 'test', 'manual-routed-peer-e2e.mjs')], {
      cwd: repoRoot,
      env: { ...process.env, XATS_ROUTED_E2E_READY_FILE: readyFile },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (data) => { stderr += data; });
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
    const exited = new Promise((resolve) => child.once('exit', resolve));

    const deadline = Date.now() + 90_000;
    while (!fs.existsSync(readyFile)) {
      if (child.exitCode !== null) throw new Error(`routed E2E ended before it was up:\n${stderr}`);
      if (Date.now() > deadline) throw new Error('routed E2E never came up');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const state = JSON.parse(fs.readFileSync(readyFile, 'utf8'));
    assert.ok(state.pids.length >= 4, `daemons and peers run in the namespaces: ${state.pids}`);
    assert.ok(state.namespaces.every((name) => netnsNames().includes(name)));

    child.kill(signal);
    await exited;
    const leftovers = () => ({
      namespaces: state.namespaces.filter((name) => netnsNames().includes(name)),
      pids: state.pids.filter(alive),
      links: state.links.filter(linkExists),
      dir: fs.existsSync(state.base),
    });
    const clean = { namespaces: [], pids: [], links: [], dir: false };
    // The sentinel notices the owner's death within a second; allow for load.
    const until = Date.now() + 15_000;
    while (Date.now() < until && JSON.stringify(leftovers()) !== JSON.stringify(clean)) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.deepEqual(leftovers(), clean);
  });
}
