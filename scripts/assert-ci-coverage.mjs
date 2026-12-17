#!/usr/bin/env node
// Missing or silently skipped critical tests must not look like a green run.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Tests that create Linux network namespaces. They need root, so on Linux CI
// runs them in a second pass under sudo (--root-log). macOS and Windows have
// no network namespaces at all.
export const NAMESPACE_TESTS = new Set([
  'routed invite E2E: isolated peer subnets pair and federate through a router namespace',
  'routed E2E teardown: a run interrupted by SIGKILL leaves no namespace, process, link or scratch dir',
  'routed E2E teardown: a run interrupted by SIGTERM leaves no namespace, process, link or scratch dir',
]);

export const criticalTests = [
  'same preferred name from two sessions stays two distinct identities',
  'every REST endpoint the adapters rely on exists and answers',
  'invalid last-selected agy config prevents all earlier component writes',
  'native process/socket ownership keeps a healthy nondefault port and unchanged daemon PID',
  'daemon schema restart preserves zero unread cursors until an actual inbox read',
  'presence expiry marks every agent offline without destroying identity',
  'send_message addresses by name [ref] and never guesses on ambiguity',
  'default hook and mod deliver through the real daemon without a feature flag',
  'native ListAgents preserves core rows and adds explicitly attributed xats peers',
  'a selected native owner that dies cannot fall back to another submission path',
  'forged owner signatures are refused and never reach a mailbox',
  'a relay cannot upgrade a message to owner: unsigned stays unverified, re-aimed, altered or replayed signatures are refused',
  'tasks, read receipts, activity and typed fields',
  'peer federation carries read receipts, activity, typed fields and task reports',
  'a session idle after a blocked turn is woken for the mail it never read; the sender sees the backlog',
  'after a daemon restart each of several Claude sessions keeps its own identity without re-binding',
];

// scripts/deploy-host.sh is a bash tool for Linux and macOS hosts.
const DEPLOY_SCRIPT_TESTS = new Set([
  'a stale watchdog does not revert a newer confirmed deploy',
  'a watchdog stands down when a later deploy exists, even if it was never reverted by hand',
  'an unconfirmed deploy is still reverted by its own watchdog, and a revert by hand refuses an older backup',
]);

const escape = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// On Linux a namespace test skipped in the main (unprivileged) run counts only
// if the root pass ran it and it passed there.
function ranAsRoot(rootLog, name) {
  if (!rootLog) return false;
  const failures = [...rootLog.matchAll(/^# fail (\d+)\s*$/gm)].map(match => Number(match[1]));
  if (!failures.length || failures.some(count => count !== 0)) return false;
  return new RegExp(`^ok \\d+ - ${escape(name)}\\s*$`, 'm').test(rootLog);
}

export function assertCoverage(log, { files, platform = process.platform, rootLog = null }) {
  const manifest = log.match(/^# xats-test-files: (.+)$/m);
  assert.ok(manifest, 'test runner did not publish its file manifest');
  assert.deepEqual(JSON.parse(manifest[1]), [...files].sort(), 'test-file selection was truncated');
  const failures = [...log.matchAll(/^# fail (\d+)\s*$/gm)].map(match => Number(match[1]));
  assert.ok(failures.length && failures.every(count => count === 0), 'suite did not report zero failures');
  for (const name of criticalTests) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(log, new RegExp(`^ok \\d+ - ${escaped}\\s*$`, 'm'), `Critical test missing, failed, or skipped: ${name}`);
  }
  const skips = [];
  for (const line of log.split(/\r?\n/)) {
    const match = line.match(/^\s*ok \d+ - (.*?)\s+# SKIP(?:\s|$)/);
    if (!match) continue;
    const name = match[1];
    const namespace = NAMESPACE_TESTS.has(name) && (platform === 'linux' ? ranAsRoot(rootLog, name) : true);
    const platformOnly = (platform !== 'linux' && name === 'custom supervisor rejection happens before daemon or earlier agent files change') ||
      (platform === 'win32' && DEPLOY_SCRIPT_TESTS.has(name));
    assert.ok(namespace || platformOnly, `Unexpected skipped test: ${name}`);
    skips.push(name);
  }
  return { fileCount: files.length, skips };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  assert.ok(process.argv[2], 'Pass the captured npm test log');
  const rootAt = process.argv.indexOf('--root-log');
  const rootLog = rootAt > 0 ? fs.readFileSync(process.argv[rootAt + 1], 'utf8') : null;
  const files = fs.readdirSync(path.join(repo, 'test')).filter(name => name.endsWith('.test.mjs')).sort();
  const result = assertCoverage(fs.readFileSync(process.argv[2], 'utf8'), { files, rootLog });
  for (const name of result.skips) console.log(`Explicit platform/capability skip: ${name}`);
  console.log(`All ${result.fileCount} test files selected; critical tests ran; no unexpected skips.`);
}
