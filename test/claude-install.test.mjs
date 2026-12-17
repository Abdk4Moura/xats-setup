import './helpers/hermetic.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ensurePluginDir, removeLegacyClaudeHooks } from '../lib/claude.mjs';

const MOD = 'C:\\Users\\me\\.xats\\claude-mod';

test('adds the mod directory to an empty CLAUDE_CODE_PLUGIN_DIRS', () => {
  const settings = {};
  assert.equal(ensurePluginDir(settings, MOD, ';'), 'added');
  assert.equal(settings.env.CLAUDE_CODE_PLUGIN_DIRS, MOD);
});

test('joins with the Windows separator without eating other plugin dirs', () => {
  const settings = { env: { CLAUDE_CODE_PLUGIN_DIRS: 'C:\\other\\plugin' } };
  assert.equal(ensurePluginDir(settings, MOD, ';'), 'added');
  assert.equal(settings.env.CLAUDE_CODE_PLUGIN_DIRS, `C:\\other\\plugin;${MOD}`);
});

test('joins with the POSIX separator on unix', () => {
  const settings = { env: { CLAUDE_CODE_PLUGIN_DIRS: '/opt/other' } };
  assert.equal(ensurePluginDir(settings, '/home/me/.xats/claude-mod', ':'), 'added');
  assert.equal(settings.env.CLAUDE_CODE_PLUGIN_DIRS, '/opt/other:/home/me/.xats/claude-mod');
});

test('is idempotent so re-installs do not duplicate the entry', () => {
  const settings = { env: { CLAUDE_CODE_PLUGIN_DIRS: MOD } };
  assert.equal(ensurePluginDir(settings, MOD, ';'), 'present');
  assert.equal(settings.env.CLAUDE_CODE_PLUGIN_DIRS, MOD);
});

test('tolerates an empty or padded value', () => {
  const settings = { env: { CLAUDE_CODE_PLUGIN_DIRS: '  ;;  ' } };
  assert.equal(ensurePluginDir(settings, MOD, ';'), 'added');
  assert.equal(settings.env.CLAUDE_CODE_PLUGIN_DIRS, MOD);
});

test('removes only legacy xats shell hooks, preserving unrelated hooks', () => {
  const settings = { hooks: { SessionStart: [
    { matcher: '', hooks: [{ type: 'command', command: 'bash /root/.claude/hooks/session-start-xats.sh' }] },
    { matcher: '', hooks: [{ type: 'command', command: 'bash C:\\Users\\me\\.claude\\hooks\\session-start-xats.sh' }] },
    { matcher: '', hooks: [{ type: 'command', command: 'echo unrelated' }] },
  ] } };
  assert.equal(removeLegacyClaudeHooks(settings), true);
  assert.deepEqual(settings.hooks.SessionStart, [
    { matcher: '', hooks: [{ type: 'command', command: 'echo unrelated' }] },
  ]);
  assert.equal(removeLegacyClaudeHooks(settings), false);
});

test('MCP entries follow the discovered port, not the 9100 default', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { installClaude } = await import('../lib/claude.mjs');

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-claude-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.xats'), { recursive: true });

  const paths = {
    home,
    xatsRoot: path.join(home, '.xats'),
    claudeDir: path.join(home, '.claude'),
    claudeSettings: path.join(home, '.claude', 'settings.json'),
    claudeJson: path.join(home, '.claude.json'),
  };

  // A box whose daemon is not on the default port (like dgmfa on 9102).
  installClaude(paths, { baseUrl: 'http://127.0.0.1:9102' });

  const claudeJson = JSON.parse(fs.readFileSync(paths.claudeJson, 'utf8'));
  assert.equal(claudeJson.mcpServers['cross-agent-teams'].url, 'http://127.0.0.1:9102/mcp');
  const skill = fs.readFileSync(path.join(paths.claudeDir, 'skills', 'xats', 'SKILL.md'), 'utf8');
  assert.match(skill, /mcp__cross-agent-teams__get_inbox/);
  // Adopted names are kept alive by the daemon; no separate heartbeat script.
  assert.ok(!fs.existsSync(path.join(paths.xatsRoot, 'cc-heartbeat.sh')));
  const rebind = JSON.parse(fs.readFileSync(paths.claudeSettings, 'utf8')).hooks.PostToolUse
  assert.equal(rebind.length, 1)
  assert.equal(rebind[0].matcher, '^mcp__cross-agent-teams__.*$', 'bind recovery runs only after xats tools')
  assert.match(rebind[0].hooks[0].command, /xats-hook\.mjs" rebind$/)
  // The input-rewriting bind hook is retired: auto mode refuses a tool call whose
  // arguments were rewritten after review. Binding is now the model's own call.
  assert.ok(!fs.existsSync(path.join(paths.xatsRoot, 'xats-bind-hook.mjs')),
    'the token-injecting bind hook must not be installed');
  let settings = JSON.parse(fs.readFileSync(paths.claudeSettings, 'utf8'));
  const bindHooks = (settings.hooks.PreToolUse || []).filter(group =>
    group.hooks?.some(hook => hook.command?.includes('xats-bind-hook.mjs')));
  assert.equal(bindHooks.length, 0, 'no PreToolUse xats bind hook is wired');

  // An install that still carries the old hook loses it, without touching
  // unrelated PreToolUse entries.
  settings.hooks.PreToolUse = [
    { matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/bin/true' }] },
    { matcher: '^mcp__cross-agent-teams__.*$', hooks: [{ type: 'command', command: 'node /home/u/.xats/xats-bind-hook.mjs' }] },
  ];
  fs.writeFileSync(paths.claudeSettings, JSON.stringify(settings, null, 2));
  fs.writeFileSync(path.join(paths.xatsRoot, 'xats-bind-hook.mjs'), '// stale');
  installClaude(paths, { baseUrl: 'http://127.0.0.1:9102' });
  settings = JSON.parse(fs.readFileSync(paths.claudeSettings, 'utf8'));
  assert.equal((settings.hooks.PreToolUse || []).filter(group =>
    group.hooks?.some(hook => hook.command?.includes('xats-bind-hook.mjs'))).length, 0);
  assert.ok((settings.hooks.PreToolUse || []).some(group =>
    group.hooks?.some(hook => hook.command === '/usr/bin/true')), 'user hooks are preserved');
  assert.ok(!fs.existsSync(path.join(paths.xatsRoot, 'xats-bind-hook.mjs')), 'stale file removed');
});
