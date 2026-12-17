// The test environment is decided in one place (test/helpers/hermetic.mjs) and
// holds however the tests are started: through `npm test` or a direct
// `node --test <file>`, on a machine with an overlay trust source or without.
import './helpers/hermetic.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const testDir = path.join(root, 'test');

test('every test file imports the hermetic environment before anything else', () => {
  const offenders = fs.readdirSync(testDir)
    .filter((name) => name.endsWith('.test.mjs'))
    .filter((name) => {
      const firstImport = fs.readFileSync(path.join(testDir, name), 'utf8').split(/\r?\n/).find((line) => line.startsWith('import '));
      return firstImport !== "import './helpers/hermetic.mjs';";
    });
  assert.deepEqual(offenders, []);
});

test('a manual-pairing test file passes under a direct `node --test` while tunlion answers on PATH', { timeout: 120000 }, async (t) => {
  // A tunlion that answers like a live mesh member: without the hermetic
  // environment the peer runtime would take overlay-members trust from it and
  // refuse the manual pairing the file under test exercises.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-hermetic-bin-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const answers = path.join(bin, 'fake-tunlion.cjs');
  fs.writeFileSync(answers, `
const verb = process.argv[2];
const self = { ok: true, verb: 'addr', name: 'hermetic-host', overlayV6: 'fdf1:1af7:c30d::99', l3: { mode: 'kernel', state: 'ready' } };
const devices = { ok: true, schema: 2, verb: 'devices', data: { devices: [] } };
process.stdout.write(JSON.stringify(verb === 'addr' ? self : devices));
`);
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(bin, 'tunlion.cmd'), `@"${process.execPath}" "${answers}" %*\r\n`);
  } else {
    fs.writeFileSync(path.join(bin, 'tunlion'), `#!/bin/sh\nexec "${process.execPath}" "${answers}" "$@"\n`, { mode: 0o755 });
  }
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH || ''}` };
  // The parent's own hermetic settings must not be what makes the child pass.
  for (const key of ['XATS_TUNLION', 'XATS_TAILSCALE', 'XATS_OVERLAY_NAME', 'NODE_TEST_CONTEXT', 'NODE_OPTIONS']) delete env[key];
  const child = spawn(process.execPath, ['--test', '--test-reporter=tap', path.join(testDir, 'peer-runtime.test.mjs')], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { out += chunk; });
  const code = await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(code, 0, out.split('\n').filter((line) => /^not ok|error|# (pass|fail)/.test(line)).join('\n'));
  assert.match(out, /^# fail 0$/m);
});
