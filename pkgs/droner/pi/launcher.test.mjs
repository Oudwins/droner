import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'droner-launcher-'))
process.env.DRONER_HOME = join(root, 'home')
const { parseKeys, layout, clean, restoreDraft } = await import('./launcher.mjs')
const src = join(root, 'src')
const launcherUrl = new URL('./launcher.mjs', import.meta.url).href

test('parseKeys maps submit, chord, newline and project keys', () => {
  const names = (s) => parseKeys(s).keys.map((k) => k.name ?? k.text)
  assert.deepEqual(names('ab\r'), ['ab', 'enter'])
  assert.deepEqual(names('\x1b[27;9;13~\x1b[13;9u'), ['background', 'background'])
  assert.deepEqual(names('\x18\rx\x1b[13;2u\x1bn'), ['chord', 'enter', 'x', 'newline', 'project'])
  assert.deepEqual(names('\x1b[200~a\r\nb\x1b[31m\x1b[201~'), ['a\nb\x1b[31m'])
  assert.deepEqual(names('\x1b[1;5D'), ['ignored'])
  assert.deepEqual(parseKeys('a\x1b[27;9').rest, '\x1b[27;9')
  assert.deepEqual(parseKeys('a\x1b').rest, '\x1b')
  assert.deepEqual(names('\x16\x1b[118;5u\x1b[200~\x1b[201~'), ['image', 'image', 'image'])
})

test('tmux popup extended keys keep background, newline and chords distinct', () => {
  const keys = parseKeys('\x1b[13;8u\x1b[13;2u\x1b[120;5u\x1b[110;3u').keys
  assert.deepEqual(
    keys.map((k) => k.name),
    ['background', 'newline', 'chord', 'project'],
  )
})

test('layout wraps and never renders control bytes', () => {
  const chars = Array.from('ab\x1b]0;x\x07cd\nef')
  const { rows, pos } = layout(chars, chars.length, 4)
  assert.deepEqual(rows, ['ab?]', '0;x?', 'cd', 'ef'])
  assert.deepEqual(pos, [3, 2])
  assert.equal(clean('t\x1b[2Jx\x9b'), 't [2Jx ')
})

let n = 0
const env = { ...process.env, TMUX_TMPDIR: join(root, 'tmux') }
delete env.TMUX
const tmux = (...args) => execFileSync('tmux', ['-f', '/dev/null', ...args], { env, encoding: 'utf8' })

before(() => {
  mkdirSync(env.TMUX_TMPDIR)
  for (const p of ['alpha/pkg', 'beta']) mkdirSync(join(src, p), { recursive: true })
  mkdirSync(join(root, 'bin'))
  writeFileSync(
    join(root, 'bin', 'pi'),
    '#!/bin/sh\nprintf "provider model context\\nanthropic claude-a 1M\\nopenai gpt-\\033[31mx 1M\\n"\n',
  )
  chmodSync(join(root, 'bin', 'pi'), 0o755)
})
after(() => {
  try {
    tmux('kill-server')
  } catch {}
  rmSync(root, { recursive: true, force: true })
})

async function until(check, what) {
  const end = Date.now() + 5000
  for (;;) {
    const value = check()
    if (value) return value
    if (Date.now() > end) throw Error(`timed out waiting for ${what}\n${screen()}`)
    await new Promise((r) => setTimeout(r, 40))
  }
}
let session
const screen = () => tmux('capture-pane', '-p', '-t', session)
const see = (text) => until(() => screen().includes(text), JSON.stringify(text))
const type = (text) => tmux('send-keys', '-t', session, '-l', text)
const key = (...keys) => tmux('send-keys', '-t', session, ...keys)
const hex = (s) => tmux('send-keys', '-t', session, '-H', ...Buffer.from(s).toString('hex').match(/../g))

