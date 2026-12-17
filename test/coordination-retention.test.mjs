// Coordination state keeps the mailbox horizon: a receipt goes with its
// message, activity with its agent, and a finished task after the window. An
// open task is never aged out, and a schema restart keeps tasks (the upstream
// schema drops a legacy table named `tasks` on every start).
import './helpers/hermetic.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
let Database = null;
try { Database = require('better-sqlite3'); } catch { /* CI requires native deps */ }

test('coordination retention follows the mailbox horizon', { skip: !Database && 'better-sqlite3 missing' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-coord-retention-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'mods.mjs');
  buildSync({ stdin: { contents: `
    export { applySchema } from './daemon/src/storage/schema.ts';
    export { runCleanup } from './daemon/src/daemon/cleanup.ts';
    export { recordReads, recordActivity, readsFor, activityFor } from './daemon/src/storage/coordination.ts';
  `, resolveDir: repo, loader: 'ts' }, outfile: file, bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent' });
  const m = await import(pathToFileURL(file).href);
  const db = new Database(path.join(dir, 'data.db'));
  m.applySchema(db, { localDevice: 'alpha' });

  const old = new Date(Date.now() - 40 * 86400_000).toISOString();
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO agents (agent_id, device, team, role, name, registered_at, last_seen_at) VALUES ('a1','alpha','default','default','alice',?,?)`).run(now, now);
  db.prepare(`INSERT INTO events (event_id, from_team, to_team, event_type, payload, created_at) VALUES (1,'default','default','message_sent','{}',?), (2,'default','default','message_sent','{}',?)`).run(old, now);
  db.prepare(`INSERT INTO messages (id, event_id, from_team, to_team, from_agent_id, to_agent_id, body, sent_at) VALUES ('old',1,'default','default','a1','a1','x',?), ('new',2,'default','default','a1','a1','y',?)`).run(old, now);
  m.recordReads(db, 'a1', ['old', 'new']);
  m.recordActivity(db, 'a1', { state: 'busy', source: 'test' });
  m.recordActivity(db, 'gone', { state: 'idle', source: 'test' });
  const task = db.prepare(`INSERT INTO xats_tasks (task_id, team, title, owner_agent_id, state, created_at, updated_at) VALUES (?, 'default', ?, 'a1', ?, ?, ?)`);
  task.run('t_000000000001', 'old done', 'done', old, old);
  task.run('t_000000000002', 'old open', 'open', old, old);
  task.run('t_000000000003', 'new done', 'done', now, now);
  db.prepare(`INSERT INTO xats_task_events (task_id, actor_agent_id, at, change) VALUES ('t_000000000001','a1',?,'{}')`).run(old);

  // A restart re-applies the schema: tasks survive it.
  m.applySchema(db, { localDevice: 'alpha' });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM xats_tasks').get().n, 3);

  m.runCleanup(db);
  assert.deepEqual(m.readsFor(db, 'old'), [], 'a receipt goes with its message');
  assert.equal(m.readsFor(db, 'new').length, 1);
  assert.equal(m.activityFor(db, 'gone'), null, 'activity goes with its agent');
  assert.equal(m.activityFor(db, 'a1').state, 'busy');
  assert.deepEqual(db.prepare('SELECT task_id FROM xats_tasks ORDER BY task_id').all().map((r) => r.task_id), ['t_000000000002', 't_000000000003']);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM xats_task_events').get().n, 0);
  db.close();
});
