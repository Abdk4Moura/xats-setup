// The loopback addresses the overlay mesh tests bind, in one place.
//
// test/overlay-trust.test.mjs probes these before it runs the mesh, and a
// guard there fails if the test file uses a 127.x address missing from here.
// The macOS CI job aliases exactly what this prints (Linux and Windows route
// all of 127.0.0.0/8 to loopback already):
//
//   node test/helpers/loopback-aliases.mjs   ->  one address per line
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Each device's overlay address. */
export const OVERLAY_ADDRESSES = { alpha: '127.0.0.2', beta: '127.0.0.3', gamma: '127.0.0.4' };
/** Each device's "public" address, for the overlay-outage fallback test. */
export const PUBLIC_ADDRESSES = { alpha: '127.0.1.2', beta: '127.0.1.3', gamma: '127.0.1.4' };

export const LOOPBACK_TEST_ADDRESSES = [...Object.values(OVERLAY_ADDRESSES), ...Object.values(PUBLIC_ADDRESSES)];

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(`${LOOPBACK_TEST_ADDRESSES.join('\n')}\n`);
}
