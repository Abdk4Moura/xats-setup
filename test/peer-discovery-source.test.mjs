// How peer discovery reads each overlay. tunlion is read the way membership is
// (its read socket first, never sudo as root), on its change signal, and at
// most every 5 minutes otherwise: build-1, 2026-12-19, ran a failing
// `tunlion devices --json` every 30 s, forever. Other overlays keep their CLI
// every 30 s.
import './helpers/hermetic.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { overlayDiscoverySource } from '../lib/peer-runtime.mjs';
import { TUNLION_REFRESH_MS } from '../lib/tunlion.mjs';

test('tunlion discovery reads through the tunlion client, on change, else every 5 minutes', async () => {
  const watched = [];
  const client = {
    configDir: '/home/u/.config/tunlion',
    async devices() { return { ok: true, data: { devices: [{ name: 'a', mesh: 'a.mesh' }] } }; },
  };
  const source = overlayDiscoverySource('tunlion', { tunlionClient: client, watchTunlion: (dir, onChange) => { watched.push(dir); return { close() {}, onChange }; } });
  assert.equal(source.intervalMs, TUNLION_REFRESH_MS);
  assert.equal(TUNLION_REFRESH_MS, 5 * 60_000);
  assert.deepEqual(JSON.parse(await source.runCommand()).data.devices.map((d) => d.name), ['a']);
  assert.ok(source.watch(() => {}));
  assert.deepEqual(watched, ['/home/u/.config/tunlion']);
});

test('other overlays keep their CLI every 30 s, with no change signal', () => {
  const source = overlayDiscoverySource('tailscale', {});
  assert.equal(source.intervalMs, 30_000);
  assert.equal(source.watch, null);
  assert.equal(source.runCommand, null, 'the CLI runner is used');
});
