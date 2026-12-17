// owner-key.mjs: the owner's signing key and the signed owner message.
//
// The owner is a person, not a session. Lanes must be able to tell "the owner
// decided X" from "a peer says the owner decided X". The only thing that makes
// that difference is a signature by a key only the owner's devices hold,
// checked against a public key each receiving device pinned itself.
//
// Reuses the device identity primitives (lib/peer-identity.mjs): an Ed25519
// key, identified by the first 128 bits of the SHA-256 of its SPKI DER.
//
// What a signature binds (see ownerFields): the recipient (team, name,
// device), the subject, the SHA-256 of the body, where replies go, the issue
// time, and a nonce. So a valid owner message cannot be:
//   - edited (body/subject hash),
//   - redirected to another lane (recipient),
//   - re-aimed for replies (reply_to),
//   - replayed later (issue time window + per-receiver nonce memory).
// Who carried it does not matter: any session may relay a signed message, and
// no session can turn an unsigned one into an owner message.
import { createHash, createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDeviceIdentity, publicId, validateDeviceIdentity } from './peer-identity.mjs';

export const OWNER_ENVELOPE_VERSION = 1;
/** A signed message is honoured this long after it was signed. */
export const OWNER_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Clock skew tolerated for a signature dated in the future. */
export const OWNER_MAX_SKEW_MS = 5 * 60 * 1000;
export const OWNER_ENVELOPE_MAX_BYTES = 4096;
const ID_RE = /^[a-f0-9]{32}$/;
const NONCE_RE = /^[a-f0-9]{32}$/;
const DEVICE_RE = /^[a-z0-9_-]{1,64}$/;

export function xatsHome(env = process.env) {
  return env.XATS_HOME || path.join(env.HOME || env.USERPROFILE || os.homedir(), '.xats');
}

/** The private key: only on owner devices. */
export function ownerKeyPath(env = process.env) {
  return env.XATS_OWNER_KEY || path.join(xatsHome(env), 'owner', 'owner-key.json');
}

/** The pinned public key: on every device that should honour owner messages. */
export function ownerPinPath(env = process.env) {
  return env.XATS_OWNER_PIN || path.join(xatsHome(env), 'owner.pub.json');
}

