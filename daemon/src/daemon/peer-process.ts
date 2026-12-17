import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, readlinkSync } from 'node:fs'

/**
 * Which local process opened a loopback TCP connection to this daemon, and its
 * ancestors. Used only to re-attach an MCP session after a daemon restart: a
 * Claude session's own process (its recorded ui pid) proves which identity the
 * reconnecting session is, without guessing between several.
 *
 * Every probe fails closed: an unreadable answer is an empty list.
 */
const MAX_DEPTH = 32

function parsePort(hex: string): number {
  return Number.parseInt(hex.split(':').pop() ?? '', 16)
}

function linuxSocketInode(clientPort: number, serverPort: number): string | null {
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = ''
    try { text = readFileSync(table, 'utf8') } catch { continue }
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/)
      if (cols.length < 10) continue
      if (parsePort(cols[1]) === clientPort && parsePort(cols[2]) === serverPort) return cols[9]
    }
  }
  return null
}

function linuxSocketOwner(inode: string): number | null {
  const want = `socket:[${inode}]`
  let pids: string[] = []
  try { pids = readdirSync('/proc').filter((name) => /^\d+$/.test(name)) } catch { return null }
  for (const pid of pids) {
    let fds: string[] = []
    try { fds = readdirSync(`/proc/${pid}/fd`) } catch { continue }
    for (const fd of fds) {
      try { if (readlinkSync(`/proc/${pid}/fd/${fd}`) === want) return Number(pid) } catch { /* gone */ }
    }
  }
  return null
}

function run(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
}

/** The pid that owns the client end of 127.0.0.1:clientPort -> :serverPort. */
export function loopbackClientPid(clientPort: number, serverPort: number, platform = process.platform): number | null {
  if (!Number.isInteger(clientPort) || !Number.isInteger(serverPort) || clientPort <= 0 || serverPort <= 0) return null
  try {
    if (platform === 'linux') {
      const inode = linuxSocketInode(clientPort, serverPort)
      return inode && inode !== '0' ? linuxSocketOwner(inode) : null
    }
    if (platform === 'darwin') {
      const out = run('/usr/sbin/lsof', ['-nP', `-iTCP:${clientPort}`, '-sTCP:ESTABLISHED', '-Fpn'])
      let pid: number | null = null
      for (const line of out.split('\n')) {
        if (line.startsWith('p')) pid = Number(line.slice(1))
        else if (line.startsWith('n') && line.includes(`:${clientPort}->`) && line.endsWith(`:${serverPort}`)) return pid
      }
      return null
    }
    if (platform === 'win32') {
      const out = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter 'LocalPort = ${clientPort} AND RemotePort = ${serverPort}' | Select-Object -First 1).OwningProcess`])
      const pid = Number(out.trim())
      return Number.isInteger(pid) && pid > 0 ? pid : null
    }
  } catch { /* fail closed */ }
  return null
}

function parentTable(platform: string): Map<number, number> | null {
  try {
    if (platform === 'darwin') {
      const table = new Map<number, number>()
      for (const line of run('/bin/ps', ['-axo', 'pid=,ppid=']).split('\n')) {
        const [pid, ppid] = line.trim().split(/\s+/).map(Number)
        if (pid > 0) table.set(pid, ppid)
      }
      return table
    }
  } catch { /* fail closed */ }
  return null
}

function parentOf(pid: number, platform: string, table: Map<number, number> | null): number | null {
  if (table) return table.get(pid) ?? null
  try {
    if (platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      // The command may contain spaces and parentheses: fields follow the last ')'.
      const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      return Number(after[1])
    }
  } catch { /* fail closed */ }
  return null
}

/** pid and its ancestors, nearest first; stops at init or after MAX_DEPTH. */
export function processAncestry(pid: number | null, platform = process.platform): number[] {
  const table = parentTable(platform)
  const chain: number[] = []
  let current = pid
  while (current && current > 1 && chain.length < MAX_DEPTH && !chain.includes(current)) {
    chain.push(current)
    const parent = parentOf(current, platform, table)
    if (!parent || !Number.isInteger(parent)) break
    current = parent
  }
  return chain
}

/**
 * The calling process of a loopback connection and its ancestors, nearest
 * first. Windows answers both in one PowerShell call: the CIM provider is slow
 * to start (process-proof.mjs allows it 20 s), so one call, not one per step.
 */
export function callerProcessChain(clientPort: number, serverPort: number, platform = process.platform): number[] {
  if (!Number.isInteger(clientPort) || !Number.isInteger(serverPort) || clientPort <= 0 || serverPort <= 0) return []
  if (platform === 'win32') {
    try {
      const script = "$ErrorActionPreference='Stop'; " +
        `$c = Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter 'LocalPort = ${clientPort} AND RemotePort = ${serverPort}' | Select-Object -First 1; ` +
        "if (-not $c) { exit 0 }; $parents = @{}; Get-CimInstance Win32_Process | ForEach-Object { $parents[[int]$_.ProcessId] = [int]$_.ParentProcessId }; " +
        `$p = [int]$c.OwningProcess; $chain = @(); while ($p -gt 4 -and $chain.Count -lt ${MAX_DEPTH} -and -not ($chain -contains $p)) { $chain += $p; $p = $parents[$p] }; $chain -join ','`
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
        { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
      return out.trim().split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0)
    } catch { return [] }
  }
  return processAncestry(loopbackClientPid(clientPort, serverPort, platform), platform)
}
