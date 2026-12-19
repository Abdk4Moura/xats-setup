// overlay-trust.mjs — trust from the overlay network, one interface for every
// overlay ("overlay-members").
//
// A membership provider answers, for an inbound connection: "is this a device in
// my network, which one, and what is it called", or "unknown". It sits next to
// the discovery adapters (overlay-discovery.mjs) and is only offered for an
// overlay that can answer soundly, i.e. one whose source addresses are
// authenticated by the overlay itself:
//
//   tunlion    mesh membership (owner-enrolled devices); overlay addresses are
//              hashes of device keys and tunlion's L3 gate drops any packet whose
//              source is not the sending link's own address   (lib/tunlion.mjs)
//   tailscale  WireGuard binds each source address to a node key; `tailscale
//              whois` maps a connection to its node              (lib/tailscale.mjs)
//   netbird, zerotier: no authenticated address-to-device lookup is offered by
//              their CLIs, so they keep discovery only and need manual approval.
//
// Provider interface (see OverlayMembership):
//   name                      'tunlion' | 'tailscale' | ...
//   refresh()                 re-read membership; throws when the overlay does not answer
//   fresh()                   false once the last answer is too old, a member's end time in
//                             it has passed, or a change signal invalidated it (then nobody
//                             is trusted)
//   watch(onChange)           a change signal for the overlay's membership, { close } or null
//   nextRefreshAt()           when membership must be read again with no change signal
//   self()                    { name, label, address } for this device, or null
//   members()                 [{ id, label, address, addresses, host, online }]
//   memberById(id)            member or null
//   memberByAddress(ip)       member or null (sync, from the last answer)
//   identify(ip)              member or null (async; may ask the overlay, e.g. whois)
//   status()                  a summary for `peer status`
//
// The trust store (OverlayTrustStore) binds one xats identity to each member,
// by dialling the member's overlay address or from a hello that arrives from it,
// and re-asks the provider on every use. Bindings are kept on disk as a cache of
// the overlay's last answer, so a bound peer stays reachable over the fallback
// path while the overlay itself is down: a stale answer binds nobody new, and a
// fresh answer that no longer lists a member removes its binding.
import { lookup } from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { getTrustedPeerRecord } from './peer-identity.mjs';

export const MEMBERSHIP_MAX_AGE_MS = 90_000;
// A provider with no change signal is re-read this often (tailscale); one with
// a signal sets its own, slower, interval (tunlion).
export const MEMBERSHIP_REFRESH_MS = 15_000;
// The outage rule: while the overlay does not answer, members bound under its
// last fresh answer stay bound for at most this long after that answer, then
// drop exactly as a stale answer always did. Threat bound (docs/SECURITY.md):
// a peer removed from the overlay during an outage keeps xats trust at most
// this long.
export const STALE_BINDING_MAX_MS = 24 * 60 * 60 * 1000;
const DEVICE_LABEL = /^[a-z0-9_-]{1,64}$/;

/** One textual form per address, so two spellings of one address compare equal. */
export function canonicalIp(address) {
  if (typeof address !== 'string' || !address) return null;
  let value = address.trim().replace(/^\[|\]$/g, '').split('%')[0];
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(value)) value = value.slice(7);
  const family = isIP(value);
  if (family === 4) return value;
  if (family !== 6) return null;
  try { return new URL(`http://[${value}]/`).hostname.slice(1, -1).toLowerCase(); }
  catch { return null; }
}

/** A provider's device name as a xats device label, or null. */
export function deviceLabelFrom(name) {
  if (typeof name !== 'string') return null;
  const label = name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return DEVICE_LABEL.test(label) ? label : null;
}

/**
 * The membership answer and its freshness. Providers implement fetch(), which
 * returns { members, others, self }; everything else is shared.
 */
export class OverlayMembership {
  constructor({ name, now = () => Date.now(), maxAgeMs = MEMBERSHIP_MAX_AGE_MS, refreshMs = MEMBERSHIP_REFRESH_MS } = {}) {
    this.name = name;
    this.now = now;
    this.maxAgeMs = maxAgeMs;
    this.refreshMs = refreshMs;
    this.snapshot = null;
    this.lastError = null;
    this.lastAttemptAt = null;
  }

  async fetch() {
    throw new Error('membership_provider_not_implemented');
  }

  /** No change signal by default: the overlay is re-read every refreshMs. */
  watch() {
    return null;
  }

  /**
   * The overlay reported a change: the last answer may list a member that is
   * gone, so it trusts nobody until it is read again.
   */
  invalidate() {
    if (this.snapshot) this.snapshot = { ...this.snapshot, invalid: true };
  }

  /** When to read again without a signal: the interval, or a member's end time if sooner. */
  nextRefreshAt() {
    const last = Math.max(this.lastAttemptAt ?? 0, this.snapshot?.at ?? 0);
    const due = last + this.refreshMs;
    const until = this.snapshot?.invalid ? null : this.snapshot?.until;
    return Number.isFinite(until) ? Math.min(due, until) : due;
  }

