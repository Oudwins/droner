import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Run copies next to a stub prs.mjs so tests never need the real PR module or live state.
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'droner-ellie-')))
const dir = join(tmp, 'pi')
mkdirSync(dir)
for (const f of ['ellie.mjs', 'ellie-extension.mjs', 'store.mjs']) copyFileSync(new URL(f, import.meta.url), join(dir, f))
writeFileSync(
  join(dir, 'prs.mjs'),
  `import { update } from './store.mjs'
export async function link(id, url) { update(id, t => { if (!t.prs.some(p => p.url === url)) t.prs.push({ url }) }) }`,
)

const fake = join(tmp, 'fake-acp.mjs')
writeFileSync(
  fake,
  `#!${process.execPath}
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
const log = (kind, data) => appendFileSync(process.env.FAKE_LOG, JSON.stringify({ kind, ...data }) + '\\n')
const known = process.env.FAKE_LOG + '.sessions'
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
const say = (sessionId, text) => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
const mode = process.env.FAKE_MODE
let hanging, buf = ''
function linkPR(server, url) {
  return new Promise(resolve => {
    const child = spawn(server.command, server.args, { env: { ...process.env, ...Object.fromEntries(server.env.map(e => [e.name, e.value])) } })
    let out = ''
    child.stdout.on('data', chunk => {
      out += chunk
      const lines = out.split('\\n').filter(Boolean).map(l => JSON.parse(l))
      if (lines.length === 1 && !child.sent) {
        child.sent = true
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n')
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'link_pull_request', arguments: { url } } }) + '\\n')
      }
      if (lines.length === 2) { child.kill(); resolve(lines[1]) }
    })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fake', version: '1' } } }) + '\\n')
  })
}
process.stdin.setEncoding('utf8').on('data', async chunk => {
  buf += chunk
  for (let i; (i = buf.indexOf('\\n')) >= 0;) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1)
    const p = m.params
    if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
    else if (m.method === 'session/new') {
      log('new', { cwd: p.cwd, mcp: p.mcpServers.map(s => s.name) })
      const meta = mode === 'nometa' ? undefined : { ellie: { environment: 'env-1', repo: process.env.FAKE_REPO || 'acme/app' } }
      send({ id: m.id, result: { sessionId: 'acp-' + process.pid, _meta: meta, configOptions: [{ type: 'select', id: 'model', currentValue: 'm1', options: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }] }] } })
      globalThis.mcp = p.mcpServers
    } else if (m.method === 'session/set_config_option') { log('model', { value: p.value }); send({ id: m.id, result: { configOptions: [] } }) }
    else if (m.method === 'session/prompt') {
      log('prompt', { text: p.prompt[0].text })
      if (mode === 'lost') process.exit(1)
      writeFileSync(known, p.sessionId)
      say(p.sessionId, 'Working. ')
      if (mode === 'die') process.exit(1)
      if (mode === 'hang') { hanging = m; continue }
      log('linked', await linkPR(globalThis.mcp.find(s => s.name === 't3-code'), 'https://github.com/acme/app/pull/7'))
      say(p.sessionId, 'Done.')
      send({ id: m.id, result: { stopReason: 'end_turn' } })
    } else if (m.method === 'session/load') {
      log('load', { sessionId: p.sessionId })
      if (existsSync(known) && readFileSync(known, 'utf8') === p.sessionId) { say(p.sessionId, 'Replayed.'); send({ id: m.id, result: {} }) }
      else send({ id: m.id, error: { code: -32002, message: 'Resource not found' } })
    } else if (m.method === 'session/cancel') {
      log('cancel', {})
      if (hanging) send({ id: hanging.id, result: { stopReason: 'cancelled' } })
    }
  }
})
`,
  { mode: 0o755 },
)

const repo = join(tmp, 'repo')
mkdirSync(repo)
execFileSync('git', ['init', '-q', repo])
execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'git@github.com:Acme/App.git'])
const plain = join(tmp, 'plain')
mkdirSync(plain)
execFileSync('git', ['init', '-q', plain])

process.env.DRONER_HOME = join(tmp, 'home')
process.env.ELLIE_ACP = fake
process.env.TMUX_TMPDIR = tmp
delete process.env.TMUX
const store = await import(join(dir, 'store.mjs'))
const ellie = await import(join(dir, 'ellie.mjs'))
const extension = (await import(join(dir, 'ellie-extension.mjs'))).default
after(() => {
  try {
    execFileSync('tmux', ['kill-server'], { stdio: 'ignore' })
  } catch {}
  rmSync(tmp, { recursive: true, force: true })
})

