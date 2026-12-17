import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

/**
 * The overlay's name for this device, when an overlay that names devices is
 * here: tunlion's owner-signed device name, else the tailnet machine name. Used
 * as the default device label so `name:device` addresses match the names the
 * overlay (and its peers' xats bridges) use.
 *
 * The last answer is cached next to the database, so a start while the overlay
 * is not yet answering keeps the same label instead of flipping to the hostname.
 */
type Run = (binary: string, args: string[]) => string

const LABEL = /^[a-z0-9_-]{1,64}$/

function toLabel(name: unknown): string | null {
  if (typeof name !== 'string') return null
  const label = name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  return LABEL.test(label) ? label : null
}

function findBinary(command: string, env: NodeJS.ProcessEnv): string | null {
  const home = env.HOME || env.USERPROFILE || homedir()
  const dirs = [
    ...String(env.PATH || '').split(delimiter).filter(Boolean),
    join(home, '.local', 'bin'), '/usr/local/bin', '/opt/homebrew/bin', '/usr/bin',
  ]
  const names = process.platform === 'win32' ? [`${command}.exe`, command] : [command]
  for (const dir of dirs) for (const name of names) {
    const file = join(dir, name)
    if (existsSync(file)) return file
  }
  return null
}

const defaultRun: Run = (binary, args) =>
  execFileSync(binary, args, { timeout: 4000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })

function tunlionName(binary: string, run: Run, env: NodeJS.ProcessEnv): string | null {
  const routes: Array<[string, string[]]> = [[binary, ['addr', '--json']]]
  // Only a root-owned binary nobody else can write ever runs under sudo.
  const elevated = process.platform === 'win32' || env.XATS_TUNLION_SUDO === 'off' ? null
    : [binary, '/usr/local/bin/tunlion', '/usr/bin/tunlion'].find((file) => {
      try { const s = statSync(file); return file.startsWith('/') && s.isFile() && s.uid === 0 && (s.mode & 0o022) === 0 } catch { return false }
    })
  if (elevated) routes.push(['sudo', ['-n', '--', elevated, 'addr', '--json']])
  for (const [cmd, args] of routes) {
    try {
      const out = JSON.parse(run(cmd, args))
      // An answer from a tunlion with no running daemon is this user's empty
      // config, not the mesh device.
      if (out?.ok === true && out?.l3?.mode !== 'none' && out?.overlayV6) {
        const label = toLabel(out.name)
        if (label) return label
      }
    } catch { /* next route */ }
  }
  return null
}

function tailscaleName(binary: string, run: Run): string | null {
  try {
    const out = JSON.parse(run(binary, ['status', '--json']))
    if (out?.BackendState && out.BackendState !== 'Running') return null
    const dns = typeof out?.Self?.DNSName === 'string' ? out.Self.DNSName.split('.')[0] : out?.Self?.HostName
    return toLabel(dns)
  } catch { return null }
}

export function overlayDeviceName({
  env = process.env,
  home,
  run = defaultRun,
  which = (command: string) => findBinary(command, env),
}: { env?: NodeJS.ProcessEnv; home?: string; run?: Run; which?: (command: string) => string | null } = {}): string | null {
  if (env.XATS_OVERLAY_NAME === 'off') return null
  const cache = home ? join(home, 'overlay-device') : null
  const tunlion = env.XATS_TUNLION === 'off' ? null : (env.XATS_TUNLION_BIN || which('tunlion'))
  const tailscale = env.XATS_TAILSCALE === 'off' ? null : (env.XATS_TAILSCALE_BIN || which('tailscale'))
  const live = (tunlion && tunlionName(tunlion, run, env)) || (tailscale && tailscaleName(tailscale, run)) || null
  if (live) {
    if (cache) {
      try { mkdirSync(home!, { recursive: true }); writeFileSync(cache, `${live}\n`) } catch { /* best effort */ }
    }
    return live
  }
  // An overlay is installed but not answering yet: keep the last name it gave.
  if (cache && (tunlion || tailscale)) {
    try { return toLabel(readFileSync(cache, 'utf8')) } catch { /* none yet */ }
  }
  return null
}
