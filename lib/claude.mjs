// claude.mjs — wire Claude Code onto the bus, cross-platform.
//   1. install the Node hook (xats-hook.mjs) to a stable path
//   2. add SessionStart/SessionEnd hooks in settings.json (idempotent merge)
//   3. add the cross-agent-teams MCP http entry in ~/.claude.json
//   4. install the xats mod and point CLAUDE_CODE_PLUGIN_DIRS at it
//   5. optionally add the channel proxy stdio entry (legacy wake transport)
//
// The mod owns delivery and drawing: it renders xats mail as native Claude Code
// UI and hands it to Claude as a plugin-attributed prompt. The channel proxy is
// therefore opt-in; with both active a message would wake the session twice.
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { log, isDry, copyFile, readConfigJson, writeConfigJson, writeConfigFile, ensureDir, isConfigObject, configError, copyConfigTree } from './log.mjs';
import { nodeBin, IS_WIN } from './platform.mjs';
import { BASE_URL } from './constants.mjs';
import { daemonLayout } from './daemon.mjs';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const HOOK_SRC = path.join(__dir, '..', 'assets', 'claude', 'xats-hook.mjs');
const MOD_SRC = path.join(__dir, '..', 'assets', 'claude', 'mod');
const SKILL_SRC = path.join(__dir, '..', 'assets', 'claude', 'SKILL.md');
const MARKER = 'xats-hook';

// Ensure one command-hook entry for `event` invoking our hook with `mode`.
function ensureHook(settings, event, command, matcher = '') {
  settings.hooks = settings.hooks || {};
  const groups = settings.hooks[event] = settings.hooks[event] || [];
  for (const g of groups) {
    for (const h of (g.hooks || [])) {
      if (typeof h.command === 'string' && h.command.includes(MARKER)) {
        if (h.command !== command || (g.matcher ?? '') !== matcher) { h.command = command; g.matcher = matcher; return 'updated'; }
        return 'present';
      }
    }
  }
  groups.push({ matcher, hooks: [{ type: 'command', command }] });
  return 'added';
}

// Retire the old PreToolUse bind hook. It rewrote tool arguments to carry a
// secret, and Claude Code's auto mode refuses a call whose arguments changed
// after review. Only remove entries that are ours; preserve everything else.
export function removeBindHook(settings) {
  settings.hooks = settings.hooks || {};
  const groups = settings.hooks.PreToolUse;
  if (!Array.isArray(groups)) return 'absent';
  let removed = false;
  const kept = [];
  for (const group of groups) {
    const hooks = Array.isArray(group.hooks) ? group.hooks : [];
    const ours = hooks.filter((hook) => typeof hook.command === 'string' && hook.command.includes('xats-bind-hook.mjs'));
    if (!ours.length) { kept.push(group); continue; }
    const rest = hooks.filter((hook) => !ours.includes(hook));
    removed = true;
    // A user may have grouped their own hook with ours. Keep their group intact
    // and drop only our entry.
    if (rest.length) kept.push({ ...group, hooks: rest });
  }
  if (!removed) return 'absent';
  if (kept.length) settings.hooks.PreToolUse = kept;
  else delete settings.hooks.PreToolUse;
  return 'removed';
}

// An older xats install used shell hooks. Running both generations registers
// the same session twice under different names, so remove only those exact
// legacy commands while preserving unrelated user hooks.
export function removeLegacyClaudeHooks(settings) {
  let removed = false;
  for (const event of ['SessionStart', 'SessionEnd']) {
    if (!Array.isArray(settings.hooks?.[event])) continue;
    settings.hooks[event] = settings.hooks[event].filter((group) => {
      if (!Array.isArray(group.hooks)) return true;
      const before = group.hooks.length;
      group.hooks = group.hooks.filter((hook) =>
        !/[\\/](?:session-start|session-end)-xats\.sh(?:\s|$)/.test(hook.command || ''));
      if (group.hooks.length !== before) removed = true;
      return before === 0 || group.hooks.length > 0;
    });
  }
  return removed;
}