let n = 0
function scenario(mode, fields = {}) {
  process.env.FAKE_MODE = mode
  process.env.FAKE_LOG = join(tmp, `log-${++n}`)
  const parent = store.insert({ title: 'parent', project: repo, cwd: repo, tmux: 'dr-p' + n })
  const t = store.insert({
    title: 'child',
    project: repo,
    cwd: repo,
    target: 'ellie',
    isolation: 'ellie',
    parentId: parent.id,
    prompt: 'Fix it',
    tmux: 'dr-c' + n,
    ...fields,
  })
  const events = () =>
    existsSync(process.env.FAKE_LOG)
      ? readFileSync(process.env.FAKE_LOG, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l))
      : []
  return { t, events, prompts: () => events().filter((e) => e.kind === 'prompt').length }
}

test('availability needs an exact environment reported by ellie-acp', () => {
  process.env.FAKE_LOG = join(tmp, 'probe')
  process.env.FAKE_MODE = 'ok'
  assert.equal(ellie.ellieAvailable(repo), true)
  assert.equal(ellie.ellieCheck(repo).environment, 'env-1')
  assert.equal(ellie.ellieAvailable(repo, true), false)
  assert.match(ellie.ellieCheck(repo, true).reason, /Standalone/)
  assert.match(ellie.ellieCheck(null).reason, /scratch/)
  assert.match(ellie.ellieCheck(plain).reason, /GitHub origin/)
  execFileSync('git', ['-C', plain, 'remote', 'add', 'origin', 'https://alice@github.com/Acme/App.git'])
  assert.equal(ellie.originRepo(plain), 'acme/app')
  execFileSync('git', ['-C', plain, 'remote', 'set-url', 'origin', 'https://alice@notgithub.com/Acme/App.git'])
  assert.equal(ellie.originRepo(plain), null)
  process.env.FAKE_MODE = 'nometa'
  assert.match(ellie.ellieCheck(repo).reason, /does not report/)
  process.env.FAKE_MODE = 'ok'
  process.env.FAKE_REPO = 'acme/other'
  assert.match(ellie.ellieCheck(repo).reason, /matched acme\/other/)
  delete process.env.FAKE_REPO
  process.env.ELLIE_ACP = join(tmp, 'missing')
  assert.match(ellie.ellieCheck(repo).reason, /not found/)
  process.env.ELLIE_ACP = fake
  assert.ok(!readFileSync(process.env.FAKE_LOG, 'utf8').includes('"prompt"'), 'probing never prompts')
})

test('delegation runs one prompt, records the result and links PRs to this thread', async () => {
  const { t, events, prompts } = scenario('ok', { model: 'm2' })
  const shown = []
  await ellie.job(t.id, (text) => shown.push(text)).done
  const done = store.get(t.id)
  assert.equal(done.state, 'ready')
  assert.equal(done.finished, true)
  assert.equal(done.result, 'Working. Done.')
  assert.equal(done.prompt, '')
  assert.equal(done.environment, 'env-1')
  assert.deepEqual(
    done.prs.map((p) => p.url),
    ['https://github.com/acme/app/pull/7'],
  )
  assert.deepEqual(
    events().find((e) => e.kind === 'model'),
    { kind: 'model', value: 'm2' },
  )
  assert.deepEqual(events().find((e) => e.kind === 'new').mcp, ['t3-code'])
  assert.equal(shown.at(-1), 'Working. Done.')
  await ellie.job(t.id).done
  assert.equal(prompts(), 1)
})

test('an unknown model or environment mismatch fails before any prompt', async () => {
  const a = scenario('ok', { model: 'nope' })
  await ellie.job(a.t.id).done
  assert.match(store.get(a.t.id).reason, /no model nope/)
  assert.equal(a.prompts(), 0)
  const b = scenario('nometa')
  await ellie.job(b.t.id).done
  assert.equal(store.get(b.t.id).state, 'failed')
  assert.equal(store.get(b.t.id).prompt, 'Fix it')
  assert.equal(b.prompts(), 0)
})

