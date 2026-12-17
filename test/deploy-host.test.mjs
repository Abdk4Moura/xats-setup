// scripts/deploy-host.sh: a self-reverting deploy must never undo a newer one.
//
// 2026-12-17 incident: a deploy failed its check and was reverted by hand,
// but its watchdog stayed armed. A second deploy was then confirmed. Fifteen
// minutes later the first deploy's watchdog fired and restored its old backup,
// database included, over the confirmed deploy, losing the mail in between
// (docs/deploy.md). These tests run the real script against a fake host home,
// with systemctl stubbed and a fake build, and a watchdog of a few seconds.
import './helpers/hermetic.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const script = path.join(repo, 'scripts', 'deploy-host.sh');
const unix = process.platform !== 'win32';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function host(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-deploy-host-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const x = path.join(home, '.xats');
  write(path.join(x, 'daemon/node_modules/xats-daemon/dist/cli.js'), 'build:original\n');
  write(path.join(x, 'peer/lib/peer-runtime.mjs'), 'peer:original\n');
  write(path.join(x, 'peer/peer.mjs'), 'entry:original\n');
  write(path.join(x, 'claude-mod/hooks/register.js'), 'mod:original\n');
  write(path.join(x, 'xats-hook.mjs'), 'hook:original\n');
  write(path.join(x, 'manifest.json'), '{"version":"0.0.1","components":["claude"]}\n');
  write(path.join(home, '.claude/settings.json'), '{}\n');
  write(path.join(home, '.cross-agent-teams-mcp/data.db'), 'db:original\n');
  // systemctl is a no-op; the daemon and peer "restart" by doing nothing.
  const bin = path.join(root, 'bin');
  write(path.join(bin, 'systemctl'), '#!/bin/sh\n[ "$2" = cat ] && exit 1\nexit 0\n');
  fs.chmodSync(path.join(bin, 'systemctl'), 0o755);
  const env = { ...process.env, HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const build = (name) => {
    const snap = path.join(root, `snap-${name}`);
    write(path.join(snap, 'daemon/dist/cli.js'), `build:${name}\n`);
    write(path.join(snap, 'lib/peer.mjs'), "const RUNTIME_FILES = [\n  'peer-runtime.mjs',\n];\n");
    write(path.join(snap, 'lib/peer-runtime.mjs'), `peer:${name}\n`);
    write(path.join(snap, 'assets/peer/peer.mjs'), `entry:${name}\n`);
    // The installer's claude component is not under test: it stands in.
    write(path.join(snap, 'install.mjs'), "process.exit(0)\n");
    return snap;
  };
  const deploy = (snap, stamp, revertAfter) => {
    const r = spawnSync('bash', [script, snap, stamp, String(revertAfter)], { env, encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const bk = r.stdout.trim().split('\n').pop();
    assert.ok(bk.startsWith(path.join(x, 'backups', 'deploy-')) && bk.endsWith(`-${stamp}`), bk);
    return bk;
  };
  const live = () => ({
    build: fs.readFileSync(path.join(x, 'daemon/node_modules/xats-daemon/dist/cli.js'), 'utf8').trim(),
    db: fs.readFileSync(path.join(home, '.cross-agent-teams-mcp/data.db'), 'utf8').trim(),
  });
  const setDb = (text) => fs.writeFileSync(path.join(home, '.cross-agent-teams-mcp/data.db'), `${text}\n`);
  const revertByHand = (bk) => spawnSync('bash', [path.join(bk, 'revert.sh')], { env, encoding: 'utf8' });
  return { deploy, build, live, setDb, revertByHand, home };
}

test('a stale watchdog does not revert a newer confirmed deploy', { skip: !unix && 'bash deploy script: Linux and macOS hosts', timeout: 60_000 }, async (t) => {
  const h = host(t);
  // Deploy 1 fails its check and is reverted by hand; its watchdog stays armed.
  const first = h.deploy(h.build('first'), '20261217T091932Z', 3);
  h.revertByHand(first);
  assert.deepEqual(h.live(), { build: 'build:original', db: 'db:original' });
  // Deploy 2 passes and is confirmed; new mail lands in its database.
  const second = h.deploy(h.build('second'), '20261217T092223Z', 4);
  fs.writeFileSync(path.join(second, 'CONFIRMED'), '');
  h.setDb('db:mail after the confirmed deploy');
  await delay(6000);
  assert.deepEqual(h.live(), { build: 'build:second', db: 'db:mail after the confirmed deploy' },
    'deploy 1 watchdog fired and must have left deploy 2 alone');
});

test('a watchdog stands down when a later deploy exists, even if it was never reverted by hand', { skip: !unix && 'bash deploy script: Linux and macOS hosts', timeout: 60_000 }, async (t) => {
  const h = host(t);
  h.deploy(h.build('first'), '20261217T100000Z', 3);
  const second = h.deploy(h.build('second'), '20261217T100100Z', 4);
  fs.writeFileSync(path.join(second, 'CONFIRMED'), '');
  h.setDb('db:newer');
  await delay(6000);
  assert.deepEqual(h.live(), { build: 'build:second', db: 'db:newer' });
});

test('an unconfirmed deploy is still reverted by its own watchdog, and a revert by hand refuses an older backup', { skip: !unix && 'bash deploy script: Linux and macOS hosts', timeout: 60_000 }, async (t) => {
  const h = host(t);
  // A backup directory in the 2026-12-17 naming (<build>-<time>) sorts after
  // the timed names; it must not make a new deploy look stale.
  fs.mkdirSync(path.join(h.home, '.xats', 'backups', 'deploy-d88167f-20261217T134811Z'), { recursive: true });
  const only = h.deploy(h.build('lone'), '20261217T110000Z', 3);
  assert.equal(h.live().build, 'build:lone');
  await delay(6000);
  assert.deepEqual(h.live(), { build: 'build:original', db: 'db:original' }, 'the lone deploy was reverted');
  assert.ok(fs.existsSync(path.join(only, 'REVERTED')));

  const older = h.deploy(h.build('a'), '20261217T120000Z', 4);
  const newer = h.deploy(h.build('b'), '20261217T120100Z', 4);
  fs.writeFileSync(path.join(newer, 'CONFIRMED'), '');
  const refused = h.revertByHand(older);
  assert.notEqual(refused.status, 0);
  assert.equal(h.live().build, 'build:b');
  assert.match(fs.readFileSync(path.join(older, 'revert.log'), 'utf8'), /later deploy/);
});