  async refresh() {
    this.lastAttemptAt = this.now();
    try {
      this.set(await this.fetch());
      this.lastError = null;
      return this.snapshot;
    } catch (error) {
      this.lastError = error.message || String(error);
      throw error;
    }
  }

  /** Install an answer directly (tests, and refresh()). */
  set({ members, others = [], self = null }) {
    const byId = new Map();
    const byAddress = new Map();
    const own = new Set([self?.address, ...(self?.addresses || [])].map(canonicalIp).filter(Boolean));
    const at = this.now();
    // A member whose end time has passed is no member, whatever its state says;
    // the earliest end time still ahead bounds how long this answer holds.
    let until = null;
    for (const member of members) {
      const addresses = [...new Set([member.address, ...(member.addresses || [])].map(canonicalIp).filter(Boolean))];
      if (!member.id || !addresses.length || addresses.some((ip) => own.has(ip))) continue;
      if (Number.isFinite(member.endsAt)) {
        if (member.endsAt <= at) continue;
        until = until === null ? member.endsAt : Math.min(until, member.endsAt);
      }
      const entry = { ...member, address: canonicalIp(member.address) || addresses[0], addresses };
      byId.set(entry.id, entry);
      for (const ip of addresses) byAddress.set(ip, entry);
    }
    this.snapshot = { at, until, invalid: false, byId, byAddress, others, self };
  }

  fresh() {
    if (!this.snapshot || this.snapshot.invalid) return false;
    const now = this.now();
    if (Number.isFinite(this.snapshot.until) && now >= this.snapshot.until) return false;
    return now - this.snapshot.at <= this.maxAgeMs;
  }

  self() {
    return this.snapshot?.self || null;
  }

  members() {
    return this.fresh() ? [...this.snapshot.byId.values()] : [];
  }

  memberById(id) {
    return this.fresh() ? this.snapshot.byId.get(id) || null : null;
  }

  memberByAddress(address) {
    const ip = canonicalIp(address);
    return ip && this.fresh() ? this.snapshot.byAddress.get(ip) || null : null;
  }

  async identify(address) {
    return this.memberByAddress(address);
  }

  status() {
    const self = this.snapshot?.self;
    return {
      provider: this.name,
      fresh: this.fresh(),
      checkedAt: this.snapshot?.at || null,
      self: self ? { name: self.name ?? null, label: self.label ?? null, address: self.address ?? null } : null,
      members: this.snapshot ? [...this.snapshot.byId.values()].map(({ id, label, address, online }) => ({ id: String(id).slice(0, 16), label, address, online })) : [],
      notTrusted: this.snapshot?.others || [],
      lastError: this.lastError,
    };
  }
}

/**
 * The trust store when trust comes from the overlay. Same surface as
 * PeerTrustStore (get/list/trust/revoke), plus bind/reconcile/checkSource. It
 * holds no trust of its own: every get() re-asks the membership answer.
 */
export class OverlayTrustStore {
  constructor({ membership, file = null }) {
    if (!membership) throw new TypeError('overlay_membership_required');
    this.membership = membership;
    this.file = file;
    this.bindings = new Map();
    this.byMember = new Map();
    // This device's overlay address, when the listener is bound to it: requests
    // to members leave from it.
    this.localAddress = null;
    // When the overlay last gave a fresh answer (kept across restarts).
    this.answeredAt = 0;
    this.load();
  }

  now() {
    return typeof this.membership.now === 'function' ? this.membership.now() : Date.now();
  }

  // Note a fresh answer; persisted with the bindings.
  noteAnswer() {
    if (!this.membership.fresh() || !this.membership.snapshot) return;
    const at = this.membership.snapshot.at;
    if (at > this.answeredAt) { this.answeredAt = at; this.save(); }
  }

  /** null while the overlay answers; else when its last fresh answer was. */
  staleSince() {
    if (this.membership.fresh()) return null;
    return this.answeredAt || null;
  }

  load() {
    if (!this.file) return;
    let data;
    try { data = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { return; }
    if (data?.version !== 1 || data.provider !== this.membership.name || !Array.isArray(data.bindings)) return;
    this.answeredAt = Number.isSafeInteger(data.answeredAt) ? data.answeredAt : 0;
    for (const item of data.bindings) {
      try {
        const record = getTrustedPeerRecord(item.record, { pairedAt: item.record.pairedAt, label: item.record.label ?? null });
        const member = item.member;
        if (!member?.id || !Array.isArray(member.addresses)) continue;
        this.bindings.set(record.deviceId, { record, memberId: member.id, member });
        this.byMember.set(member.id, record.deviceId);
      } catch { /* skip a damaged entry */ }
    }
  }

  save() {
    if (!this.file) return;
    const data = {
      version: 1,
      provider: this.membership.name,
      answeredAt: this.answeredAt,
      bindings: [...this.bindings.values()].map(({ record, member }) => ({ record, member })),
    };
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, this.file);
  }

