# Deploying a build to a live host

`scripts/deploy-host.sh <snapshot-dir> <stamp> <revert-after-seconds>` installs
one xats build on the host it runs on, self-reverting:

1. It backs up the daemon database (with the daemon stopped), the daemon build,
   the peer runtime, the Claude mod, hook and settings, the agy bridge files,
   the manifest and the Claude skill, into `~/.xats/backups/deploy-<UTC time>-<stamp>/` (printed as the last line).
2. It installs the snapshot's daemon, peer runtime and agy bridge files, runs
   the installer's own `claude` component, and restarts only `xats-daemon` and
   `xats-peer`. tunlion and Claude sessions are never touched.
3. It arms a watchdog: unless `CONFIRMED` appears in that directory within
   `<revert-after-seconds>`, it runs that directory's `revert.sh`.

The operator verifies the host (round trip both ways, rosters, the dry-run
prune, mailbox merges) and then either touches `CONFIRMED` or runs `revert.sh`.
The directory name starts with the UTC time, so the latest deploy on a host is
the last one in sort order (the 2026-12-17 deploys named them `<build>-<time>`,
which sorts by build, not time).

The retention prune is not part of a start: the daemon prunes on its hourly
cleanup pass. A deploy check reads "prune pending until the first hourly pass",
and the removed count is compared with the dry run (`scripts/prune-plan.mjs`)
after that pass.

## Rules the script enforces

- A watchdog acts only if its deploy is still the live one: not confirmed, not
  already reverted, and no later `deploy-*` on the host.
- `revert.sh` refuses to run twice, and refuses to restore an older backup when
  a later deploy exists on the host.

`test/deploy-host.test.mjs` runs the script against a fake host and holds both.

## Incident, 2026-12-17: a stale watchdog restored an old database

What happened. The first deploy attempts of build 9d082b6 to build-1 (09:19
UTC) and dovm (09:23 UTC) failed a verification check and were reverted by
hand with `revert.sh`. Their watchdogs were not cancelled. Second attempts were
deployed (build-1 09:22, dovm 09:25), passed and were confirmed. At 09:34:39
(build-1) and 09:38:12 (dovm) the first attempts' watchdogs fired: no
`CONFIRMED` existed in their own backup directories, so each ran its
`revert.sh`, restoring the first attempt's backup over the confirmed deploy,
the daemon database included.

What was lost. Every message stored on dovm between 09:24:22 and 09:38:12 UTC,
and on build-1 between 09:22 and 09:34:39 UTC: the live databases were
overwritten and no backup covers those windows. The newer backups held nothing
the live databases lacked except two deploy probe messages. On dovm, event ids
5452 to 5456 were issued again after the restore; peer forwarding cursors were
at most 5450, so no forwarding was skipped. Both hosts ran the pre-deploy build
until the next deploy. Senders of mail in those windows were asked to resend.

The fix. The two rules above: a watchdog stands down unless its deploy is still
the live one, and a revert never restores over a later deploy or twice. Before
the redeploy, every watchdog from the earlier attempts was listed (processes,
timers, at and cron jobs) on both hosts and none was left.