function start(config) {
  const dir = join(root, `run${++n}`)
  mkdirSync(dir)
  const harness = join(dir, 'harness.mjs')
  writeFileSync(
    harness,
    `
import { appendFileSync, writeFileSync } from 'node:fs'
const c = ${JSON.stringify({ ...config, dir, bin: join(root, 'bin') })}
process.env.PATH = c.bin + ':' + process.env.PATH
const { launcher } = await import(${JSON.stringify(launcherUrl)})
let rejects = c.rejects ?? 0
const workspace = {
  projects: () => c.projects,
  addProject: p => { c.projects.push(p); return p },
  rootFor: p => c.projects.find(r => p.startsWith(r)) ?? null,
  defaultBase: async () => {
    await new Promise(r => setTimeout(r, c.fetchMs ?? 0))
    if (c.fetchFails) throw Error('no remote')
    return { ref: 'origin/main', sha: 'aaaaaaaaaaaaaaaa' }
  },
  localBases: () => [{ ref: 'feature', sha: 'bbbbbbbbbbbbbbbb' }],
}
const result = await launcher({
  here: c.here, current: c.current, workspace,
  ellieAvailable: p => p === c.ellie,
  clipboard: async () => c.image ?? null,
  launch: async (req) => {
    appendFileSync(c.dir + '/calls', JSON.stringify({ req }) + '\\n')
    if (rejects-- > 0) throw Error('server said no')
  },
})
writeFileSync(c.dir + '/result', JSON.stringify(result ?? null))
process.exit(0)
`,
  )
  session = `s${n}`
  const vars = ['-e', `DRONER_HOME=${process.env.DRONER_HOME}`]
  if (config.cwd) vars.push('-e', `DRONER_CWD=${config.cwd}`)
  tmux('new-session', '-d', '-s', session, '-x', '100', '-y', '30', ...vars, process.execPath, harness)
  const read = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '')
  return {
    calls: () =>
      read('calls')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
    result: () => until(() => read('result'), 'result').then(JSON.parse),
  }
}

test('picker, newline and submit while the base is still fetching', async () => {
  const run = start({ projects: [`${src}/alpha`, `${src}/beta`], fetchMs: 5000 })
  await see('Add repository')
  type('beta')
  await see(`beta  ${src}/beta`)
  key('Enter')
  await see('Fetching default branch')
  type('hello')
  hex('\x1b[13;2u')
  type('world')
  key('Enter')
  await run.result()
  const [{ req }] = run.calls()
  assert.deepEqual(
    { ...req, requestId: undefined },
    { project: `${src}/beta`, base: null, model: null, target: 'pi', message: 'hello\nworld', requestId: undefined },
  )
})

test('Ctrl+V attaches clipboard images, Ctrl+X I removes one, and drafts keep them', async () => {
  const image = { type: 'image', mimeType: 'image/png', data: Buffer.from('png').toString('base64') }
  let run = start({ projects: [`${src}/alpha`], here: true, current: { project: `${src}/alpha` }, image })
  await see('origin/main')
  type('look at this')
  key('C-v')
  await see('Images   1 attached')
  hex('\x1b[200~\x1b[201~')
  await see('Images   2 attached')
  key('C-x', 'i')
  await see('Images   1 attached')
  key('Escape')
  await run.result()

  run = start({ projects: [`${src}/alpha`], here: true, current: { project: `${src}/alpha` } })
  await see('Images   1 attached')
  key('C-v')
  await see('No image in the clipboard')
  key('Enter')
  await run.result()
  const [{ req }] = run.calls()
  assert.equal(req.message, 'look at this')
  assert.deepEqual(req.attachments, [image])
})

test('rejected launch keeps the draft and retries with the same request id', async () => {
  const run = start({ projects: [`${src}/alpha`], here: true, current: { project: `${src}/alpha` }, rejects: 2 })
  await see('origin/main')
  type('task one')
  hex('\x1b[27;9;13~')
  await see('Launch failed: server said no')
  await see('task one')
  const drafts = JSON.parse(readFileSync(join(process.env.DRONER_HOME, 'launch-drafts.json'), 'utf8'))
  assert.equal(drafts[`${src}/alpha`].text, 'task one')
  key('C-x', 'Enter')
  await until(() => run.calls().length === 2, 'retry')
  hex('!')
  key('Enter')
  await run.result()
  const [a, b, c] = run.calls()
  assert.equal(a.req.requestId, b.req.requestId)
  assert.notEqual(b.req.requestId, c.req.requestId)
  assert.equal(c.req.message, 'task one!')
})