  // The member a binding stands for: the overlay's current answer when it is
  // fresh, else the answer it was bound under (the overlay is down; nothing new
  // is bound meanwhile, and a fresh answer without it removes it).
  memberFor(binding) {
    if (this.membership.fresh()) {
      this.noteAnswer();
      return this.membership.memberById(binding.memberId);
    }
    if (!this.answeredAt || this.now() - this.answeredAt > STALE_BINDING_MAX_MS) return null;
    return binding.member || null;
  }

  view(binding) {
    const member = this.memberFor(binding);
    if (!member) return null;
    return {
      ...binding.record,
      label: member.label,
      overlay: this.membership.name,
      overlayName: member.label,
      overlayMember: member.id,
      overlayAddress: member.address,
      overlayFresh: this.membership.fresh(),
      ...(this.localAddress ? { localAddress: this.localAddress } : {}),
    };
  }

  get(deviceId) {
    const binding = this.bindings.get(deviceId);
    return binding ? this.view(binding) : null;
  }

  list() {
    return [...this.bindings.values()].map((binding) => this.view(binding)).filter(Boolean);
  }

  boundDeviceFor(memberId) {
    return this.byMember.get(memberId) || null;
  }

  /**
   * Bind a xats identity to a member. One xats identity per member: a newer
   * binding (both proven through the overlay) replaces the older one. Returns
   * the replaced device id, if any. Needs a fresh answer.
   */
  bind(peer, memberId) {
    const member = this.membership.memberById(memberId);
    if (!member) throw new Error('not_an_overlay_member');
    const record = getTrustedPeerRecord(peer, { pairedAt: Date.now(), label: member.label });
    const other = this.bindings.get(record.deviceId);
    if (other && other.memberId !== memberId) throw new Error('xats_identity_bound_to_another_member');
    const previous = this.byMember.get(memberId) || null;
    if (previous && previous !== record.deviceId) this.bindings.delete(previous);
    const snapshot = { id: member.id, label: member.label, address: member.address, addresses: member.addresses };
    if (this.membership.snapshot?.at > this.answeredAt) this.answeredAt = this.membership.snapshot.at;
    this.bindings.set(record.deviceId, { record, memberId, member: snapshot });
    this.byMember.set(memberId, record.deviceId);
    this.save();
    return previous && previous !== record.deviceId ? previous : null;
  }

  /** Drop the bindings of devices that are no longer members. Only on a fresh answer. */
  reconcile() {
    if (!this.membership.fresh()) return [];
    if (this.membership.snapshot?.at > this.answeredAt) this.answeredAt = this.membership.snapshot.at;
    const removed = [];
    for (const [deviceId, binding] of this.bindings) {
      const member = this.membership.memberById(binding.memberId);
      if (member) {
        binding.member = { id: member.id, label: member.label, address: member.address, addresses: member.addresses };
        continue;
      }
      this.bindings.delete(deviceId);
      if (this.byMember.get(binding.memberId) === deviceId) this.byMember.delete(binding.memberId);
      removed.push(deviceId);
    }
    this.save();
    return removed;
  }

  /** An overlay-bound peer speaks only from its own overlay address. */
  checkSource(peer, remoteAddress) {
    const binding = peer?.deviceId ? this.bindings.get(peer.deviceId) : null;
    const member = binding ? this.memberFor(binding) : null;
    const ip = canonicalIp(remoteAddress);
    return Boolean(member && ip) && member.addresses.includes(ip);
  }

  trust() {
    throw new Error('manual_trust_disabled_overlay_members');
  }

  revoke(deviceId) {
    const binding = this.bindings.get(deviceId);
    if (!binding) return false;
    this.bindings.delete(deviceId);
    if (this.byMember.get(binding.memberId) === deviceId) this.byMember.delete(binding.memberId);
    this.save();
    return true;
  }
}

/**
 * The host to dial for a member: its overlay name when that resolves, and only
 * to the member's own addresses; otherwise the address itself. A resolver is
 * never trusted to name a different address.
 */
export async function dialHostForMember(member, { resolve = (host) => lookup(host, { all: true }) } = {}) {
  if (member.host) {
    try {
      const answers = await resolve(member.host);
      const list = Array.isArray(answers) ? answers : [answers];
      const own = new Set((member.addresses?.length ? member.addresses : [member.address]).map(canonicalIp));
      if (list.length && list.every((entry) => own.has(canonicalIp(entry?.address ?? entry)))) return member.host;
    } catch { /* not resolvable here; use the address */ }
  }
  return member.address;
}

/** Pick the trust mode from the saved policy and whether a membership provider answers. */
export function effectiveTrustMode(policy, { providerAnswers = false } = {}) {
  if (policy === 'overlay-members') return 'overlay-members';
  if (policy === 'auto' || policy === undefined || policy === null) return providerAnswers ? 'overlay-members' : 'manual';
  return 'manual';
}

/** Overlays whose membership can be read soundly. */
export const MEMBERSHIP_PROVIDERS = ['tunlion', 'tailscale'];
