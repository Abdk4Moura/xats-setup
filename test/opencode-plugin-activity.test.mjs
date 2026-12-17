// The OpenCode plugin reports session status (busy/idle) and each tool call to
// the daemon's activity endpoint, under the identity the session ends up with.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pluginSource = path.join(repo, 'assets', 'plugins', 'xats-register.ts');

test('opencode plugin reports busy, idle and tool calls', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-plugin-activity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hostDir = path.join(root, 'node_modules', '@opencode-ai', 'plugin');
  fs.mkdirSync(hostDir, { recursive: true });
  fs.writeFileSync(path.join(hostDir, 'package.json'), JSON.stringify({ name: '@opencode-ai/plugin', type: 'module', main: 'index.mjs' }));
  fs.writeFileSync(path.join(hostDir, 'index.mjs'), [
    'const schema = new Proxy({}, { get: () => () => schema });',
    'export const tool = (def) => def;',
    'tool.schema = schema;',
  ].join('\n'));
  const out = await esbuild.build({ entryPoints: [pluginSource], bundle: true, format: 'esm', platform: 'node',
    external: ['@opencode-ai/plugin', 'bun:sqlite'], write: false, logLevel: 'silent' });
  const built = path.join(root, 'plugin.mjs');
  fs.writeFileSync(built, out.outputFiles[0].text);

  const activity = [];
  let registrations = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/api/register') { registrations += 1; return res.end(JSON.stringify({ agent_id: `agent-${registrations}`, name: body.name })); }
      if (req.url === '/api/activity') { activity.push(body); return res.end('{"ok":true}'); }
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); return new Promise((resolve) => server.close(resolve)); });
  process.env.XATS_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.XATS_AGENT_KIND = 'opencode';
  process.env.XATS_BOOT_ATTEMPTS = '1';

  const client = { session: { list: async () => ({ data: [] }), promptAsync: async () => ({}) } };
  const hooks = await (await import(pathToFileURL(built).href)).default({ client, directory: root, worktree: root });
  // dispose stops the heartbeat; the identity announce timer ends on its next tick once a session is known.
  t.after(() => hooks.dispose());
  const until = async (check) => { for (let i = 0; i < 100 && !check(); i += 1) await new Promise((r) => setTimeout(r, 20)); };
  await until(() => registrations >= 1);

  // The first status names the session: the plugin moves to that identity, then reports under it.
  await hooks.event({ event: { type: 'session.status', properties: { sessionID: 'ses_1', status: { type: 'busy' } } } });
  await until(() => activity.length >= 1);
  assert.deepEqual(activity[0], { agent_id: 'agent-2', source: 'opencode-plugin', state: 'busy' });
  await hooks['tool.execute.before']({ tool: 'bash', sessionID: 'ses_1', callID: 'c1' });
  await hooks.event({ event: { type: 'session.idle', properties: { sessionID: 'ses_1' } } });
  await until(() => activity.length >= 3);
  assert.deepEqual(activity.slice(1), [
    { agent_id: 'agent-2', source: 'opencode-plugin', state: 'busy', tool: 'bash' },
    { agent_id: 'agent-2', source: 'opencode-plugin', state: 'idle' },
  ]);
  // Other events report nothing.
  await hooks.event({ event: { type: 'message.updated', properties: { sessionID: 'ses_1' } } });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(activity.length, 3);
});
