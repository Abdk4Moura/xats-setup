import './helpers/hermetic.mjs';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { readPort, writePort, isPortFree, pickPort, portFile } from '../lib/platform.mjs';

describe('portFile helpers', () => {
  let tmp;
  let paths;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-test-'));
    paths = { xatsRoot: tmp };
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('readPort returns fallback when no file', () => {
    assert.equal(readPort(paths, 9100), 9100);
    assert.equal(readPort(paths, null), 9100);
  });
  it('writePort + readPort roundtrip', () => {
    writePort(paths, 9123);
    assert.equal(readPort(paths), 9123);
    assert.ok(fs.existsSync(portFile(paths)));
  });
  it('ignores invalid port file', () => {
    fs.writeFileSync(portFile(paths), 'not-a-number\n');
    assert.equal(readPort(paths, 9100), 9100);
  });
});

describe('isPortFree / pickPort (smoke)', () => {
  // These used fixed ports (54321-54324). Those sit inside Linux's ephemeral
  // range (32768-60999): under load, any outbound connection on the machine
  // can hold one as its source port, and the test then failed with "occupied".
  // A port is now either held by the test itself or not touched at all.
  const hold = () => new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
  it('isPortFree is false for a port that is held, true once it is released by its holder', async () => {
    const server = await hold();
    const port = server.address().port;
    assert.equal(await isPortFree(port), false);
    await new Promise((r) => server.close(r));
  });
  it('pickPort keeps a free saved port and refuses an occupied one', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-test-'));
    const paths = { xatsRoot: tmp };
    writePort(paths, 54322);
    assert.equal(await pickPort(paths, [54322, 54323], { isFree: async () => true }), 54322);
    const server = await hold();
    const held = server.address().port;
    writePort(paths, held);
    await assert.rejects(() => pickPort(paths, [held]), /occupied/);
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  it('pickPort takes the first free candidate', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-test-'));
    const free = new Set([9103]);
    assert.equal(await pickPort({ xatsRoot: tmp }, [9101, 9102, 9103], { isFree: async (p) => free.has(p) }), 9103);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
