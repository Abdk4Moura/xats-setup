#!/usr/bin/env node
// Show what the identity retention rule would remove from a bus database,
// without changing it. The database is opened read-only; point it at a copy of
// a live database (sqlite3 -readonly live.db ".backup copy.db").
//
//   node scripts/prune-plan.mjs <copy.db> [--now ISO] [--json]
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const args = process.argv.slice(2);
const dbPath = args.find((a) => !a.startsWith('--'));
if (!dbPath) {
  console.error('usage: prune-plan.mjs <copy.db> [--now ISO] [--json]');
  process.exit(2);
}
const nowIdx = args.indexOf('--now');
const now = nowIdx >= 0 ? new Date(args[nowIdx + 1]) : new Date();
const require = createRequire(new URL('../package.json', import.meta.url));
const Database = require('better-sqlite3');
const source = fs.readFileSync(fileURLToPath(new URL('../daemon/src/daemon/cleanup.ts', import.meta.url)), 'utf8');
// Bundled, not transformed alone: cleanup.ts imports the read rule from coordination.ts.
const compiled = { code: (await build({ entryPoints: [fileURLToPath(new URL('../daemon/src/daemon/cleanup.ts', import.meta.url))], bundle: true, format: 'esm', platform: 'node', packages: 'external', write: false, logLevel: 'silent' })).outputFiles[0].text };
const { planIdentityPrune } = await import(`data:text/javascript;base64,${Buffer.from(compiled.code).toString('base64')}`);

const db = new Database(dbPath, { readonly: true, fileMustExist: true });
try {
  const plan = planIdentityPrune(db, { now });
  const total = db.prepare('SELECT COUNT(*) AS n FROM agents').get().n;
  if (args.includes('--json')) {
    console.log(JSON.stringify({ now: now.toISOString(), total, ...plan }, null, 2));
  } else {
    const line = (a) => `  ${a.name}:${a.device}  ${a.class}  offline since ${a.offline_since}${a.unread ? `  unread ${a.unread}` : ''}`;
    console.log(`${total} identities; would remove ${plan.remove.length}, keep ${plan.kept_unread.length} past retention for undelivered mail`);
    console.log('remove:');
    for (const a of plan.remove) console.log(line(a));
    console.log('kept (undelivered mail):');
    for (const a of plan.kept_unread) console.log(line(a));
  }
} finally {
  db.close();
}
