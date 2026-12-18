// Drives the extension inside a real native Pi on a private tmux server, with a mock model and a
// fake CLI that records hotkey actions. Skips when pi or tmux is unavailable.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'droner-ext-'))
process.env.DRONER_HOME = join(root, 'home')
const { insert, get, update, socketPath, db } = await import('./store.mjs')
const { parseKey } = await import('./extension.mjs')

const piBin = process.env.PI_BIN || join(homedir(), '.npm/bin/pi')
const has = (cmd) => {
  try {
    execFileSync(cmd, ['-V'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
const live = existsSync(piBin) && has('tmux')
const tmuxEnv = { ...process.env, TMUX_TMPDIR: join(root, 'tmux') }
delete tmuxEnv.TMUX
const tmux = (...args) => execFileSync('tmux', ['-f', '/dev/null', ...args], { env: tmuxEnv, encoding: 'utf8' })
const requests = []
const toolNames = []
let model

async function until(fn, label, ms = 15000) {
  const end = Date.now() + ms
  for (;;) {
    const value = fn()
    if (value) return value
    if (Date.now() > end) throw Error(`Timed out: ${label}\n${screen()}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}
const screen = () => {
  try {
    return tmux('capture-pane', '-p', '-t', 'pi')
  } catch {
    return ''
  }
}
const calls = () =>
  existsSync(join(root, 'cli.log'))
    ? readFileSync(join(root, 'cli.log'), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : []

function request(id, data) {
  return new Promise((resolve, reject) => {
    let text = ''
    const socket = createConnection(socketPath(id), () => socket.write(JSON.stringify(data) + '\n'))
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      text += chunk
    })
    socket.on('end', () => resolve(JSON.parse(text)))
    socket.on('error', reject)
  })
}

test('parses legacy, kitty and modifyOtherKeys sequences', () => {
  assert.deepEqual(parseKey('\x18'), { key: 'x', mods: 4 })
  assert.deepEqual(parseKey('\x1b[120;5u'), { key: 'x', mods: 4, release: false })
  assert.equal(parseKey('\x1b[120;5:3u').release, true)
  assert.deepEqual(parseKey('\x1b[13;9u'), { key: 'enter', mods: 8, release: false })
  assert.deepEqual(parseKey('\x1b[27;9;13~'), { key: 'enter', mods: 8, release: false })
  assert.deepEqual(parseKey('\x1b[100;65u'), { key: 'd', mods: 0, release: false })
})

let thread
before(async () => {
  if (!live) return
  model = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => {
      body += c
    })
    req.on('end', async () => {
      const json = JSON.parse(body)
      const users = (json.messages || []).filter((m) => m.role === 'user')
      const text = users
        .map((m) => (typeof m.content === 'string' ? m.content : m.content.map((p) => p.text || '').join('')))
        .join(' | ')
      requests.push(text)
      toolNames.push((json.tools || []).map((t) => t.function?.name))
      if (text.endsWith('please fail')) {
        res.writeHead(400, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: { message: 'mock refused' } }))
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const chunk = (delta, finish = null) =>
        res.write(
          `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'mock', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
        )
      chunk({ role: 'assistant', content: 'reply ' })
      await new Promise((r) => setTimeout(r, /slow/.test(users.at(-1) ? JSON.stringify(users.at(-1)) : '') ? 3000 : 50))
      chunk({ content: `#${requests.length}` }, 'stop')
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise((r) => model.listen(0, '127.0.0.1', r))

  const ext = join(root, 'ext')
  const agent = join(root, 'agent')
  const work = join(root, 'work')
  for (const dir of [ext, agent, work]) mkdirSync(dir, { recursive: true })
  copyFileSync(join(here, 'extension.mjs'), join(ext, 'extension.mjs'))
  writeFileSync(
    join(ext, 'reject.mjs'),
    `export default function(pi) {
    pi.on('input', (event, ctx) => {
      if (event.text === 'other draft') return { action: 'transform', text: 'same words' }
      if (event.source === 'extension' && event.text === 'same words') {
        ctx.ui.notify('Refused test input', 'warning')
        return { action: 'handled' }
      }
    })
  }`,
  )
  copyFileSync(join(here, 'store.mjs'), join(ext, 'store.mjs'))
  writeFileSync(
    join(ext, 'cli.mjs'),
    `import { appendFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === 'mcp') (await import(${JSON.stringify(join(here, 'mcp.mjs'))})).serve(args[1])
else appendFileSync(${JSON.stringify(join(root, 'cli.log'))}, JSON.stringify(args) + '\\n')
`,
  )
  writeFileSync(
    join(agent, 'models.json'),
    JSON.stringify({
      providers: {
        mock: {
          baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
          api: 'openai-completions',
          apiKey: 'test',
          models: [{ id: 'mock', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
        },
      },
    }),
  )
  writeFileSync(
    join(agent, 'settings.json'),
    JSON.stringify({ defaultProvider: 'mock', defaultModel: 'mock', quietStartup: true }),
  )

  thread = insert({ title: 'Ext test', cwd: work, tmux: 'pi', prompt: 'initial task', isolation: 'scratch' })
  const env = {
    DRONER_ID: thread.id,
    DRONER_HOME: process.env.DRONER_HOME,
    DRONER_SOCKET: socketPath(thread.id),
    PI_CODING_AGENT_DIR: agent,
    PI_OFFLINE: '1',
    PATH: process.env.PATH,
    HOME: homedir(),
  }
  tmux(
    'new-session',
    '-d',
    '-s',
    'pi',
    '-x',
    '150',
    '-y',
    '45',
    '-c',
    work,
    ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    piBin,
    '-e',
    join(ext, 'extension.mjs'),
    '-e',
    join(ext, 'reject.mjs'),
  )
})

after(() => {
  if (live) {
    try {
      tmux('kill-server')
    } catch {}
    model?.close()
  }
  db.close()
  rmSync(root, { recursive: true, force: true })
})

test(
  'real Pi: one-shot dispatch, receipts, steering, interrupt and hotkeys',
  { skip: !live && 'needs pi and tmux' },
  async () => {
    await until(() => get(thread.id).state === 'ready' && requests.length, 'initial prompt answered')
    let t = get(thread.id)
    assert.equal(t.prompt, '')
    assert.match(t.sessionFile, /\.jsonl$/)
    assert.equal(requests.filter((r) => r === 'initial task').length, 1)
    assert.equal(t.runId, thread.runId, 'initial run keeps the launch run id')
    assert.match(t.result, /reply/)
    assert.ok(toolNames[0].includes('mcp__droner__thread_read'), 'key Droner tools are direct')
    assert.ok(!toolNames[0].includes('mcp__droner__thread_list'), 'other Droner tools stay deferred')

    const idle = await request(thread.id, { op: 'send', requestId: 'a', message: 'second message' })
    assert.equal(idle.ok, true)
    assert.ok(idle.messageId && idle.runId)
    assert.equal(get(thread.id).lastAccepted, 'a')
    assert.deepEqual(await request(thread.id, { op: 'send', requestId: 'a', message: 'second message' }), idle)
    await until(() => get(thread.id).state === 'ready', 'second reply')
    assert.equal(requests.filter((r) => r.endsWith('second message')).length, 1, 'a repeated requestId never resends')

    const slow = await request(thread.id, { op: 'send', requestId: 'b', message: 'slow work' })
    assert.equal(slow.ok, true)
    assert.equal(get(thread.id).state, 'working')
    assert.deepEqual(await request(thread.id, { op: 'interrupt', runId: 'stale' }), { ok: false, error: 'Stale run' })
    tmux('send-keys', '-t', 'pi', '-l', 'keep draft')
    tmux('send-keys', '-t', 'pi', '-H', '1b', '5b', '31', '33', '3b', '39', '75')
    await until(() => /Use Enter to steer/.test(screen()), 'busy ⌘Enter keeps the draft')
    const queued = request(thread.id, { op: 'send', requestId: 'c', message: 'steer this', runId: slow.runId })
    await until(() => get(thread.id).queued, 'queued steering')
    assert.equal(calls().length, 0)
    assert.deepEqual(await request(thread.id, { op: 'send', requestId: 'overlap', message: 'cannot wait through Esc' }), {
      ok: false,
      error: 'Busy',
    })
    assert.match(screen(), /^keep draft\s*$/m)
    assert.deepEqual(await request(thread.id, { op: 'interrupt', runId: slow.runId }), { ok: true, runId: slow.runId })
    assert.equal((await queued).ok, false)
    await until(() => get(thread.id).state === 'ready', 'interrupted')
    assert.equal(get(thread.id).reason, 'Interrupted; queued steering returned to the draft')
    await until(() => /^steer this\s*$/m.test(screen()), 'Pi restores undelivered steering to the editor')
    tmux('send-keys', '-t', 'pi', ...Array(22).fill('BSpace'))
    const next = await request(thread.id, { op: 'send', requestId: 'slow2', message: 'slow stop' })
    const cancelled = request(thread.id, { op: 'send', requestId: 'stop', message: 'discard this', runId: next.runId })
    await until(() => get(thread.id).queued, 'queued before Stop')
    tmux('send-keys', '-t', 'pi', '-l', 'keep this')
    await until(() => /^keep this\s*$/m.test(screen()), 'unsent draft')
    await request(thread.id, { op: 'interrupt', runId: next.runId, stop: true })
    assert.equal((await cancelled).ok, false)
    await until(() => get(thread.id).state === 'ready' && !/discard this/.test(screen()), 'Stop discards steering')
    assert.match(screen(), /^keep this\s*$/m)
    tmux('send-keys', '-t', 'pi', ...Array(9).fill('BSpace'))
    tmux('send-keys', '-t', 'pi', '/new', 'Enter')
    await until(() => /conversation belongs to Droner/.test(screen()), 'managed session switch refused')
    assert.equal(get(thread.id).sessionFile, t.sessionFile)
    assert.deepEqual(await request(thread.id, { op: 'send', requestId: 'd', message: 'x', runId: slow.runId }), {
      ok: false,
      error: 'Stale run',
    })

    const rejected = request(thread.id, { op: 'send', requestId: 'ambiguous', message: 'same words' })
    await until(() => /Refused test input/.test(screen()), 'other extension rejected the socket message')
    tmux('send-keys', '-t', 'pi', 'other draft', 'Enter')
    assert.deepEqual(await rejected, { ok: false, error: 'Delivery uncertain' })
    await until(
      () => get(thread.id).state === 'ready' && requests.some((text) => text.endsWith('same words')),
      'human message delivered',
    )
    assert.notEqual(get(thread.id).lastAccepted, 'ambiguous')
    assert.equal(calls().length, 0)
    tmux('send-keys', '-t', 'pi', 'C-u')
    assert.equal((await request(thread.id, { op: 'send', requestId: 'e', message: 'please fail' })).ok, true)
    await until(() => get(thread.id).state === 'failed', 'provider error marks the thread failed')
    assert.match(get(thread.id).reason, /mock refused|400/)

    update(thread.id, {
      settled: true,
      prs: [
        {
          url: 'https://github.com/o/r/pull/7',
          number: 7,
          title: 'Fix it',
          state: 'open',
          checks: '3/3',
          review: 'approved',
          watch: false,
        },
        {
          url: 'https://github.com/o/r/pull/8',
          number: 8,
          title: 'Docs',
          state: 'merged',
          checks: null,
          review: null,
          watch: false,
        },
      ],
    })
    await until(
      () => /#7 open · checks 3\/3/.test(screen()) && /#8 merged · checks unavailable/.test(screen()),
      'PR widget rows',
    )
    await until(() => /Settled · 0 need you/.test(screen()), 'status line')

    tmux('send-keys', '-t', 'pi', '-l', 'human answer')
    tmux('send-keys', '-t', 'pi', '-H', '1b', '5b', '31', '33', '3b', '39', '75')
    await until(() => calls().some((c) => c[0] === 'advance'), 'advance after ⌘Enter receipt')
    t = get(thread.id)
    assert.equal(t.settled, false, 'an accepted human message reopens the thread')
    assert.deepEqual(calls().at(-1), ['advance', thread.id])
    await until(() => get(thread.id).state === 'ready', 'human reply')
    assert.equal(requests.filter((r) => r.endsWith('human answer')).length, 1)

    for (const [key, expected] of [
      ['a', ['popup', 'actions']],
      ['p', ['popup', 'prs']],
      ['s', ['popup', 'snooze']],
      ['d', ['toggle']],
    ]) {
      tmux('send-keys', '-t', 'pi', 'C-x')
      tmux('send-keys', '-t', 'pi', key)
      await until(() => JSON.stringify(calls().at(-1)) === JSON.stringify([...expected, thread.id]), `Ctrl+X ${key}`)
    }
    tmux('send-keys', '-t', 'pi', 'C-x')
    tmux('send-keys', '-t', 'pi', 'd')
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(calls().filter((c) => c[0] === 'toggle').length, 1, 'a rapid second settle is ignored')
    assert.doesNotMatch(screen(), /│.*[dspa]\s*$/m)

    tmux('send-keys', '-t', 'pi', '-l', '/model')
    tmux('send-keys', '-t', 'pi', 'Enter')
    await until(() => /mock/.test(screen()) && !/^\/model\s*$/m.test(screen()), 'model selector open')
    const before = [calls().length, requests.length, true]
    tmux('send-keys', '-t', 'pi', '-H', '1b', '5b', '31', '33', '3b', '39', '75')
    await new Promise((r) => setTimeout(r, 300))
    assert.deepEqual(
      [calls().length, requests.length, /Escape\/Ctrl\+C to cancel/.test(screen())],
      before,
      '⌘Enter never confirms a Pi selector',
    )
    tmux('send-keys', '-t', 'pi', 'Escape')
    await until(() => !/Escape\/Ctrl\+C to cancel/.test(screen()), 'model selector closed')

    update(thread.id, { removed: true })
    tmux('send-keys', '-t', 'pi', '-l', 'keep me')
    tmux('send-keys', '-t', 'pi', 'Enter')
    await until(() => /Checkout removed/.test(screen()), 'removed refusal')
    assert.match(screen(), /keep me/)
    assert.equal(
      requests.some((r) => r.endsWith('keep me')),
      false,
    )
  },
)
