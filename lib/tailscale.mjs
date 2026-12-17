// tailscale.mjs — the tailscale membership provider for overlay-members trust
// (see overlay-trust.mjs for the interface).
//
//   * Membership: nodes of this tailnet as this machine's tailscaled sees them
//     (`tailscale status --json`). Nodes shared in from another tailnet are not
//     members. Optionally restricted to the same user, or to a tag.
//   * Binding: WireGuard admits a packet only if its source address is in the
//     sending node key's allowed IPs, so a connection from a node's tailnet
//     address was sent by that node. `tailscale whois` (LocalAPI) maps the
//     source of a hello to its node; the node must also be a member.
//   * Name: the node's MagicDNS machine name.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { resolveOverlayBinary } from './overlay-discovery.mjs';
import { OverlayMembership, canonicalIp, deviceLabelFrom } from './overlay-trust.mjs';

function machineName(node) {
  const dns = typeof node?.DNSName === 'string' ? node.DNSName.replace(/\.$/, '') : '';
  return dns ? dns.split('.')[0] : (typeof node?.HostName === 'string' ? node.HostName : null);
}

function nodeAddresses(list) {
  return (Array.isArray(list) ? list : []).map((entry) => canonicalIp(String(entry).split('/')[0])).filter(Boolean);
}

/** `restrict`: '' (whole tailnet), 'same-user', or 'tag:<name>'. */
export function parseTailscaleMembers(payload, { restrict = '' } = {}) {
  if (!payload || typeof payload !== 'object' || !payload.Self) throw new Error('tailscale_status_unavailable');
  if (payload.BackendState && payload.BackendState !== 'Running') throw new Error(`tailscale_${String(payload.BackendState).toLowerCase()}`);
  const selfNode = payload.Self;
  const selfAddresses = nodeAddresses(selfNode.TailscaleIPs);
  const self = { name: machineName(selfNode), label: deviceLabelFrom(machineName(selfNode)), address: selfAddresses[0] || null, addresses: selfAddresses };
  const members = [];
  const others = [];
  for (const node of Object.values(payload.Peer || {})) {
    if (!node || typeof node !== 'object') continue;
    const name = machineName(node);
    const why = !node.ID && !node.PublicKey ? 'no_id'
      : node.ShareeNode === true ? 'shared_from_another_tailnet'
        : restrict === 'same-user' && node.UserID !== selfNode.UserID ? 'other_user'
          : restrict.startsWith('tag:') && !(Array.isArray(node.Tags) && node.Tags.includes(restrict)) ? 'missing_tag'
            : null;
    if (why) { others.push({ name, reason: why }); continue; }
    const addresses = nodeAddresses(node.TailscaleIPs);
    if (!addresses.length) { others.push({ name, reason: 'no_address' }); continue; }
    members.push({
      id: String(node.ID || node.PublicKey),
      name,
      label: deviceLabelFrom(name),
      address: addresses[0],
      addresses,
      host: typeof node.DNSName === 'string' && node.DNSName ? node.DNSName.replace(/\.$/, '') : null,
      online: node.Online === true,
      publicKey: typeof node.PublicKey === 'string' ? node.PublicKey : null,
    });
  }
  return { members, others, self };
}

function defaultExec(binary, args, { timeoutMs }) {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout));
    });
  });
}

export class TailscaleClient {
  constructor({ env = process.env, exec = defaultExec, binary = null, timeoutMs = 10_000, exists = (file) => fs.existsSync(file) } = {}) {
    this.env = env;
    this.exec = exec;
    this.timeoutMs = timeoutMs;
    this.binary = binary || env.XATS_TAILSCALE_BIN || resolveOverlayBinary('tailscale', env, exists);
  }

  available() {
    return Boolean(this.binary) && this.env.XATS_TAILSCALE !== 'off';
  }

  async status() {
    return JSON.parse(await this.exec(this.binary, ['status', '--json'], { timeoutMs: this.timeoutMs }));
  }

  async whois(ip) {
    return JSON.parse(await this.exec(this.binary, ['whois', '--json', ip], { timeoutMs: this.timeoutMs }));
  }
}

export class TailscaleMembership extends OverlayMembership {
  constructor({ client, restrict = '', ...options } = {}) {
    super({ name: 'tailscale', ...options });
    if (!client) throw new TypeError('tailscale_client_required');
    this.client = client;
    this.restrict = restrict;
  }

  available() {
    return typeof this.client.available === 'function' ? this.client.available() : true;
  }

  async fetch() {
    return parseTailscaleMembers(await this.client.status(), { restrict: this.restrict });
  }

  // The authenticated answer for one connection: which node sent it.
  async identify(address) {
    const ip = canonicalIp(address);
    if (!ip || !this.fresh()) return null;
    let answer;
    try { answer = await this.client.whois(ip); } catch { return null; }
    const node = answer?.Node;
    if (!node || !nodeAddresses(node.Addresses).includes(ip)) return null;
    // status --json names a node by its StableID; whois carries StableID and
    // the node key. Either must name the member that owns the address.
    const member = (node.StableID && this.memberById(String(node.StableID)))
      || this.members().find((m) => m.publicKey && m.publicKey === node.Key) || null;
    return member && member.addresses.includes(ip) ? member : null;
  }
}
