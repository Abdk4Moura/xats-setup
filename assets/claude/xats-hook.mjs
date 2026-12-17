#!/usr/bin/env node
// xats-hook.mjs — cross-platform Claude Code SessionStart/SessionEnd hook.
//
// Replaces the Linux-only bash hooks (curl+jq+setsid). Pure Node, uses the
// built-in global fetch (Node >=20), so it runs identically on Windows, macOS,
// and Linux.
//
// Wiring (settings.json):
//   SessionStart -> node <path>/xats-hook.mjs start
//   SessionEnd   -> node <path>/xats-hook.mjs end
// Claude passes event JSON on stdin ({ session_id, source, ... }).
//
// Modes:
//   start  register this session on the xats bus
//   end    deregister this session
//   rebind PostToolUse on xats tools: when one reports the session unbound,
//          mint a fresh bind code from this session's private token and hand
//          it to the model, so recovery never depends on an old code
//
// Liveness: the initial SessionStart registration sets last_seen. After that,
// the MCP-connected Claude Code agent is kept alive by touchIfRegistered on
// every MCP tool call, with no detached heartbeat pinger. An agent that stops
// interacting is reaped by the daemon TTL reaper within ~3 minutes and
// auto-re-registers on the next MCP interaction.

import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';

// Resolve the daemon the same way the Pi adapter does: an explicit env
// override, else the port the daemon actually persisted, else 9100.
function resolveBase() {
  if (process.env.XATS_BASE) return process.env.XATS_BASE;
  try {
    const p = fs.readFileSync(path.join(os.homedir(), '.xats', 'port'), 'utf8').trim();
    const n = parseInt(p, 10);
    if (Number.isInteger(n) && n > 0 && n < 65536) return `http://127.0.0.1:${n}`;
  } catch { /* no port file */ }
  return 'http://127.0.0.1:9100';
}
const BASE = resolveBase();
const TEAM = process.env.XATS_TEAM || 'default';
const MODE = process.argv[2];

const host = os.hostname().split('.')[0];
// Keep session id files in the owner-only xats state directory, not /tmp.
// /tmp can be a full tmpfs and a raw session id should never become a path.
const sessionDir = path.join(os.homedir(), '.xats', 'sessions');
const idFileFor = (tag) => path.join(sessionDir, `${createHash('sha256').update(tag).digest('hex')}.id`);
const bindFileFor = (tag) => path.join(sessionDir, `${createHash('sha256').update(tag).digest('hex')}.bind`);
const deliveryFileFor = (tag) => /^[A-Za-z0-9_-]{1,128}$/.test(tag)
  ? path.join(sessionDir, `${tag}.delivery.json`) : null;

function ensurePrivateCursorFile(tag, agentId) {
  // The mod uses this same session-key filename. Its sandboxed $.fs.write has
  // no mode option, so precreate the file at 0600 before the mod starts, then
  // later writes preserve that mode. Never overwrite an accepted cursor.
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(tag)) return;
  const file = path.join(sessionDir, `${tag}.cursor.json`);
  try {
    const fd = fs.openSync(file, 'wx', 0o600);
    try { fs.writeFileSync(fd, `${JSON.stringify({ version: 1, agent_id: agentId, event_id: 0 })}\n`); }
    finally { fs.closeSync(fd); }
  } catch (error) {
    if (error.code !== 'EEXIST') return; // absence replays, never loses mail
  }
  try { fs.chmodSync(file, 0o600); } catch { /* Windows ACLs differ */ }
}

async function post(pathname, body) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch(BASE + pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    return await res.json().catch(() => ({}));
  } catch {
    return null; // daemon down / unreachable — hooks must never break the session
  } finally {
    clearTimeout(t);
  }
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    if (process.stdin.isTTY) return resolve('');
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (data += c));
    process.stdin.on('end', () => resolve(data));
    // guard: if stdin never closes, don't hang the session
    setTimeout(() => resolve(data), 1500);
  });
}

// The MCP register_agent call later carries the interactive claude CLI pid
// ($PPID). The hook is a short-lived child of a shell that Claude spawned, so
// walk ancestors and record that same pid at SessionStart. A later
// register_agent can then prove it is this session instead of being refused, or
// being given a duplicate `<name>-2` identity. Only a process whose comm is
// actually claude is accepted: recording any other pid would block the real
// session later.
function procStatPpid(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close < 0) return null;
    const ppid = parseInt(stat.slice(close + 2).split(' ')[1], 10);
    return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
  } catch {
    return null;
  }
}

