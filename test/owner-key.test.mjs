// The owner signature rules (lib/owner-key.mjs). Test keys only.
import './helpers/hermetic.mjs';
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createOwnerKey, loadPin, ownerPin, savePin, saveOwnerKey, loadOwnerKey, signOwnerMessage, verifyOwnerEnvelope,
  OWNER_MAX_AGE_MS,
} from '../lib/owner-key.mjs'
import { runOwnerCli } from '../lib/owner-cli.mjs'

const owner = createOwnerKey()
const pin = ownerPin(owner.publicKey)
const to = { team: 'default', name: 'coordinator', device: 'dovm' }
const body = 'ship it'
const check = (envelope, over = {}) => verifyOwnerEnvelope(envelope, { pin, recipient: to, subject: null, body, ...over })

test('a signed owner message verifies for its recipient, body and subject', () => {
  const envelope = signOwnerMessage(owner, { to, body, replyTo: 'relay:build-1' })
  const verdict = check(envelope)
  assert.equal(verdict.ok, true)
  assert.equal(verdict.replyTo, 'relay:build-1')
  assert.equal(verdict.ownerId, owner.ownerId)
})

test('a forged signature is refused: another key, or another key claiming the owner id', () => {
  const stranger = createOwnerKey()
  assert.equal(check(signOwnerMessage(stranger, { to, body })).reason, 'not_the_pinned_owner')
  const claimed = { ...JSON.parse(signOwnerMessage(stranger, { to, body })), owner_id: owner.ownerId }
  assert.equal(check(JSON.stringify(claimed)).reason, 'bad_owner_signature')
  const flipped = JSON.parse(signOwnerMessage(owner, { to, body }))
  flipped.sig = flipped.sig.slice(0, -2) + (flipped.sig.endsWith('AA') ? 'BB' : 'AA')
  assert.equal(check(JSON.stringify(flipped)).reason, 'bad_owner_signature')
})

test('a relay cannot alter, re-aim or redirect a genuine owner message', () => {
  const envelope = signOwnerMessage(owner, { to, body, replyTo: 'relay:build-1' })
  assert.equal(check(envelope, { body: 'delete everything' }).reason, 'owner_message_altered')
  assert.equal(check(envelope, { subject: 'new subject' }).reason, 'owner_message_altered')
  assert.equal(check(envelope, { recipient: { ...to, name: 'lane-2' } }).reason, 'owner_message_for_another_recipient')
  assert.equal(check(envelope, { recipient: { ...to, device: 'build-1' } }).reason, 'owner_message_for_another_recipient')
  const redirected = { ...JSON.parse(envelope), reply_to: 'attacker:build-1' }
  assert.equal(check(JSON.stringify(redirected)).reason, 'bad_owner_signature')
})

test('old, future-dated, malformed or unpinned envelopes are refused', () => {
  const now = Date.now()
  assert.equal(check(signOwnerMessage(owner, { to, body, now: now - OWNER_MAX_AGE_MS - 1000 }), { now }).reason, 'owner_message_expired')
  assert.equal(check(signOwnerMessage(owner, { to, body, now: now + 10 * 60_000 }), { now }).reason, 'owner_message_from_the_future')
  assert.equal(check('not json').reason, 'malformed_owner_envelope')
  assert.equal(check(signOwnerMessage(owner, { to, body }), { pin: null }).reason, 'no_owner_key_pinned')
  assert.throws(() => signOwnerMessage(owner, { to: { team: 'default', name: 'coordinator' }, body }), /full_recipient/)
})

test('keys and pins round-trip through private files; a pin never carries a private key', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-owner-key-'))
  try {
    const env = { XATS_HOME: dir }
    saveOwnerKey(owner, env)
    assert.equal(loadOwnerKey(env).ownerId, owner.ownerId)
    assert.throws(() => saveOwnerKey(createOwnerKey(), env), /owner_key_exists/)
    savePin(ownerPin(owner.privateKey), env)
    const stored = fs.readFileSync(path.join(dir, 'owner.pub.json'), 'utf8')
    assert.doesNotMatch(stored, /PRIVATE/)
    assert.equal(loadPin(env).ownerId, owner.ownerId)
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'owner', 'owner-key.json')).mode & 0o777, 0o600)
    // A tampered pin (id not matching its key) is ignored, not trusted.
    fs.writeFileSync(path.join(dir, 'owner.pub.json'), JSON.stringify({ ...JSON.parse(stored), ownerId: 'f'.repeat(32) }))
    assert.equal(loadPin(env), null)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('owner CLI: init pins locally, pin refuses to silently replace, sign emits a verifiable envelope', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-owner-cli-'))
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-owner-cli-b-'))
  try {
    const lines = []
    const out = (line) => lines.push(line)
    assert.equal(await runOwnerCli(['init'], { env: { XATS_HOME: dir }, out }), 0)
    const pem = lines.join('\n').match(/-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/)[0]
    assert.equal(await runOwnerCli(['pin', pem], { env: { XATS_HOME: other }, out }), 0)
    const stranger = createOwnerKey()
    await assert.rejects(() => runOwnerCli(['pin', stranger.publicKey], { env: { XATS_HOME: other }, out }), /different owner key/)
    lines.length = 0
    assert.equal(await runOwnerCli(['sign', '--to', 'coordinator:dovm', 'hello', 'lanes'], { env: { XATS_HOME: dir }, out }), 0)
    const verdict = verifyOwnerEnvelope(lines[0], { pin: loadPin({ XATS_HOME: other }), recipient: to, body: 'hello lanes' })
    assert.equal(verdict.ok, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(other, { recursive: true, force: true })
  }
})
