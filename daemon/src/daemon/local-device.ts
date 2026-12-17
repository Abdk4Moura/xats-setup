import { createHash } from 'node:crypto'
import { hostname } from 'node:os'

/**
 * The derived default is the host's short name: the part of an address people
 * say ("build-1", "dovm", "abduls-macbook"), not a provider FQDN or a ".local"
 * mDNS suffix. A label is part of every cross-machine address (`name:device`),
 * so it must mean something to the person typing it.
 */
export function shortHostname(name: string): string {
  const first = name.trim().split('.')[0]
  return first && first.length > 0 ? first : name
}

export function resolveLocalDeviceLabel(explicit?: string, host: string = hostname()): string {
  return normalizeDeviceLabel(explicit ?? shortHostname(host), explicit === undefined)
}

/**
 * The label daemons derived before the short-hostname default: the whole
 * hostname, normalized. Only used to find rows written under it when a database
 * has no recorded label yet, so an upgrade keeps those identities.
 */
export function legacyDerivedDeviceLabel(host: string = hostname()): string {
  return normalizeDeviceLabel(host, true)
}

function normalizeDeviceLabel(raw: string, derived: boolean): string {
  // An explicit label is a contract; a hostname is whatever the box is called.
  // CI runners and managed Macs routinely exceed 64 chars, and refusing to start
  // over that is a first-run failure no user can diagnose.
  if (raw.includes(':') && !derived) {
    throw new Error('invalid_device_label')
  }

  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')

  if (normalized.length === 0) {
    // Empty result only auto-falls back when the user did not supply --device.
    // Explicit empty/whitespace/all-replaced labels are a misconfiguration —
    // surface it instead of silently aliasing distinct hosts to "local".
    if (!derived) {
      throw new Error('invalid_device_label')
    }
    return 'local'
  }
  if (normalized.length > 64) {
    if (!derived) {
      throw new Error('invalid_device_label')
    }
    // 55 + '-' + 8 hex = 64: deterministic across restarts, hash-suffixed so long
    // hostnames sharing a prefix stay distinct.
    const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 8)
    return `${normalized.slice(0, 55).replace(/-+$/, '')}-${digest}`
  }
  return normalized
}
