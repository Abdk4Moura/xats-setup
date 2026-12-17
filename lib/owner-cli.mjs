// `xats-setup owner ...`: the owner's key and signed messages.
//
//   owner init                 on an owner device: make the owner key (0600)
//                              and pin its public half here; prints the public key
//   owner pin <file|PEM>       on every device: pin the owner's public key
//                              (refuses to replace a different pin without --replace)
//   owner show                 what is pinned here, and whether the private key is here
//   owner sign --to name:device [--team T] [--subject S] [--reply-to name:device] <body>
//                              print a signed envelope for one recipient, to pass to
//                              any relay (send_message owner_envelope)
//   owner send --to ... <body> sign and send from this device as "owner"
//   owner inbox                read replies sent to "owner" on this device
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createOwnerKey, loadOwnerKey, loadPin, ownerKeyPath, ownerPin, ownerPinPath, saveOwnerKey, savePin, signOwnerMessage, xatsHome,
} from './owner-key.mjs';

const OWNER_AGENT = 'owner';

function parse(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--replace') flags.replace = true;
    else if (/^--[a-z]/.test(arg)) { flags[arg.slice(2)] = argv[i + 1]; i += 1; }
    else rest.push(arg);
  }
  return { flags, rest };
}

function baseUrl(env) {
  if (env.XATS_BASE) return env.XATS_BASE;
  try {
    const port = Number.parseInt(fs.readFileSync(path.join(xatsHome(env), 'port'), 'utf8').trim(), 10);
    if (Number.isInteger(port) && port > 0 && port < 65536) return `http://127.0.0.1:${port}`;
  } catch { /* default */ }
  return 'http://127.0.0.1:9100';
}

function recipient(flags) {
  const to = String(flags.to || '');
  const colon = to.lastIndexOf(':');
  if (colon <= 0 || colon === to.length - 1) throw new Error('--to must be name:device (the signature names one exact recipient)');
  return { team: flags.team || 'default', name: to.slice(0, colon), device: to.slice(colon + 1) };
}

async function call(env, fetchImpl, method, pathname, body) {
  const res = await fetchImpl(baseUrl(env) + pathname, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${pathname}: ${data.error || res.status}${data.reason ? ` (${data.reason})` : ''}`);
  return data;
}

export async function runOwnerCli(argv, { env = process.env, fetchImpl = globalThis.fetch, out = (line) => console.log(line) } = {}) {
  const [command = 'help', ...args] = argv;
  const { flags, rest } = parse(args);
  if (command === 'init') {
    const key = createOwnerKey();
    const file = saveOwnerKey(key, env);
    savePin(ownerPin(key.publicKey), env);
    out(`owner key written to ${file} (keep it on owner devices only)`);
    out(`owner id ${key.ownerId}; pin it on every device with: npx xats-setup owner pin <file with the key below>`);
    out(key.publicKey.trim());
    return 0;
  }
  if (command === 'pin') {
    const source = rest[0];
    if (!source) throw new Error('usage: owner pin <file|PEM>');
    const text = fs.existsSync(source) ? fs.readFileSync(source, 'utf8') : source;
    const pin = ownerPin(text.includes('BEGIN') ? text : text.replace(/\\n/g, '\n'));
    const current = loadPin(env);
    if (current && current.ownerId !== pin.ownerId && !flags.replace) {
      throw new Error(`a different owner key (${current.ownerId}) is pinned; pass --replace to change it`);
    }
    savePin(pin, env);
    out(`pinned owner ${pin.ownerId} in ${ownerPinPath(env)}`);
    return 0;
  }
  if (command === 'show') {
    const pin = loadPin(env);
    out(`pinned owner: ${pin ? pin.ownerId : 'none'} (${ownerPinPath(env)})`);
    out(`owner key here: ${fs.existsSync(ownerKeyPath(env)) ? 'yes' : 'no'}`);
    return 0;
  }
  if (command === 'sign' || command === 'send') {
    const body = rest.join(' ');
    if (!body) throw new Error(`usage: owner ${command} --to name:device [--team T] [--subject S] [--reply-to name:device] <body>`);
    const to = recipient(flags);
    const envelope = signOwnerMessage(loadOwnerKey(env), {
      to, subject: flags.subject ?? null, body, replyTo: flags['reply-to'] ?? null,
    });
    if (command === 'sign') { out(envelope); return 0; }
    await call(env, fetchImpl, 'POST', '/api/register', {
      name: OWNER_AGENT, team: to.team, role: 'owner', agent_type: 'custom', agent_type_name: 'owner-cli',
    });
    const sent = await call(env, fetchImpl, 'POST', '/api/send', {
      from: { team: to.team, name: OWNER_AGENT },
      to: { name: `${to.name}:${to.device}`, team: to.team },
      ...(flags.subject ? { subject: flags.subject } : {}),
      body, relay_owner: true, owner_envelope: envelope,
    });
    out(JSON.stringify({ message_id: sent.message_id, owner_status: sent.owner_status ?? null, owner_reason: sent.owner_reason ?? null }));
    return 0;
  }
  if (command === 'inbox') {
    const team = flags.team || 'default';
    const inbox = await call(env, fetchImpl, 'GET', `/api/inbox?team=${encodeURIComponent(team)}&name=${OWNER_AGENT}`);
    for (const m of inbox.messages || []) out(`#${m.event_id} from ${m.from_name}:${m.from_device}${m.subject ? ` [${m.subject}]` : ''}\n${m.body}\n`);
    if (!(inbox.messages || []).length) out('no new replies');
    return 0;
  }
  out('usage: npx xats-setup owner <init|pin|show|sign|send|inbox>');
  out(`  keys: ${ownerKeyPath(env)} (private, owner devices) and ${ownerPinPath(env)} (pinned public key)`);
  out(`  host: ${os.hostname()}`);
  return command === 'help' ? 0 : 2;
}
