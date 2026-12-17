import './helpers/hermetic.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function nonLoopbackIPv4() {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const item of entries || []) {
      const family = typeof item.family === 'string' ? item.family : item.family === 4 ? 'IPv4' : 'IPv6';
      if (family === 'IPv4' && !item.internal && net.isIP(item.address) === 4) return item.address;
    }
  }
  return null;
}

/**
 * Prove the address is usable, not merely present: bind a listener on it and
 * connect back. An interface can exist while a hosted runner's firewall blocks
 * child processes from binding or connecting, and "an interface exists" is not
 * evidence that the E2E can run.
 */
async function canBindAndConnect(address) {
  return new Promise((resolve) => {
    const server = net.createServer();
    const timer = setTimeout(() => { try { server.close(); } catch {} resolve(false); }, 3000);
    server.once('error', () => { clearTimeout(timer); resolve(false); });
    server.listen(0, address, () => {
      const { port } = server.address();
      const socket = net.connect({ host: address, port });
      const done = (ok) => { clearTimeout(timer); try { socket.destroy(); } catch {}; try { server.close(); } catch {}; resolve(ok); };
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
    });
  });
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Owner channel across two real daemons (see manual-owner-two-daemon-e2e.mjs).
test('owner channel E2E: signed owner messages verify on both daemons, replies reach the relay, forgeries stay unverified', { timeout: 120_000 }, async (t) => {
  const address = nonLoopbackIPv4();
  if (!address) return t.skip('no non-loopback IPv4 interface for direct peer E2E');
  if (!(await canBindAndConnect(address))) return t.skip(`cannot bind+connect on ${address}`);
  const child = spawn(process.execPath, [path.join(repoRoot, 'test', 'manual-owner-two-daemon-e2e.mjs')], { cwd: repoRoot, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  assert.equal(code, 0, out);
  const proof = JSON.parse(out.split(/\r?\n/).find((line) => line.startsWith('{') && line.includes('"ok"')));
  assert.equal(proof.ok, true);
  assert.equal(proof.reply_routed, 'relay:left');
  assert.deepEqual(proof.forged_refused, ['not_the_pinned_owner', 'bad_owner_signature']);
});