// Copy the mod and make Claude Code load it from its plugin directory list.
// CLAUDE_CODE_PLUGIN_DIRS is the supported way to load a plugin directory from
// a location that is not a marketplace install.
function installMod(paths) {
  const dest = path.join(paths.xatsRoot, 'claude-mod');
  if (isDry()) {
    log.dry(`copy xats mod -> ${dest}`);
    return dest;
  }
  copyConfigTree(MOD_SRC, dest);
  log.ok(`mod -> ${dest}`);
  return dest;
}

// Windows joins CLAUDE_CODE_PLUGIN_DIRS with ';', POSIX with ':'. The separator
// is a parameter so both can be tested on one machine.
export function ensurePluginDir(settings, dir, sep = IS_WIN ? ';' : ':') {
  settings.env = settings.env || {};
  const current = typeof settings.env.CLAUDE_CODE_PLUGIN_DIRS === 'string' ? settings.env.CLAUDE_CODE_PLUGIN_DIRS : '';
  const parts = current.split(sep).map((s) => s.trim()).filter(Boolean);
  if (parts.includes(dir)) return 'present';
  parts.push(dir);
  settings.env.CLAUDE_CODE_PLUGIN_DIRS = parts.join(sep);
  return 'added';
}

function validateClaudeConfig(settings, cj, paths) {
  const check = (ok, file, section) => { if (!ok) throw configError(file, `invalid ${section} structure`); };
  if ('env' in settings) {
    check(isConfigObject(settings.env), paths.claudeSettings, 'env');
    if ('CLAUDE_CODE_PLUGIN_DIRS' in settings.env) check(typeof settings.env.CLAUDE_CODE_PLUGIN_DIRS === 'string', paths.claudeSettings, 'env.CLAUDE_CODE_PLUGIN_DIRS');
  }
  if ('hooks' in settings) {
    check(isConfigObject(settings.hooks), paths.claudeSettings, 'hooks');
    for (const groups of Object.values(settings.hooks)) {
      check(Array.isArray(groups), paths.claudeSettings, 'hook groups');
      for (const group of groups) {
        check(isConfigObject(group) && Array.isArray(group.hooks), paths.claudeSettings, 'hook group');
        for (const hook of group.hooks) {
          check(isConfigObject(hook), paths.claudeSettings, 'hook');
          if ('command' in hook) check(typeof hook.command === 'string', paths.claudeSettings, 'hook command');
        }
      }
    }
  }
  if ('mcpServers' in cj) {
    check(isConfigObject(cj.mcpServers), paths.claudeJson, 'mcpServers');
    if ('cross-agent-teams' in cj.mcpServers) check(isConfigObject(cj.mcpServers['cross-agent-teams']), paths.claudeJson, 'cross-agent-teams');
  }
}

export function preflightClaudeConfig(paths) {
  const settings = readConfigJson(paths.claudeSettings, {});
  const cj = readConfigJson(paths.claudeJson, {});
  validateClaudeConfig(settings, cj, paths);
  return { settings, cj };
}

