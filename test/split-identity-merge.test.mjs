// Item 8: a bare name resolves to its unique (live) holder on any device, a
// recovering Claude session never gets a `<name>-2`, and mailboxes that an
// older daemon split are merged back at start without losing unread mail.
import './helpers/hermetic.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(path.join(repo, 'package.json'));
let Database;
try { Database = require('better-sqlite3'); } catch { /* CI requires native deps */ }

async function load(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-split-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const file = path.join(dir, 'mod.mjs');
  buildSync({ stdin: { contents: `
    export { applySchema } from './daemon/src/storage/schema.ts';
    export { AgentsRepo } from './daemon/src/storage/agents-repo.ts';
    export { GetInboxService } from './daemon/src/mcp/get-inbox.ts';
    export { SendMessageService } from './daemon/src/mcp/send-message.ts';
    export { EventsOutbox } from './daemon/src/storage/events-outbox.ts';
    export { mergeSplitIdentities } from './daemon/src/storage/merge-split-identities.ts';
    export { resolveAgentAddress } from './daemon/src/storage/agent-ref.ts';
  `, resolveDir: repo, loader: 'ts' }, outfile: file, bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent' });
  return import(pathToFileURL(file).href);
}

test('a bare name resolves to the unique holder, then the unique live holder, on any device; never by device preference', async (t) => {
  const { resolveAgentAddress } = await load(t);
  const roster = [
    { agent_id: 'a1', name: 'w1', device: 'dovm', live: false },
    { agent_id: 'b1', name: 'w1', device: 'build-1', live: true },
    { agent_id: 'b2', name: 'only', device: 'build-1', live: false },
    { agent_id: 'c1', name: 'twin', device: 'dovm', live: true },
    { agent_id: 'c2', name: 'twin', device: 'build-1', live: true },
  ];
  assert.equal(resolveAgentAddress('w1', roster, { localDevice: 'dovm' }).agent_id, 'b1', 'the stale local row does not capture the name');
  assert.equal(resolveAgentAddress('only', roster).agent_id, 'b2');
  const twin = resolveAgentAddress('twin', roster, { localDevice: 'dovm' });
  assert.equal(twin.error, 'ambiguous_address');
  assert.equal(twin.candidates.length, 2);
});

test('split Claude mailboxes are merged at start: mail, history and the old name all reach the original', { skip: !Database }, async (t) => {
  const { applySchema, AgentsRepo, GetInboxService, SendMessageService, EventsOutbox } = await load(t);
  const db = new Database(':memory:');
  t.after(() => db.close());
  applySchema(db);
  const old = new Date(Date.now() - 3600_000).toISOString();
  const now = new Date().toISOString();
  const ins = db.prepare('INSERT INTO agents(agent_id,agent_type,device,team,role,name,registered_at,last_seen_at,last_processed_event_id,session_key) VALUES (?,?,?,?,?,?,?,?,?,?)');
  ins.run('orig', 'claude-code', 'dovm', 'default', 'default', 'claude-h-49887e05', old, now, 5, 'sess-1');
  ins.run('split', 'claude-code', 'dovm', 'default', 'default', 'claude-h-49887e05-2', old, old, 2, null);
  ins.run('other', 'claude-code', 'dovm', 'default', 'default', 'claude-h-aaaa-2', old, old, 0, null);
  ins.run('live-split', 'claude-code', 'dovm', 'default', 'default', 'claude-h-bbbb-2', old, now, 0, null);
  ins.run('live-base', 'claude-code', 'dovm', 'default', 'default', 'claude-h-bbbb', old, now, 0, 'sess-2');
  ins.run('sender', 'custom', 'dovm', 'default', 'default', 'sender', old, now, 0, null);
  const ev = db.prepare('INSERT INTO events(from_team,to_team,event_type,actor_agent_id,payload,created_at) VALUES (?,?,?,?,?,?)');
  const msg = db.prepare('INSERT INTO messages(id,event_id,from_team,to_team,from_agent_id,to_agent_id,body,sent_at) VALUES (?,?,?,?,?,?,?,?)');
  for (let i = 1; i <= 6; i++) ev.run('default', 'default', 'message', 'sender', '{}', now);
  msg.run('to-orig-read', 1, 'default', 'default', 'sender', 'orig', 'read long ago', now);
  msg.run('to-split-read', 2, 'default', 'default', 'sender', 'split', 'split read', now);
  msg.run('to-split-unread', 3, 'default', 'default', 'sender', 'split', 'split unread', now);
  msg.run('from-split', 4, 'default', 'default', 'split', 'sender', 'sent by split', now);
  // Coordination state of the split: a read receipt, activity, a task it owns and one it is assigned.
  db.prepare('INSERT INTO message_reads(message_id,agent_id,read_at) VALUES (?,?,?)').run('to-split-read', 'split', now);
  db.prepare(`INSERT INTO agent_activity(agent_id,state,source,updated_at) VALUES ('split','busy','test',?)`).run(now);
  const task = db.prepare('INSERT INTO xats_tasks(task_id,team,title,owner_agent_id,assignee_agent_id,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)');
  task.run('t_00000000000a', 'default', 'owned', 'split', 'sender', 'open', now, now);
  task.run('t_00000000000b', 'default', 'assigned', 'sender', 'split', 'working', now, now);
  db.prepare(`INSERT INTO xats_task_events(task_id,actor_agent_id,at,change) VALUES ('t_00000000000b','split',?,'{}')`).run(now);

  applySchema(db);
  const ids = db.prepare('SELECT agent_id FROM agents ORDER BY agent_id').all().map((r) => r.agent_id);
  assert.ok(!ids.includes('split'), 'the split row is gone');
  assert.ok(ids.includes('other'), 'a -2 with no original is left alone');
  assert.ok(ids.includes('live-split'), 'a live -2 is left alone');
  assert.equal(db.prepare('SELECT to_agent_id t FROM messages WHERE id=?').get('to-split-unread').t, 'orig');
  assert.equal(db.prepare('SELECT from_agent_id f FROM messages WHERE id=?').get('from-split').f, 'orig');
  assert.equal(db.prepare('SELECT agent_id a FROM message_reads WHERE message_id=?').get('to-split-read').a, 'orig', 'a read stays a read');
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM agent_activity WHERE agent_id='split'`).get().c, 0);
  assert.equal(db.prepare('SELECT owner_agent_id o FROM xats_tasks WHERE task_id=?').get('t_00000000000a').o, 'orig');
  assert.equal(db.prepare('SELECT assignee_agent_id a FROM xats_tasks WHERE task_id=?').get('t_00000000000b').a, 'orig');
  assert.equal(db.prepare('SELECT actor_agent_id a FROM xats_task_events WHERE task_id=?').get('t_00000000000b').a, 'orig');
  const inbox = new GetInboxService(db, new AgentsRepo(db)).get({ caller: 'orig' });
  assert.ok(inbox.messages.some((m) => m.id === 'to-split-unread'), 'unread mail of the split stays unread');
  // The old name still reaches the merged identity.
  const send = new SendMessageService(db, new AgentsRepo(db), new EventsOutbox(db));
  const viaOld = await send.send({ from: 'sender', to_agent_name: 'claude-h-49887e05-2:dovm', body: 'old address', auto_poke: false });
  assert.deepEqual(viaOld.recipients, ['orig']);
  const bareOld = await send.send({ from: 'sender', to_agent_name: 'claude-h-49887e05-2', body: 'old bare', auto_poke: false });
  assert.deepEqual(bareOld.recipients, ['orig']);
  applySchema(db);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM agents').get().c, ids.length, 'idempotent');
});

test('a recovering Claude session adopts its sessionless row instead of minting <name>-2', { skip: !Database }, async (t) => {
  const { applySchema, AgentsRepo } = await load(t);
  const db = new Database(':memory:');
  t.after(() => db.close());
  applySchema(db);
  const repo = new AgentsRepo(db);
  const first = repo.register({ name: 'claude-h-1234abcd', team: 'default', device: 'dovm', agent_type: 'claude-code', runtime_ui_pid: 111 });
  const again = repo.register({ name: 'claude-h-1234abcd', team: 'default', device: 'dovm', agent_type: 'claude-code', session_key: 's-1', runtime_ui_pid: 222 });
  assert.equal(again.agent_id, first.agent_id);
  assert.equal(again.name, 'claude-h-1234abcd');
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM agents WHERE name LIKE 'claude-h-1234abcd%'`).get().c, 1);
});