test('fetch failure offers a local base; Esc in the picker keeps nothing selected', async () => {
  const run = start({ projects: [`${src}/alpha`], here: true, cwd: `${src}/alpha/pkg`, fetchFails: true })
  await see('Fetch failed: no remote')
  type('fix it')
  key('C-x', 'b')
  await see('feature  bbbbbbbbbbbb  Local only')
  key('Escape')
  await see('Fetch failed: no remote')
  key('C-x', 'b')
  await see('Local only')
  key('Enter')
  await see('feature bbbbbbbbbbbb · Local only')
  key('Enter')
  await run.result()
  assert.deepEqual(run.calls()[0].req.base, { ref: 'feature', sha: 'bbbbbbbbbbbbbbbb' })
})

test('drafts are kept per project across Esc and Cmd+N; model, Ellie and paste are sanitized', async () => {
  let run = start({ projects: [`${src}/alpha`, `${src}/beta`], here: true, current: { project: null } })
  await see('No project · private scratch folder')
  hex('\x1b[200~scratch \x1b]0;pwned\x07\x1b[201~')
  await see('scratch ?]0;pwned?')
  key('Escape')
  assert.equal(await run.result(), null)

  run = start({ projects: [`${src}/alpha`, `${src}/beta`], ellie: `${src}/beta` })
  await see('Add repository')
  type('alpha')
  key('Enter')
  await see(`Project  ${src}/alpha`)
  type('alpha draft')
  key('C-x', 'l')
  await see('Ellie unavailable')
  key('Escape')
  await see('Run      Pi')
  hex('\x1bn')
  await see('Add repository')
  type('scratch')
  key('Enter')
  await see('scratch ?]0;pwned?')
  hex('\x1bn')
  await see(`alpha  ${src}/alpha  · draft`)
  type('beta')
  key('Enter')
  await see(`Project  ${src}/beta`)
  key('C-x', 'm')
  await see('openai/gpt- [31mx')
  type('claude')
  key('Enter')
  await see('Pi · anthropic/claude-a')
  key('C-x', 'l')
  await see('Ellie')
  type('Ellie')
  key('Enter')
  await see('Ellie · anthropic/claude-a')
  type('beta task')
  key('Enter')
  await run.result()
  assert.deepEqual(run.calls()[0].req.target, 'ellie')
  assert.deepEqual(run.calls()[0].req.model, 'anthropic/claude-a')
  const drafts = JSON.parse(readFileSync(join(process.env.DRONER_HOME, 'launch-drafts.json'), 'utf8'))
  assert.equal(drafts[`${src}/alpha`].text, 'alpha draft')
  assert.equal(drafts[''].text, 'scratch \x1b]0;pwned\x07')
  assert.equal(drafts[`${src}/beta`], undefined)
})

test('restoreDraft puts a failed launch back with its request id unless a newer draft exists', () => {
  const file = join(process.env.DRONER_HOME, 'launch-drafts.json')
  const request = { project: '/p', base: null, model: null, target: 'pi', message: 'retry me', requestId: 'r1' }
  assert.equal(restoreDraft(request), true)
  const draft = JSON.parse(readFileSync(file, 'utf8'))['/p']
  assert.equal(draft.text, 'retry me')
  assert.equal(draft.requestId, 'r1')
  assert.deepEqual(draft.images, [])
  assert.equal(restoreDraft({ ...request, message: 'other', requestId: 'r2' }), false)
  assert.equal(JSON.parse(readFileSync(file, 'utf8'))['/p'].text, 'retry me')
})

test('an open launcher keeps a draft restored by a background worker', async () => {
  const run = start({ projects: [`${src}/beta`], here: true, current: { project: `${src}/beta` } })
  await see('origin/main')
  restoreDraft({ project: '/restored', base: null, model: null, target: 'pi', message: 'restored', requestId: 'r3' })
  type('typing')
  key('Escape')
  await run.result()
  const drafts = JSON.parse(readFileSync(join(process.env.DRONER_HOME, 'launch-drafts.json'), 'utf8'))
  assert.equal(drafts['/restored'].text, 'restored')
  assert.equal(drafts[`${src}/beta`].text, 'typing')
})