test('a mid-turn disconnect reattaches with session/load and never resends', async () => {
  const { t, events, prompts } = scenario('die')
  await ellie.job(t.id).done
  const done = store.get(t.id)
  assert.equal(done.state, 'failed')
  assert.equal(done.finished, false)
  assert.match(done.reason, /Lost the live Ellie stream/)
  assert.equal(done.result, 'Replayed.')
  assert.equal(events().find((e) => e.kind === 'load').sessionId, done.acpSession)
  assert.equal(prompts(), 1)
})

test('a lost first prompt reports uncertain delivery instead of a second job', async () => {
  const { t, prompts } = scenario('lost')
  await ellie.job(t.id).done
  assert.match(store.get(t.id).reason, /Delivery uncertain/)
  store.update(t.id, { state: 'working' })
  await ellie.job(t.id).done
  assert.equal(prompts(), 1)
})

const ask = (path, data) =>
  new Promise((resolve, reject) => {
    const s = createConnection(path, () => s.write(JSON.stringify(data) + '\n'))
    let text = ''
    s.setEncoding('utf8')
      .on('data', (c) => {
        text += c
      })
      .on('end', () => resolve(JSON.parse(text)))
      .on('error', reject)
  })

test('socket interrupt cancels in Ellie and rejects follow-up input', async () => {
  const { t, events } = scenario('hang')
  const j = ellie.job(t.id)
  const server = ellie.serve(t.id, j)
  const path = store.socketPath(t.id)
  while (!events().some((e) => e.kind === 'prompt')) await delay(10)
  assert.match((await ask(path, { op: 'send', message: 'hi' })).error, /unsupported/)
  assert.equal((await ask(path, { op: 'interrupt', runId: 'old' })).error, 'Stale run')
  assert.deepEqual(await ask(path, { op: 'interrupt', runId: t.runId }), { ok: true })
  await j.done
  server.close()
  assert.equal(store.get(t.id).reason, 'Cancelled in Ellie')
  assert.equal(events().filter((e) => e.kind === 'cancel').length, 1)
})

test('the Pi view swallows input, shell commands and agent runs', () => {
  const on = {}
  delete process.env.DRONER_ID
  extension({
    on: (name, fn) => {
      on[name] = fn
    },
  })
  let aborted = false
  assert.deepEqual(on.input({ text: '/skill:x' }, { ui: { notify() {} } }), { action: 'handled' })
  assert.equal(on.user_bash({ command: 'ls' }).result.exitCode, 1)
  on.agent_start(
    {},
    {
      abort: () => {
        aborted = true
      },
    },
  )
  assert.equal(aborted, true)
  on.session_start({}, {})
})

test('start launches Pi with only the Ellie extension in its own tmux session', () => {
  execFileSync('tmux', ['-f', '/dev/null', 'new-session', '-d', '-s', 'keep'])
  const out = join(tmp, 'pi-args')
  const piStub = join(tmp, 'pi-stub')
  writeFileSync(
    piStub,
    `#!/bin/sh\n{ printf '%s\\n' "$@"; env | grep -E '^(DRONER_|ELLIE_URL=)'; } > '${out}.writing'\nmv '${out}.writing' '${out}'\nsleep 30\n`,
    { mode: 0o755 },
  )
  process.env.ELLIE_URL = 'http://127.0.0.1:1234'
  process.env.DRONER_PI = piStub
  const { t } = scenario('ok')
  ellie.start(t)
  ellie.start(t)
  for (let i = 0; i < 100 && !existsSync(out); i++) execFileSync('sleep', ['0.05'])
  const lines = readFileSync(out, 'utf8').split('\n')
  for (const flag of [
    '--no-extensions',
    '--no-tools',
    '--no-skills',
    '--no-mcp',
    '--no-approve',
    join(dir, 'ellie-extension.mjs'),
    'ELLIE_URL=' + process.env.ELLIE_URL,
    'DRONER_ID=' + t.id,
    'DRONER_SOCKET=' + store.socketPath(t.id),
  ])
    assert.ok(lines.includes(flag), flag)
  assert.equal(
    execFileSync('tmux', ['show-options', '-v', '-t', '=' + t.tmux + ':', '@droner_id'], { encoding: 'utf8' }).trim(),
    t.id,
  )
  assert.equal(
    execFileSync('tmux', ['list-sessions', '-F', '#S'], { encoding: 'utf8' })
      .split('\n')
      .filter((s) => s === t.tmux).length,
    1,
  )
})
