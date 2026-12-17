// The SessionStart hooks pass XATS_PURPOSE to the daemon as the identity's
// purpose label, and omit it when unset so a resume keeps the stored label.
import './helpers/hermetic.mjs';
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function stub(t) {
  const registers = []
  const server = http.createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    if (req.url === '/api/register') registers.push(JSON.parse(raw))
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(req.url === '/api/register'
      ? { agent_id: 'agent-1', name: 'agent-1', team: 'default', bind_token: 'b'.repeat(64), bind_code: 'ABCD-EFGH' }
      : { ok: true, messages: [] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return { registers, base: `http://127.0.0.1:${server.address().port}` }
}

function run(hook, base, home, extra) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, HOME: home, USERPROFILE: home, XATS_BASE: base, XATS_TEAM: 'default', XATS_LABEL: '', CLAUDE_JOB_DIR: '', XATS_LOCAL_DELIVERY: '0' }
    delete env.XATS_PURPOSE
    Object.assign(env, extra)
    const child = spawn(process.execPath, [path.join(root, hook), 'start'], { env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    child.stdout.on('data', c => { stdout += c })
    child.once('error', reject)
    child.once('exit', () => resolve(stdout))
    child.stdin.end(JSON.stringify({ session_id: 'purpose-session' }))
  })
}

for (const hook of ['assets/claude/xats-hook.mjs', 'assets/codex/xats-hook.mjs']) {
  test(`${hook}: XATS_PURPOSE becomes the purpose label; unset sends none`, { timeout: 30000 }, async t => {
    const bus = await stub(t)
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'xats-purpose-hook-'))
    t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
    await run(hook, bus.base, home, { XATS_PURPOSE: 'lifecycle lane' })
    assert.equal(bus.registers.at(-1).purpose, 'lifecycle lane')
    const out = await run(hook, bus.base, home, {})
    assert.equal('purpose' in bus.registers.at(-1), false, 'unset keeps whatever the identity has')
    if (hook.includes('claude')) assert.match(out, /call set_purpose/, 'the session is told how to label itself')
  })
}