export function sha256Hex(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

export function createOwnerKey() {
  const identity = createDeviceIdentity();
  return { version: 1, ownerId: identity.deviceId, publicKey: identity.publicKey, privateKey: identity.privateKey };
}

export function validateOwnerKey(key) {
  validateDeviceIdentity({ version: 1, deviceId: key?.ownerId, publicKey: key?.publicKey, privateKey: key?.privateKey });
  return key;
}

/** A pin record: the public half only, with its id recomputed, never trusted. */
export function ownerPin(publicKey, { pinnedAt = Date.now() } = {}) {
  let key;
  try {
    key = createPublicKey(publicKey);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('not ed25519');
  } catch {
    throw new Error('invalid_owner_public_key');
  }
  const der = key.export({ type: 'spki', format: 'der' });
  const pem = key.export({ type: 'spki', format: 'pem' }).toString();
  return { version: 1, ownerId: publicId(der), publicKey: pem, pinnedAt };
}

export function validPin(pin) {
  if (!pin || pin.version !== 1 || typeof pin.publicKey !== 'string' || !ID_RE.test(pin.ownerId || '')) return false;
  try { return ownerPin(pin.publicKey).ownerId === pin.ownerId; } catch { return false; }
}

function writePrivate(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch { /* Windows ACLs differ */ }
  fs.renameSync(tmp, file);
}

export function saveOwnerKey(key, env = process.env) {
  validateOwnerKey(key);
  const file = ownerKeyPath(env);
  if (fs.existsSync(file)) throw new Error('owner_key_exists');
  writePrivate(file, key);
  return file;
}

export function loadOwnerKey(env = process.env) {
  const file = ownerKeyPath(env);
  return validateOwnerKey(JSON.parse(fs.readFileSync(file, 'utf8')));
}

export function savePin(pin, env = process.env) {
  if (!validPin(pin)) throw new Error('invalid_owner_pin');
  const file = ownerPinPath(env);
  writePrivate(file, pin);
  return file;
}

/** The pinned owner key, or null when none (or a malformed one) is pinned. */
export function loadPin(env = process.env) {
  try {
    const pin = JSON.parse(fs.readFileSync(ownerPinPath(env), 'utf8'));
    return validPin(pin) ? pin : null;
  } catch {
    return null;
  }
}

function validAddress(to) {
  return to && typeof to === 'object' && typeof to.team === 'string' && to.team.length > 0 && to.team.length <= 256 &&
    typeof to.name === 'string' && to.name.length > 0 && to.name.length <= 256 &&
    typeof to.device === 'string' && DEVICE_RE.test(to.device);
}

function ownerFields(e) {
  return {
    v: e.v,
    kind: 'xats-owner-message',
    owner_id: e.owner_id,
    issued_at: e.issued_at,
    nonce: e.nonce,
    to: { team: e.to.team, name: e.to.name, device: e.to.device },
    subject_sha256: e.subject_sha256,
    body_sha256: e.body_sha256,
    reply_to: e.reply_to ?? null,
  };
}

/**
 * Sign one message for one recipient. Returns the envelope as a compact JSON
 * string, which travels next to (not instead of) the message body.
 */
export function signOwnerMessage(key, { to, subject = null, body, replyTo = null, now = Date.now(), nonce = randomBytes(16).toString('hex') }) {
  validateOwnerKey(key);
  if (!validAddress(to)) throw new Error('owner_message_needs_full_recipient');
  if (typeof body !== 'string' || !body) throw new Error('owner_message_needs_body');
  if (replyTo !== null && (typeof replyTo !== 'string' || !replyTo || replyTo.length > 512)) throw new Error('invalid_reply_to');
  const envelope = {
    v: OWNER_ENVELOPE_VERSION,
    owner_id: key.ownerId,
    issued_at: now,
    nonce,
    to: { team: to.team, name: to.name, device: to.device },
    subject_sha256: sha256Hex(subject ?? ''),
    body_sha256: sha256Hex(body),
    reply_to: replyTo,
  };
  envelope.sig = sign(null, Buffer.from(JSON.stringify(ownerFields(envelope))), key.privateKey).toString('base64url');
  return JSON.stringify(envelope);
}

/**
 * Decide whether `envelope` makes this message the owner's words for this
 * recipient, here, now. Never throws. `ok` only when every check passes; the
 * reason names the first one that failed.
 *
 * Replay is the caller's half: a verified result carries the nonce, which the
 * receiver must not have accepted before.
 */
export function verifyOwnerEnvelope(raw, { pin, recipient, subject = null, body, now = Date.now() }) {
  let envelope;
  if (typeof raw !== 'string' || !raw || Buffer.byteLength(raw) > OWNER_ENVELOPE_MAX_BYTES) return { ok: false, reason: 'malformed_owner_envelope' };
  try { envelope = JSON.parse(raw); } catch { return { ok: false, reason: 'malformed_owner_envelope' }; }
  if (!envelope || envelope.v !== OWNER_ENVELOPE_VERSION || !ID_RE.test(envelope.owner_id || '') ||
      !Number.isSafeInteger(envelope.issued_at) || !NONCE_RE.test(envelope.nonce || '') || !validAddress(envelope.to) ||
      typeof envelope.sig !== 'string' || !/^[A-Za-z0-9_-]+$/.test(envelope.sig) ||
      (envelope.reply_to !== null && envelope.reply_to !== undefined && (typeof envelope.reply_to !== 'string' || envelope.reply_to.length > 512))) {
    return { ok: false, reason: 'malformed_owner_envelope' };
  }
  if (!validPin(pin)) return { ok: false, reason: 'no_owner_key_pinned' };
  if (envelope.owner_id !== pin.ownerId) return { ok: false, reason: 'not_the_pinned_owner' };
  let signed = false;
  try {
    signed = verify(null, Buffer.from(JSON.stringify(ownerFields(envelope))), pin.publicKey, Buffer.from(envelope.sig, 'base64url'));
  } catch { signed = false; }
  if (!signed) return { ok: false, reason: 'bad_owner_signature' };
  if (envelope.body_sha256 !== sha256Hex(body) || envelope.subject_sha256 !== sha256Hex(subject ?? '')) {
    return { ok: false, reason: 'owner_message_altered' };
  }
  if (!recipient || envelope.to.team !== recipient.team || envelope.to.name !== recipient.name || envelope.to.device !== recipient.device) {
    return { ok: false, reason: 'owner_message_for_another_recipient' };
  }
  if (envelope.issued_at > now + OWNER_MAX_SKEW_MS) return { ok: false, reason: 'owner_message_from_the_future' };
  if (now - envelope.issued_at > OWNER_MAX_AGE_MS) return { ok: false, reason: 'owner_message_expired' };
  return { ok: true, ownerId: envelope.owner_id, nonce: envelope.nonce, issuedAt: envelope.issued_at, replyTo: envelope.reply_to ?? null };
}
