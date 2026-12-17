// Coordination state the daemon owns: tasks, read receipts, agent activity and
// typed message fields. One real bundled daemon, real MCP sessions.
import './helpers/hermetic.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const daemonEntry = path.join(repoRoot, 'daemon', 'dist', 'cli.js');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startDaemon(dir, port) {
  const logs = [];
  const child = spawn(process.execPath, [daemonEntry, 'daemon', '--port', String(port), '--host', '127.0.0.1',
    '--db', path.join(dir, 'data.db'), '--pid-file', path.join(dir, 'daemon.pid'), '--device', 'alpha', '--no-loopback-companion'], {
    env: { ...process.env, CROSS_AGENT_TEAMS_MCP_HOME: dir, CROSS_AGENT_TEAMS_MCP_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => logs.push(d.toString()));
  child.stderr.on('data', (d) => logs.push(d.toString()));
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(logs.join(''));
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch { /* starting */ }
    if (Date.now() > deadline) throw new Error(`daemon did not start: ${logs.join('')}`);
    await delay(100);
  }
  return {
    async close() {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      await Promise.race([once(child, 'exit'), delay(7000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    },
  };
}

async function agent(base, name, role) {
  const client = new Client({ name: `coord-${name}`, version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  const call = async (tool, args = {}) => JSON.parse((await client.callTool({ name: tool, arguments: args })).content[0].text);
  const reg = await call('register_agent', { name, team: 'default', agent_type: 'custom', agent_type_name: 'coord-test', ...(role ? { role } : {}) });
  assert.equal(reg.name, name, `register ${name}: ${JSON.stringify(reg)}`);
  return { id: reg.agent_id, call, close: () => client.close() };
}

async function post(base, route, body) {
  const res = await fetch(`${base}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, data: await res.json() };
}

test('tasks, read receipts, activity and typed fields', { timeout: 120_000 }, async (t) => {
  if (!fs.existsSync(daemonEntry)) return t.skip(`bundled daemon missing: ${daemonEntry}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-coord-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) { try { await close(); } catch { /* best effort */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let daemon = await startDaemon(dir, port);
  closers.push(() => daemon.close());
  const alice = await agent(base, 'alice');
  closers.push(alice.close);
  const bob = await agent(base, 'bob');
  closers.push(bob.close);
  const carol = await agent(base, 'carol');
  closers.push(carol.close);

  await t.test('typed fields: stored, delivered, queryable; unknown or mistyped keys refused', async () => {
    const bad = await alice.call('send_message', { to_agent_name: 'bob', body: 'x', fields: { commit: 'not-hex' } });
    assert.equal(bad.error, 'invalid_fields');
    const unknown = await alice.call('send_message', { to_agent_name: 'bob', body: 'x', fields: { colour: 'red' } });
    assert.equal(unknown.error, 'invalid_fields');
    const typed = await post(base, '/api/send', { from: { team: 'default', name: 'alice' }, to: { name: 'bob' }, body: 'x', fields: { pr: 'seven' } });
    assert.equal(typed.status, 400);
    assert.equal(typed.data.error, 'invalid_fields');

    const sent = await alice.call('send_message', { to_agent_name: 'bob', body: 'CI for the fix', fields: { run_id: '12345', branch: 'work/x', commit: 'abc1234', pr: 41 } });
    assert.ok(sent.message_id, JSON.stringify(sent));
    assert.deepEqual(sent.fields, { run_id: '12345', branch: 'work/x', commit: 'abc1234', pr: 41 });
    await alice.call('send_message', { to_agent_name: 'bob', body: 'unrelated', fields: { pr: 99 } });

    const found = await alice.call('find_messages', { fields: { pr: 41 } });
    assert.equal(found.messages.length, 1);
    assert.equal(found.messages[0].id, sent.message_id);
    assert.equal(found.messages[0].direction, 'sent');
    assert.equal((await alice.call('find_messages', { fields: { pr: 41, branch: 'other' } })).messages.length, 0);
    assert.equal((await bob.call('find_messages', { fields: { commit: 'abc1234' }, direction: 'received' })).messages.length, 1);
    // Another agent cannot query mail it was not party to.
    assert.equal((await carol.call('find_messages', { fields: { pr: 41 } })).messages.length, 0);
  });

  await t.test('find_messages received includes mail sent to the caller\'s role, as get_inbox does', async () => {
    const dave = await agent(base, 'dave', 'reviewer');
    closers.push(dave.close);
    const sent = await alice.call('broadcast_to_role', { to_role: 'reviewer', body: 'role mail' });
    assert.ok(sent.message_id ?? sent.event_id, JSON.stringify(sent));
    const found = await dave.call('find_messages', { direction: 'received' });
    const hit = found.messages.find((m) => m.body === 'role mail');
    assert.ok(hit, JSON.stringify(found));
    assert.equal(hit.to_role, 'reviewer');
    assert.equal(hit.direction, 'received');
    assert.ok((await dave.call('find_messages', {})).messages.some((m) => m.body === 'role mail'), 'any includes it too');
    assert.ok(!(await carol.call('find_messages', { direction: 'received' })).messages.some((m) => m.body === 'role mail'), 'another role does not see it');
  });

  await t.test('read receipts: only the recipient\'s own implicit get_inbox marks read', async () => {
    const sent = await alice.call('send_message', { to_agent_name: 'bob', body: 'did you read this?' });
    let status = await alice.call('get_delivery_status', { message_id: sent.message_id });
    assert.deepEqual(status.reads, []);
    assert.equal(status.recipients.find((r) => r.agent_id === bob.id).read_at, null);
    // Inspection with an explicit cursor is not a read.
    const peek = await bob.call('get_inbox', { since_event_id: 0 });
    assert.ok(peek.messages.some((m) => m.id === sent.message_id));
    status = await alice.call('get_delivery_status', { message_id: sent.message_id });
    assert.deepEqual(status.reads, []);
    // The REST inbox with an explicit cursor (what the peer bridge and the mod use) is not a read either.
    await fetch(`${base}/api/inbox?team=default&name=bob&since_event_id=0`);
    assert.deepEqual((await alice.call('get_delivery_status', { message_id: sent.message_id })).reads, []);

    const inbox = await bob.call('get_inbox', {});
    const got = inbox.messages.find((m) => m.id === sent.message_id);
    assert.ok(got);
    const typed = inbox.messages.find((m) => m.fields?.pr === 41);
    assert.deepEqual(typed.fields, { run_id: '12345', branch: 'work/x', commit: 'abc1234', pr: 41 }, 'fields arrive with the message');
    status = await alice.call('get_delivery_status', { message_id: sent.message_id });
    assert.equal(status.reads.length, 1);
    assert.equal(status.reads[0].agent_id, bob.id);
    assert.ok(Date.parse(status.reads[0].read_at) >= Date.parse(sent.sent_at ?? 0));
    assert.equal(status.recipients.find((r) => r.agent_id === bob.id).read_at, status.reads[0].read_at);
    // find_messages shows the same receipt on sent mail.
    const found = await alice.call('find_messages', { direction: 'sent', limit: 1 });
    assert.equal(found.messages[0].reads[0].agent_id, bob.id);
    // Only the sender can read a message's status.
    assert.equal((await carol.call('get_delivery_status', { message_id: sent.message_id })).error, 'unknown_message');
  });

  await t.test('activity: reported by the runtime, shown on list_agents and the send result', async () => {
    let sent = await alice.call('send_message', { to_agent_name: 'carol', body: 'hi' });
    assert.equal(sent.recipient_activity, null, 'no runtime has reported carol yet');
    assert.equal((await post(base, '/api/activity', { agent_id: bob.id, source: 'test' })).status, 400, 'state or tool required');
    assert.equal((await post(base, '/api/activity', { agent_id: 'nope', source: 'test', state: 'busy' })).status, 404);
    assert.equal((await post(base, '/api/activity', { agent_id: bob.id, source: 'claude-mod', state: 'busy', tool: 'Bash' })).status, 200);
    sent = await alice.call('send_message', { to_agent_name: 'bob', body: 'busy?' });
    assert.equal(sent.recipient_activity.state, 'busy');
    assert.equal(sent.recipient_activity.last_tool, 'Bash');
    assert.ok(sent.recipient_activity.last_tool_age_s <= 5);
    // A tool call alone does not flip the reported state; idle does.
    await post(base, '/api/activity', { agent_id: bob.id, source: 'claude-mod', tool: 'Edit' });
    let row = (await alice.call('list_agents', { verbose: true })).agents.find((a) => a.agent_id === bob.id);
    assert.equal(row.activity.state, 'busy');
    assert.equal(row.activity.last_tool, 'Edit');
    const line = (await alice.call('list_agents')).agents.find((l) => l.startsWith('bob '));
    assert.match(line, /busy, Edit \d+s ago\)$/, 'the compact line carries activity too');
    await post(base, '/api/activity', { agent_id: bob.id, source: 'claude-mod', state: 'idle' });
    row = (await alice.call('list_agents', { verbose: true })).agents.find((a) => a.agent_id === bob.id);
    assert.equal(row.activity.state, 'idle');
    assert.equal(row.activity.last_tool, 'Edit', 'idle keeps the last tool call');
    const status = await alice.call('get_delivery_status', { message_id: sent.message_id });
    assert.equal(status.recipients.find((r) => r.agent_id === bob.id).activity.state, 'idle');
  });

  let taskId;
  await t.test('tasks: create, assign with a notice, update by either party, report by message, history', async () => {
    const bad = await alice.call('create_task', { title: 'x', fields: { task_state: 'done' } });
    assert.equal(bad.error, 'invalid_fields');
    assert.equal((await alice.call('create_task', { title: 'x', assignee: 'nobody' })).error, 'unknown_assignee');
    await bob.call('get_inbox', {});
    const task = await alice.call('create_task', {
      title: 'Fix the receipt path', body: 'Details here.', assignee: 'bob',
      links: ['https://example.com/issue/1'], fields: { branch: 'w1/receipts', repo: 'acme/bus' },
    });
    assert.match(task.task_id, /^t_[0-9a-f]{12}$/);
    taskId = task.task_id;
    assert.equal(task.state, 'open');
    assert.equal(task.owner.agent_id, alice.id);
    assert.equal(task.assignee.agent_id, bob.id);
    // The assignee is told, and the notice carries the task id as a typed field.
    const notice = (await bob.call('get_inbox', {})).messages.find((m) => m.fields?.task_id === taskId);
    assert.ok(notice, 'assignee got a notice with fields.task_id');
    assert.equal(notice.fields.branch, 'w1/receipts');

    assert.equal((await bob.call('list_tasks', {})).tasks[0].task_id, taskId);
    assert.equal((await carol.call('list_tasks', {})).tasks.length, 0, 'mine = owned or assigned');
    assert.equal((await carol.call('list_tasks', { scope: 'team' })).tasks.length, 1);
    assert.equal((await carol.call('update_task', { task_id: taskId, state: 'done' })).error, 'not_task_party');
    assert.equal((await bob.call('update_task', { task_id: taskId, assignee: 'carol' })).error, 'only_owner_reassigns');

    await alice.call('get_inbox', {});
    const working = await bob.call('update_task', { task_id: taskId, state: 'working', note: 'on it', add_links: ['https://example.com/pr/2'], fields: { pr: 2 } });
    assert.equal(working.state, 'working');
    assert.deepEqual(working.links, ['https://example.com/issue/1', 'https://example.com/pr/2']);
    assert.deepEqual(working.fields, { branch: 'w1/receipts', repo: 'acme/bus', pr: 2 });
    const ownerNotice = (await alice.call('get_inbox', {})).messages.find((m) => m.fields?.task_id === taskId);
    assert.ok(ownerNotice, 'owner hears about a state change');
    assert.match(ownerNotice.body, /now working/);

    assert.equal((await alice.call('list_tasks', { state: 'working' })).tasks.length, 1);
    assert.equal((await alice.call('list_tasks', { fields: { pr: 2 } })).tasks.length, 1);
    assert.equal((await alice.call('list_tasks', { fields: { pr: 3 } })).tasks.length, 0);
    assert.equal((await alice.call('list_tasks', { assignee: 'bob' })).tasks.length, 1);

    // A third party's message cannot move the task.
    const forged = await carol.call('send_message', { to_agent_name: 'alice', body: 'done!', fields: { task_id: taskId, task_state: 'done' } });
    assert.equal(forged.task_update, undefined);
    // The assignee's message to the owner does (the path a remote assignee has).
    const report = await bob.call('send_message', { to_agent_name: 'alice', body: 'merged', fields: { task_id: taskId, task_state: 'done', pr: 2 } });
    assert.deepEqual(report.task_update, { task_id: taskId, state: 'done' });
    assert.equal((await alice.call('list_tasks', {})).tasks.length, 0, 'done is hidden by default');
    const full = await alice.call('get_task', { task_id: taskId });
    assert.equal(full.state, 'done');
    assert.deepEqual(full.history.map((h) => Object.keys(h.change)[0]), ['created', 'state', 'state']);
    assert.equal(full.history[1].note, 'on it');
    assert.equal(full.history[2].via_message_id, report.message_id);
    assert.equal(full.history[2].actor.agent_id, bob.id);
  });

  await t.test('a task is daemon state: it survives the owner losing its session and the daemon restarting', async () => {
    await alice.close();
    await daemon.close();
    daemon = await startDaemon(dir, port);
    const again = await agent(base, 'alice');
    closers.push(again.close);
    assert.equal(again.id, alice.id, 'same identity');
    const tasks = await again.call('list_tasks', { include_done: true });
    assert.equal(tasks.tasks.length, 1);
    assert.equal(tasks.tasks[0].task_id, taskId);
    assert.equal(tasks.tasks[0].state, 'done');
  });
});

// A session whose old mail was handled long ago (delivered natively before the
// read rule recorded it) marks it read without pulling hundreds of bodies into
// its context. Only its own mailbox changes.
test('mark_read marks the caller own mail read through an event id, returns no bodies, and touches nobody else', { timeout: 120_000 }, async (t) => {
  if (!fs.existsSync(daemonEntry)) return t.skip(`bundled daemon missing: ${daemonEntry}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-mark-read-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) { try { await close(); } catch { /* best effort */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const daemon = await startDaemon(dir, port);
  closers.push(() => daemon.close());
  const lead = await agent(base, 'lead');
  closers.push(() => lead.close());
  const other = await agent(base, 'other');
  closers.push(() => other.close());
  const lane = await agent(base, 'lane');
  closers.push(() => lane.close());
  const sent = [];
  for (const body of ['old 1', 'old 2', 'old 3']) sent.push(await lane.call('send_message', { to_agent_name: 'lead', body, need_reply: false, auto_poke: false }));
  await lane.call('send_message', { to_agent_name: 'other', body: 'for other', need_reply: false, auto_poke: false });
  const fresh = await lane.call('send_message', { to_agent_name: 'lead', body: 'new', need_reply: false, auto_poke: false });

  const marked = await lead.call('mark_read', { through_event_id: sent[2].event_id });
  assert.equal(marked.marked, 3);
  assert.equal(JSON.stringify(marked).includes('old 1'), false, 'no bodies come back');
  assert.ok(marked.cursor >= sent[2].event_id && marked.cursor < fresh.event_id, JSON.stringify(marked));
  const inbox = await lead.call('get_inbox');
  assert.deepEqual(inbox.messages.map((m) => m.body), ['new'], 'only mail after the mark is unread');
  const others = await other.call('get_inbox');
  assert.deepEqual(others.messages.map((m) => m.body), ['for other'], 'another mailbox is untouched');
  const again = await lead.call('mark_read', { through_event_id: sent[2].event_id });
  assert.equal(again.marked, 0, 'idempotent');
  const invalid = await lead.call('mark_read', { through_event_id: 0 });
  assert.equal(invalid.marked, 0);
});
