// Teardown for tests that create Linux network namespaces, which must not
// outlive the process that created them however that process ends.
//
// A `finally` block runs only on a normal exit. A signal skips it, and SIGKILL
// (or an OOM kill) skips everything in-process; both leaked namespaces whose
// daemons kept running for days. So there are two layers, sharing one cleanup:
//
//  - signals: SIGINT, SIGTERM and SIGHUP run the cleanup synchronously, then
//    exit with the conventional status;
//  - anything else: a sentinel, started detached in its own session before any
//    namespace exists, waits for the owner to die and then runs the same
//    cleanup. It needs nothing from the owner, so even SIGKILL is covered.
//
// Cleanup is idempotent: kill every process in each namespace (`ip netns pids`
// sees them all, including ones in nested PID namespaces), delete the
// namespace, delete any veth still in the root namespace, remove the scratch
// directory. Nothing here touches a namespace the caller did not name.
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';

const NAME = /^[A-Za-z0-9_.-]{1,64}$/;

function checkNames(kind, names) {
  for (const name of names) if (!NAME.test(name)) throw new Error(`invalid ${kind} name: ${name}`);
}

// The same steps in shell, for the sentinel. Arguments only, never
// interpolated: $1 owner pid, $2 scratch dir, then `ns:<name>` / `link:<name>`.
const SENTINEL = `
owner=$1; dir=$2; shift 2
tail --pid="$owner" -f /dev/null 2>/dev/null || while kill -0 "$owner" 2>/dev/null; do sleep 1; done
for item in "$@"; do
  case "$item" in
    ns:*) ns=\${item#ns:}
          for pid in $(ip netns pids "$ns" 2>/dev/null); do kill -9 "$pid" 2>/dev/null; done
          ip netns del "$ns" 2>/dev/null ;;
  esac
done
for item in "$@"; do
  case "$item" in link:*) ip link del "\${item#link:}" 2>/dev/null ;; esac
done
[ -n "$dir" ] && rm -rf -- "$dir"
exit 0
`;

/**
 * Guard `namespaces` and `links` (and the scratch `dir`) for the life of this
 * process. Call before creating any of them. Returns `cleanup()`, which the
 * caller may also run itself in its normal `finally`.
 */
export function guardNamespaces({ namespaces, links = [], dir = '' }) {
  checkNames('namespace', namespaces);
  checkNames('link', links);
  const items = [...namespaces.map((n) => `ns:${n}`), ...links.map((l) => `link:${l}`)];
  const sentinel = spawn('sh', ['-c', SENTINEL, 'xats-netns-sentinel', String(process.pid), dir, ...items], {
    detached: true,
    stdio: 'ignore',
  });
  sentinel.unref();

  let done = false;
  function cleanup() {
    if (done) return;
    done = true;
    for (const namespace of namespaces) {
      const pids = spawnSync('ip', ['netns', 'pids', namespace], { encoding: 'utf8' }).stdout || '';
      for (const pid of pids.split(/\s+/).filter(Boolean)) {
        try { process.kill(Number(pid), 'SIGKILL'); } catch { /* already gone */ }
      }
      spawnSync('ip', ['netns', 'del', namespace], { stdio: 'ignore' });
    }
    for (const link of links) spawnSync('ip', ['link', 'del', link], { stdio: 'ignore' });
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }

  const codes = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
  for (const [signal, code] of Object.entries(codes)) {
    process.once(signal, () => { cleanup(); process.exit(code); });
  }
  return { cleanup, sentinelPid: sentinel.pid };
}
