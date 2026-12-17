import './helpers/hermetic.mjs';
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const cli = path.join(root, 'daemon', 'dist', 'cli.js')
const deps = [process.env.XATS_SETUP_TEST_DEPS, path.join(os.homedir(), '.xats', 'daemon', 'node_modules')]
  .filter(Boolean).find(dir => fs.existsSync(path.join(dir, 'fastify')))

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

async function fixture(fn, env = {}) {
  const scratch = path.join(os.homedir(), '.xats', 'test-scratch')
  fs.mkdirSync(scratch, { recursive: true })
  const dir = fs.mkdtempSync(path.join(scratch, 'claude-bind-'))
  fs.symlinkSync(deps, path.join(dir, 'node_modules'), 'dir')
  fs.copyFileSync(cli, path.join(dir, 'cli.js'))
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  let proc = null
  let stderr = ''
  const start = async (startEnv) => {
    stderr = ''
    proc = spawn(process.execPath, [path.join(dir, 'cli.js'), 'daemon', '--port', String(port), '--device', 'bind-test', '--db', path.join(dir, 'state.db'), '--pid-file', path.join(dir, 'daemon.pid'), '--no-loopback-companion'], {
      env: { ...process.env, ...startEnv, CROSS_AGENT_TEAMS_MCP_HOME: dir }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    proc.stderr.on('data', chunk => { stderr += chunk.toString() })
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) throw Error(`daemon exited ${proc.exitCode}: ${stderr}`)
      try { if ((await fetch(`${base}/health`)).ok) break } catch { /* startup */ }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.equal((await fetch(`${base}/health`)).status, 200, `daemon startup: ${stderr}`)
  }
  const stop = async () => {
    if (!proc) return
    proc.kill('SIGKILL')
    await new Promise(resolve => { if (proc.exitCode !== null || proc.signalCode !== null) resolve(); else proc.once('exit', resolve) })
    fs.rmSync(path.join(dir, 'daemon.pid'), { force: true })
  }
  try {
    await start(env)
    // `restart(env)`: the same database and port under a new environment.
    return await fn(base, { restart: async (nextEnv = {}) => { await stop(); await start(nextEnv) } })
  } finally {
    await stop()
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

const post = async (base, route, body) => {
  const response = await fetch(`${base}${route}`, { method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body) })
  return { status: response.status, data: await response.json() }
}
const output = result => JSON.parse(result.content[0].text)
async function mcpClient(base) {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`))
  const client = new Client({ name: 'claude-bind-e2e', version: '1.0.0' })
  await client.connect(transport)
  return { client, close: () => client.close() }
}

test('Claude first MCP call binds exactly its hook identity; resumes keep mailbox ID and stale tokens fail', { timeout: 90000, skip: !deps || !fs.existsSync(cli) }, async () => {
  await fixture(async base => {
    const a = await post(base, '/api/register', { name: 'claude-a', team: 'default', agent_type: 'claude-code', session_key: 'session-a', bind_mcp: true })
    const b = await post(base, '/api/register', { name: 'claude-b', team: 'default', agent_type: 'claude-code', session_key: 'session-b', bind_mcp: true })
    assert.equal(a.status, 200); assert.equal(b.status, 200)
    assert.match(a.data.bind_token, /^[0-9a-f]{64}$/)
    const one = await mcpClient(base)
    const two = await mcpClient(base)
    const unbound = await mcpClient(base)
    try {
      assert.equal(output(await unbound.client.callTool({name:'get_inbox', arguments:{}})).error, 'unknown_agent')
      assert.notEqual(a.data.agent_id, b.data.agent_id)
      assert.equal(output(await one.client.callTool({name:'get_inbox', arguments:{xats_bind_token:a.data.bind_token}})).error, undefined)
      assert.equal(output(await two.client.callTool({name:'get_inbox', arguments:{xats_bind_token:b.data.bind_token}})).error, undefined)
      await assert.rejects(() => unbound.client.callTool({name:'get_inbox', arguments:{xats_bind_token:a.data.bind_token}}))
      await assert.rejects(() => one.client.callTool({name:'get_inbox', arguments:{xats_bind_token:b.data.bind_token}}))
      // Failed cross-session bind must not alter either established identity.
      assert.equal(output(await one.client.callTool({name:'get_inbox', arguments:{}})).error, undefined)
      const offline = await post(base, '/api/deregister', { agent_id:a.data.agent_id, session_key:'session-a', retain_mailbox:true })
      assert.deepEqual(offline, {status:200, data:{ok:true}})
      const sender = await post(base, '/api/register', {name:'sender', team:'default', agent_type:'custom'})
      assert.equal(sender.status, 200)
      const mail = await post(base, '/api/send', {from:{name:'sender', team:'default'}, to:{agent_id:a.data.agent_id}, body:'while-offline', auto_poke:false})
      assert.equal(mail.status, 200)
      const resume = await post(base, '/api/register', {name:'claude-a', team:'default', agent_type:'claude-code', session_key:'session-a', bind_mcp:true})
      assert.equal(resume.status, 200)
      assert.equal(resume.data.agent_id, a.data.agent_id)
      assert.notEqual(resume.data.bind_token, a.data.bind_token)
      const restarted = await mcpClient(base)
      try {
        await assert.rejects(() => restarted.client.callTool({name:'get_inbox', arguments:{xats_bind_token:a.data.bind_token}}))
        // The old session must close before a newly resumed MCP session can
        // claim the identity. A stale live session is never silently displaced.
        await one.close()
        const inbox = output(await restarted.client.callTool({name:'get_inbox', arguments:{xats_bind_token:resume.data.bind_token}}))
        assert.equal(inbox.error, undefined)
        assert.ok(inbox.messages.some(message => message.body === 'while-offline'))
      } finally { await restarted.close() }
    } finally {
      await Promise.allSettled([one.close(), two.close(), unbound.close()])
    }
  })
})

 // The reaper half runs with a 100 ms TTL; the resume half runs on the same
// database under the normal TTL. One daemon with a 100 ms TTL for both halves
// also reaped the resumed row before the MCP client reached get_inbox whenever
// the machine was busy (a 403 on the MCP POST): a timing window, not a check.
test('TTL reaper marks a keyed Claude row offline and resume keeps its mailbox identity', { timeout: 60000, skip: !deps || !fs.existsSync(cli) }, async () => {
  await fixture(async (base, { restart }) => {
    const original = await post(base, '/api/register', { name: 'claude-resume', team: 'default', agent_type: 'claude-code', session_key: 'resume-key', bind_mcp: true })
    assert.equal(original.status, 200)
    // Wait for the reaper itself, not for a guessed interval.
    for (let offline = false; !offline;) {
      await new Promise(resolve => setTimeout(resolve, 50))
      const agents = await (await fetch(`${base}/api/agents?team=default`)).json()
      offline = agents.agents.find(agent => agent.agent_id === original.data.agent_id)?.online === false
    }
    // TTL expiry revokes the capability; it cannot bind after offline transition.
    const oldClient = await mcpClient(base)
    try {
      await assert.rejects(() => oldClient.client.callTool({name:'get_inbox', arguments:{xats_bind_token:original.data.bind_token}}))
    } finally { await oldClient.close() }
    await restart({})
    const resumed = await post(base, '/api/register', { name: 'claude-resume', team: 'default', agent_type: 'claude-code', session_key: 'resume-key', bind_mcp: true })
    assert.equal(resumed.status, 200)
    assert.equal(resumed.data.agent_id, original.data.agent_id)
    assert.notEqual(resumed.data.bind_token, original.data.bind_token)
    const client = await mcpClient(base)
    try {
      const inbox = output(await client.client.callTool({name:'get_inbox', arguments:{xats_bind_token:resumed.data.bind_token}}))
      assert.equal(inbox.error, undefined)
    } finally { await client.close() }
  }, { AGENT_TTL_MS: '100', AGENT_REAP_INTERVAL_MS: '50' })
})

// The 2026-11-25 incident: after the MCP server reconnected, the model called
// register_agent with the session's existing name but no session key. The daemon
// returned a NEW `<name>-2` identity, so the session's mod never surfaced half
// the mail. The retained row must be reused instead.
test('a reconnected Claude MCP session reuses its retained name instead of minting -2', { timeout: 90000, skip: !deps || !fs.existsSync(cli) }, async () => {
  await fixture(async base => {
    const hook = await post(base, '/api/register', {
      name: 'claude-rebind', team: 'default', agent_type: 'claude-code',
      session_key: 'session-rebind', bind_mcp: true,
    })
    assert.equal(hook.status, 200)

    const reconnected = await mcpClient(base)
    try {
      // No session key here: the MCP process never sees one. The daemon must
      // recognize the exact name as the retained Claude identity.
      const reg = output(await reconnected.client.callTool({
        name: 'register_agent',
        arguments: { name: 'claude-rebind', team: 'default', agent_type: 'claude-code' },
      }))
      assert.equal(reg.agent_id, hook.data.agent_id)
      assert.equal(reg.name, 'claude-rebind')

      // And the MCP session now reads and writes the one mailbox.
      const inbox = output(await reconnected.client.callTool({ name: 'get_inbox', arguments: {} }))
      assert.equal(inbox.error, undefined)
    } finally {
      await reconnected.close()
    }
  })
})

// The bind code exists so the MODEL can claim the session with an ordinary tool
// call. A PreToolUse hook that rewrote tool arguments to inject the token made
// Claude Code's auto mode refuse every xats call, because the executed call no
// longer matched what was reviewed.
test('xats_bind claims a session with a short code, which is then spent', { timeout: 90000, skip: !deps || !fs.existsSync(cli) }, async () => {
  await fixture(async base => {
    const a = await post(base, '/api/register', { name: 'claude-code', team: 'default', agent_type: 'claude-code', session_key: 'session-code', bind_mcp: true })
    assert.equal(a.status, 200)
    assert.match(a.data.bind_code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/)

    const claimer = await mcpClient(base)
    const bystander = await mcpClient(base)
    try {
      assert.equal(output(await claimer.client.callTool({ name: 'get_inbox', arguments: {} })).error, 'unknown_agent')

      // Typing the code loosely must still work: case and separators are ignored.
      const ok = output(await claimer.client.callTool({ name: 'xats_bind', arguments: { code: a.data.bind_code.toLowerCase() } }))
      assert.equal(ok.ok, true)
      assert.equal(ok.agent_id, a.data.agent_id)
      assert.equal(output(await claimer.client.callTool({ name: 'get_inbox', arguments: {} })).error, undefined)

      // Single use: a second session cannot replay the same code.
      const replay = await bystander.client.callTool({ name: 'xats_bind', arguments: { code: a.data.bind_code } })
      assert.match(replay.content[0].text, /not_?bound|xats_bind failed/i)
      assert.equal(output(await bystander.client.callTool({ name: 'get_inbox', arguments: {} })).error, 'unknown_agent')
    } finally {
      await Promise.allSettled([claimer.close(), bystander.close()])
    }
  })
})

// A daemon restart drops every MCP session's binding. With several Claude
// sessions on the host, the daemon used to refuse to rebind any of them and
// each session saw unknown_agent until it was re-bound by hand. The reconnecting
// session is now matched to its identity by the process that opened the
// loopback connection (the recorded Claude process or a child of it).
test('after a daemon restart each of several Claude sessions keeps its own identity without re-binding', { timeout: 90000, skip: !deps || !fs.existsSync(cli) }, async () => {
  const sdk = path.join(root, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'client')
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-rebind-'))
  // A stand-in for a Claude process: it waits, then its child makes the MCP
  // calls, as Claude Code's MCP client does from inside the Claude process tree.
  fs.writeFileSync(path.join(scratch, 'mcp-call.mjs'), `
import { Client } from ${JSON.stringify(pathToFileURL(path.join(sdk, 'index.js')).href)}
import { StreamableHTTPClientTransport } from ${JSON.stringify(pathToFileURL(path.join(sdk, 'streamableHttp.js')).href)}
const client = new Client({ name: 'claude-code', version: '0' })
await client.connect(new StreamableHTTPClientTransport(new URL(process.argv[2] + '/mcp')))
const r = await client.callTool({ name: 'get_inbox', arguments: {} })
process.stdout.write(r.content[0].text)
await client.close()
`)
  fs.writeFileSync(path.join(scratch, 'holder.mjs'), `
import { spawn } from 'node:child_process'
process.stdin.once('data', (base) => {
  const c = spawn(process.execPath, [${JSON.stringify(path.join(scratch, 'mcp-call.mjs'))}, String(base).trim()], { stdio: ['ignore', 'inherit', 'inherit'] })
  c.on('exit', (code) => process.exit(code ?? 1))
})
`)
  const holders = []
  const holder = () => {
    const p = spawn(process.execPath, [path.join(scratch, 'holder.mjs')], { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    p.stdout.on('data', (c) => { out += c })
    holders.push(p)
    return { pid: p.pid, call: (base) => new Promise((resolve) => { p.on('exit', () => resolve(JSON.parse(out || '{}'))); p.stdin.end(`${base}\n`) }) }
  }
  try {
    await fixture(async (base, { restart }) => {
      const a = holder()
      const b = holder()
      const alice = await post(base, '/api/register', { name: 'claude-alice', team: 'default', agent_type: 'claude-code', session_key: 'sess-alice', ui_pid: a.pid })
      const bob = await post(base, '/api/register', { name: 'claude-bob', team: 'default', agent_type: 'claude-code', session_key: 'sess-bob', ui_pid: b.pid })
      assert.equal(alice.status, 200); assert.equal(bob.status, 200)
      await post(base, '/api/register', { name: 'sender', team: 'default', agent_type: 'custom' })
      await post(base, '/api/send', { from: { team: 'default', name: 'sender' }, to: { agent_id: alice.data.agent_id }, body: 'for alice', auto_poke: false })
      await post(base, '/api/send', { from: { team: 'default', name: 'sender' }, to: { agent_id: bob.data.agent_id }, body: 'for bob', auto_poke: false })
      await restart({})
      const atA = await a.call(base)
      assert.equal(atA.error, undefined, JSON.stringify(atA))
      assert.deepEqual(atA.messages.map((m) => m.body), ['for alice'])
      const atB = await b.call(base)
      assert.equal(atB.error, undefined, JSON.stringify(atB))
      assert.deepEqual(atB.messages.map((m) => m.body), ['for bob'])
    })
  } finally {
    for (const p of holders) { try { p.kill() } catch { /* gone */ } }
    fs.rmSync(scratch, { recursive: true, force: true })
  }
})
