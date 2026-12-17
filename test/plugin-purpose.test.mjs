// The Pi extension and both OpenCode plugins pass XATS_PURPOSE to the daemon as
// the identity's purpose label on every registration, and send none when it is
// unset, so a resumed session keeps the label it already has.
//
// Each plugin source is bundled against small fake host modules and driven in
// a child process (the plugins start timers that would keep the test alive)
// against a stub bus that records what /api/register receives.
import './helpers/hermetic.mjs';
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

function fakeModule(root, name, source) {
  const dir = path.join(root, 'node_modules', ...name.split('/'))
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, type: 'module', main: 'index.mjs' }))
  fs.writeFileSync(path.join(dir, 'index.mjs'), source)
}

const PROXY = 'const any = new Proxy(function () {}, { get: (_t, k) => k === "then" ? undefined : any, apply: () => any, construct: () => any });'

// How each host loads the plugin and starts a session, as the child runs it.
const HOSTS = {
  pi: {
    source: 'assets/pi/xats.ts',
    fakes: {
      typebox: `${PROXY}\nexport const Type = any;`,
      '@earendil-works/pi-tui': 'export class Box { addChild() {} }\nexport class Text {}',
      '@earendil-works/pi-coding-agent': 'export {}',
    },
    drive: `
      const handlers = {}
      const pi = new Proxy({}, { get: (_t, k) => k === 'on' ? (event, fn) => { handlers[event] = fn } : () => {} })
      mod.default(pi)
      const ui = { setStatus() {}, theme: { fg: (_c, s) => s }, notify() {} }
      await handlers.session_start({}, { sessionManager: { getSessionId: () => 'pi-session-1' }, ui })
    `,
  },
  opencode: {
    source: 'assets/plugins/xats-register.ts',
    fakes: {
      '@opencode-ai/plugin': 'const schema = new Proxy({}, { get: () => () => schema });\nexport const tool = (def) => def;\ntool.schema = schema;',
    },
    drive: `
      const client = { session: { list: async () => ({ data: [{ id: 'oc-session-1', time: { updated: Date.now() } }] }), promptAsync: async () => ({}) } }
      await mod.default({ client, directory: process.cwd(), worktree: process.cwd() })
    `,
  },
  'opencode-v2': {
    source: 'assets/plugins/xats-register-v2.ts',
    fakes: {
      '@opencode/plugin': 'export const Plugin = { define: (def) => def }',
    },
    drive: `
      const ctx = {
        location: { directory: process.cwd() },
        session: { get: async () => ({}), synthetic: async () => {} },
        tool: { transform: async (fn) => fn({ add() {} }) },
        event: { subscribe: async function* () { yield { type: 'session.created', data: { sessionID: 'v2-session-1' } }; await new Promise(() => {}) } },
      }
      await mod.default.setup(ctx)
    `,
  },
}

async function stubBus() {
  const registers = []
  const server = http.createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    if (req.url === '/api/register') registers.push(JSON.parse(raw))
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(req.url === '/api/register'
      ? { agent_id: 'agent-1', name: JSON.parse(raw).name, team: 'default' }
      : { ok: true, messages: [], agents: [] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const close = () => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()) })
  return { registers, base: `http://127.0.0.1:${server.address().port}`, close }
}

// Teardown is one ordered sequence in `finally`, not separate after-hooks:
// the child is killed and its exit awaited (on Windows a live process keeps
// its working directory locked), then the stub bus is closed, then the
// directory removed. As separate hooks, an EBUSY from the removal skipped the
// bus close, and the still-listening server kept this test file from ever
// exiting (CI run 50004976820, Windows, cancelled at the job timeout).
async function registerOnce(kind, purpose) {
  const host = HOSTS[kind]
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `xats-plugin-purpose-${kind}-`))
  let bus
  let child
  try {
    return await registerIn(root, host, kind, purpose, (b) => { bus = b }, (c) => { child = c })
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill('SIGKILL')
      await exited
    }
    await bus?.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

async function registerIn(root, host, kind, purpose, setBus, setChild) {
  for (const [name, source] of Object.entries(host.fakes)) fakeModule(root, name, source)
  const out = await esbuild.build({
    entryPoints: [path.join(repo, host.source)], bundle: true, format: 'esm', platform: 'node',
    external: [...Object.keys(host.fakes), 'bun:sqlite'], write: false, logLevel: 'silent',
  })
  fs.writeFileSync(path.join(root, 'plugin.mjs'), out.outputFiles[0].text)
  fs.writeFileSync(path.join(root, 'run.mjs'), `const mod = await import('./plugin.mjs')\n${host.drive}\n`)

  const bus = await stubBus()
  setBus(bus)
  const home = path.join(root, 'home')
  fs.mkdirSync(home)
  const env = { ...process.env, HOME: home, USERPROFILE: home, XATS_BASE_URL: bus.base, XATS_TEAM: 'default',
    XATS_AGENT_KIND: 'opencode', XATS_BOOT_ATTEMPTS: '1', XATS_REGISTER_TIMEOUT_MS: '3000' }
  delete env.XATS_PURPOSE
  delete env.XATS_NAME
  delete env.XATS_LABEL
  if (purpose !== undefined) env.XATS_PURPOSE = purpose
  const child = spawn(process.execPath, [path.join(root, 'run.mjs')], { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] })
  setChild(child)
  let stderr = ''
  child.stderr.on('data', c => { stderr += c })
  const deadline = Date.now() + 15000
  while (bus.registers.length === 0) {
    if (Date.now() > deadline) throw new Error(`${kind} never registered (exit ${child.exitCode})\n${stderr.slice(-1500)}`)
    await new Promise(r => setTimeout(r, 50))
  }
  return bus.registers[0]
}

for (const kind of Object.keys(HOSTS)) {
  test(`${kind}: XATS_PURPOSE becomes the purpose label; unset sends none`, { timeout: 60000 }, async () => {
    const labelled = await registerOnce(kind, 'lifecycle lane')
    assert.equal(labelled.purpose, 'lifecycle lane')
    const unlabelled = await registerOnce(kind, undefined)
    assert.equal('purpose' in unlabelled, false, 'unset keeps whatever the identity has')
  })
}