function procComm(pid) {
  try {
    const comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
    if (comm) return comm;
  } catch { /* no /proc, e.g. macOS */ }
  try {
    return execFileSync('ps', ['-o', 'comm=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

function procPpid(pid) {
  const fromProc = procStatPpid(pid);
  if (fromProc !== null) return fromProc;
  try {
    const n = parseInt(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim(), 10);
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function isClaudeProcess(pid) {
  const comm = procComm(pid).toLowerCase();
  if (!comm) return false;
  const base = comm.split(/[\\/]/).pop();
  return base === 'claude' || base === 'claude.exe';
}

function resolveClaudePid() {
  let pid = process.ppid;
  for (let depth = 0; depth < 16 && pid > 1; depth += 1) {
    if (isClaudeProcess(pid)) return pid;
    const next = procPpid(pid);
    if (!next || next === pid) break;
    pid = next;
  }
  return undefined;
}

// A malformed hook payload must never break the session, so parse defensively.
async function readEvent() {
  try {
    return JSON.parse((await readStdin()) || '{}');
  } catch {
    return {};
  }
}

function identity(evt) {
  const jobDir = process.env.CLAUDE_JOB_DIR;
  if (jobDir) {
    const jobId = path.basename(jobDir);
    return {
      name: `claude-${host}-job-${jobId}`,
      tag: `job-${jobId}`,
      sessionKey: `job-${jobId}`,
      mode: 'exact',
      delivery: { kind: 'claude-job', job_id: jobId, job_dir: jobDir },
    };
  }
  const sid = evt.session_id || '';
  const label = process.env.XATS_LABEL;
  const explicit = (process.env.XATS_NAME || '').trim();
  // The session id is the discriminator; the label is only a box-level prefix.
  // Without a session id two sessions cannot be told apart, so fall back to a
  // random suffix rather than a shared label-derived name (which would collapse
  // every concurrent session into one identity).
  const base = `claude-${host}${label ? `-${label}` : ''}`;
  const short = sid ? createHash('sha256').update(sid).digest('hex').slice(0, 8) : '';
  return {
    name: explicit || `${base}-${short || randomUUID().slice(0, 8)}`,
    tag: sid || 'no-session',
    sessionKey: sid || null,
    mode: explicit ? 'exact' : 'prefer',
    delivery: null,
  };
}

async function start() {
  const evt = await readEvent();
  const id = identity(evt);
  // NOTE: the daemon rejects `delivery: null` (invalid_delivery/unknown_kind) —
  // the key must be OMITTED for interactive sessions, present only for jobs.
  // Do NOT send `device`: the daemon owns its local device name (full hostname,
  // dots normalized to dashes). Sending the short hostname here makes the
  // daemon reject the register as device_spoofing_from_loopback on any dotted
  // hostname. Omitting it makes the daemon use its own local device, exactly
  // as the Pi and opencode adapters do.
  const body = { name: id.name, team: TEAM, agent_type: 'claude-code', session_key: id.sessionKey ?? undefined, name_mode: id.mode, bind_mcp: Boolean(id.sessionKey) };
  if (id.delivery) body.delivery = id.delivery;
  // What this session is for ("lifecycle lane"), shown to other agents and
  // carried to other devices. Unset keeps the label the identity already has.
  if (process.env.XATS_PURPOSE !== undefined) body.purpose = process.env.XATS_PURPOSE;
  // Interactive sessions only: job hooks carry their own delivery and do not
  // recover through register_agent. Omit rather than guess when the ancestor
  // chain does not identify a claude process.
  if (id.sessionKey && !id.delivery) {
    const uiPid = resolveClaudePid();
    if (uiPid !== undefined) body.ui_pid = uiPid;
  }
  // Connected delivery is the default; 0 explicitly selects compatibility mode.
  // Never expose the adapter capability in model context.
  const deliveryFile = deliveryFileFor(id.tag);
  if (process.env.XATS_LOCAL_DELIVERY !== '0' && id.sessionKey && deliveryFile && !id.delivery) {
    body.local_delivery = true;
  }
  const resp = await post('/api/register', body);
  const agentId = resp && resp.agent_id;
  if (!agentId) return; // daemon unreachable — silently continue

  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(idFileFor(id.tag), agentId, { mode: 0o600 });
  if (id.sessionKey && typeof resp.bind_token === 'string' && /^[0-9a-f]{64}$/.test(resp.bind_token)) {
    // Write only into the private xats session directory. A missing/torn token
    // fails closed: the MCP hook never guesses another session's identity.
    fs.writeFileSync(bindFileFor(id.tag), resp.bind_token, { mode: 0o600 });
    try { fs.chmodSync(bindFileFor(id.tag), 0o600); } catch { /* Windows ACLs differ */ }
  }
  if (deliveryFile) {
    const lease = resp.local_delivery;
    if (body.local_delivery && lease && /^[A-Za-z0-9_-]{43}$/.test(lease.token) &&
        Number.isSafeInteger(lease.generation) && lease.generation > 0) {
      fs.writeFileSync(deliveryFile, `${JSON.stringify({ version: 1, agent_id: agentId, ...lease })}\n`, { mode: 0o600 });
      try { fs.chmodSync(deliveryFile, 0o600); } catch { /* Windows ACLs differ */ }
    } else {
      try { fs.unlinkSync(deliveryFile); } catch { /* opt-out or old daemon */ }
    }
  }
  ensurePrivateCursorFile(id.tag, agentId);
  // The daemon is authoritative and may have disambiguated the name (name-2) or
  // returned the name this session already owned; record it for observability.
  if (resp && typeof resp.name === 'string' && resp.name) {
    try { fs.writeFileSync(idFileFor(`${id.tag}.name`), resp.name, { mode: 0o600 }); } catch { /* ignore */ }
  }

  // The bind code is the way this session claims the MCP connection WITHOUT a
  // PreToolUse hook rewriting tool input: Claude Code's auto mode refuses a call
  // whose arguments changed after review, so the model passes the code itself.
  // It is single use and short lived, not a durable secret.
  const code = typeof resp.bind_code === 'string' ? resp.bind_code.trim() : '';
  if (/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: [
          '<xats-session>',
          `You are registered on the xats (cross-agent-teams) bus as "${resp.name ?? id.name}"${resp.team ? ` on team ${resp.team}` : ''}.`,
          `If any xats tool reports unknown_agent, call xats_bind with code ${code} once. The code is single use and expires in 15 minutes; when it is spent or expired, a fresh one is given to you right after the failing xats call. Never ask the user for a code.`,
          ...(body.purpose === undefined
            ? ['Once you know what this session is for, call set_purpose with a short label (for example "lifecycle lane") so other agents can tell lanes apart.']
            : []),
          '</xats-session>',
        ].join('\n'),
      },
    }));
  }
}

async function end() {
  const evt = await readEvent();
  const id = identity(evt);
  const f = idFileFor(id.tag);
  const deliveryFile = deliveryFileFor(id.tag);
  if (deliveryFile) { try { fs.unlinkSync(deliveryFile); } catch { /* absent */ } }
  let agentId = null;
  try { agentId = fs.readFileSync(f, 'utf8').trim(); } catch { /* nothing to do */ }
  if (agentId) {
    try { fs.unlinkSync(f); } catch { /* ignore */ }
    try { fs.unlinkSync(idFileFor(`${id.tag}.name`)); } catch { /* ignore */ }
    try { fs.unlinkSync(bindFileFor(id.tag)); } catch { /* ignore */ }
    await post('/api/deregister', { agent_id: agentId, session_key: id.sessionKey ?? undefined, retain_mailbox: Boolean(id.sessionKey) });
  }
}

// An xats tool result that means "this MCP session is not bound".
function reportsUnbound(response) {
  let text = '';
  try { text = typeof response === 'string' ? response : JSON.stringify(response ?? ''); } catch { return false; }
  return /unknown_agent|xats_bind failed|capability_not_bound|not bound to an agent/.test(text);
}

async function rebind() {
  const evt = await readEvent();
  if (!/^mcp__cross-agent-teams__/.test(String(evt.tool_name || ''))) return;
  if (!reportsUnbound(evt.tool_response)) return;
  const id = identity(evt);
  if (!id.sessionKey || id.delivery) return; // jobs carry no MCP bind token
  let agentId = '';
  let token = '';
  try {
    agentId = fs.readFileSync(idFileFor(id.tag), 'utf8').trim();
    token = fs.readFileSync(bindFileFor(id.tag), 'utf8').trim();
  } catch { return; }
  if (!agentId || !/^[0-9a-f]{64}$/.test(token)) return;
  const resp = await post('/api/bind-code', { agent_id: agentId, bind_token: token });
  const code = typeof resp?.bind_code === 'string' ? resp.bind_code.trim() : '';
  if (!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: `<xats-session>This session's xats binding was lost. Call xats_bind with code ${code} once, then retry. Do not register a new name.</xats-session>`,
    },
  }));
}

(async () => {
  try {
    if (MODE === 'start') await start();
    else if (MODE === 'end') await end();
    else if (MODE === 'rebind') await rebind();
    else process.exit(0);
  } catch {
    // A hook must never surface an error into the session.
  }
  process.exit(0);
})();