export function installClaude(paths, { withChannel = false, baseUrl = BASE_URL } = {}) {
  log.step('Claude Code: hook + settings + MCP entry');
  if (!fs.existsSync(paths.claudeDir)) {
    log.warn(`~/.claude not found — Claude Code not installed here; skipping (safe to re-run later)`);
    return { skipped: true };
  }

  // Validate every config before touching any installed files.
  const { settings, cj } = preflightClaudeConfig(paths);

  // 1. hook file
  const hookDest = path.join(paths.xatsRoot, 'xats-hook.mjs');
  ensureDir(paths.xatsRoot);
  copyFile(HOOK_SRC, hookDest);
  // The PreToolUse bind hook rewrote tool arguments to inject a secret token.
  // Claude Code's auto mode refuses a call whose arguments differ from what it
  // reviewed, which blocked every xats tool call. Binding now happens through
  // the xats_bind tool with a short code the model passes itself, so the hook is
  // retired here and removed from existing installs below.
  const staleBindHook = path.join(paths.xatsRoot, 'xats-bind-hook.mjs');
  if (isDry()) log.dry(`remove retired hook ${staleBindHook}`);
  else {
    let stale;
    try { stale = fs.readFileSync(staleBindHook); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (stale !== undefined) {
      const backup = `${staleBindHook}.xats-backup-${randomUUID()}`;
      writeConfigFile(backup, stale);
      log.info(`retired hook backup: ${backup}`);
      fs.unlinkSync(staleBindHook);
    }
  }

  // 2. settings.json hooks (cross-platform command: `node "<path>" <mode>`)
  const q = (s) => `"${s}"`;
  const startCmd = `${q(nodeBin())} ${q(hookDest)} start`;
  const endCmd = `${q(nodeBin())} ${q(hookDest)} end`;
  const rebindCmd = `${q(nodeBin())} ${q(hookDest)} rebind`;
  const legacyRemoved = removeLegacyClaudeHooks(settings);
  const a = ensureHook(settings, 'SessionStart', startCmd);
  const b = ensureHook(settings, 'SessionEnd', endCmd);
  // Bind recovery: only xats tool results, so no other tool pays for a node start.
  const d = ensureHook(settings, 'PostToolUse', rebindCmd, '^mcp__cross-agent-teams__.*$');
  const c = removeBindHook(settings);
  if (a === 'present' && b === 'present' && d === 'present' && c === 'absent') log.info('Claude xats hooks already wired');
  log.ok(`hooks: SessionStart=${a}, SessionEnd=${b}, PostToolUse=${d}, PreToolUse=${c === 'removed' ? 'retired' : 'none'}`);

  // 3. MCP entries in ~/.claude.json
  cj.mcpServers = cj.mcpServers || {};

  const httpCur = cj.mcpServers['cross-agent-teams'];
  const httpWant = { ...httpCur, type: 'http', url: `${baseUrl}/mcp` };
  // Retire the managed stdio transport, not user headers, env or other options.
  delete httpWant.command;
  delete httpWant.args;
  const httpChanged = JSON.stringify(httpCur) !== JSON.stringify(httpWant);
  if (httpChanged) cj.mcpServers['cross-agent-teams'] = httpWant;
  if (httpChanged) log.ok('MCP http -> ' + httpWant.url);
  else log.info('MCP http entry already present');

  // 4. The xats mod: native drawing + attributed delivery.
  const modDest = installMod(paths);
  const envState = ensurePluginDir(settings, modDest);
  if (legacyRemoved || a !== 'present' || b !== 'present' || c !== 'present' || d !== 'present' || envState === 'added') writeConfigJson(paths.claudeSettings, settings);
  log.ok(`mod plugin dir: ${envState}`);

  // 5. The legacy channel proxy is retired: the xats mod delivers, and the daemon
  // we own has no channel entry point. Clean up an entry from earlier installs.
  let channelChanged = false;
  if (cj.mcpServers['cross-agent-teams-channel'] !== undefined) {
    delete cj.mcpServers['cross-agent-teams-channel'];
    channelChanged = true;
    log.ok('removed channel proxy MCP entry (retired; the xats mod delivers)');
  }
  if (withChannel) log.warn('--with-channel is retired: Claude delivery is the xats mod');

  if (httpChanged || channelChanged) writeConfigJson(paths.claudeJson, cj);

  // Claude has MCP tool names, not Pi's xats_* tools. Keep its skill separate.
  copyFile(SKILL_SRC, path.join(paths.claudeDir, 'skills', 'xats', 'SKILL.md'));
  // Adopted names are kept alive by the daemon now (keeper_agent_id); the
  // separate heartbeat script this used to install is gone.
  const heartbeatDest = path.join(paths.xatsRoot, 'cc-heartbeat.sh');
  if (!isDry() && fs.existsSync(heartbeatDest)) fs.unlinkSync(heartbeatDest);

  return { hookDest, modDest };
}
