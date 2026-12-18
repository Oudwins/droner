// Runs workspace.mjs from a temp copy with a stub store, temp git repos and a private tmux server.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

const tmp = realpathSync(mkdtempSync('/tmp/dw-'))
const pkg = join(tmp, 'pkg')
const parent = join(tmp, 'parent')
const piLog = join(tmp, 'pi-log')
const setupLog = join(tmp, 'setup.log')
for (const path of [pkg, parent, piLog, join(tmp, 'tmux'), join(tmp, 'home')]) mkdirSync(path, { recursive: true })

delete process.env.TMUX
delete process.env.DRONER_CLIENT
Object.assign(process.env, {
  TMUX_TMPDIR: join(tmp, 'tmux'),
  DRONER_HOME: join(tmp, 'home'),
  DRONER_PI: join(tmp, 'fake-pi.mjs'),
  PI_LOG: piLog,
  SETUP_LOG: setupLog,
  CODE_PROJECTS_PARENT_DIRS: `${parent}:${join(tmp, 'missing')}`,
  CODE_PROJECTS: join(tmp, 'solo'),
  GIT_CONFIG_GLOBAL: join(tmp, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
})
writeFileSync(join(tmp, 'gitconfig'), '[user]\n\tname = t\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n')
writeFileSync(join(tmp, 'tmux.conf'), 'set -g base-index 1\nset -g exit-empty on\n')
writeFileSync(
  process.env.DRONER_PI,
  `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('DRONER_') && k !== 'DRONER_PI'))
writeFileSync(process.env.PI_LOG + '/' + process.env.DRONER_ID + '-' + Date.now() + '-' + process.pid + '.json', JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env }))
setInterval(() => {}, 1 << 30)
`,
)
chmodSync(process.env.DRONER_PI, 0o755)
copyFileSync(new URL('./workspace.mjs', import.meta.url), join(pkg, 'workspace.mjs'))
writeFileSync(join(pkg, 'extension.mjs'), '')
writeFileSync(join(pkg, 'ellie-extension.mjs'), '')
writeFileSync(
  join(pkg, 'store.mjs'),
  `export const home = ${JSON.stringify(process.env.DRONER_HOME)}
export const cli = ${JSON.stringify(join(pkg, 'cli.mjs'))}
export const ellieEnv = () => ({})
export const children = () => []
export const socketPath = (id) => home + '/sockets/' + id + '.sock'
`,
)

const sh = (cwd, cmd, ...args) =>
  execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const git = (cwd, ...args) => sh(cwd, 'git', ...args)
const tmux = (...args) => sh(tmp, 'tmux', ...args)
const commit = (cwd, file, text) => {
  writeFileSync(join(cwd, file), text)
  git(cwd, 'add', '.')
  git(cwd, 'commit', '-qm', file)
  return git(cwd, 'rev-parse', 'HEAD')
}

async function until(check) {
  for (let i = 0; i < 200; i++) {
    const value = check()
    if (value) return value
    await sleep(25)
  }
  throw new Error('timed out')
}

const runs = (id) =>
  readdirSync(piLog)
    .filter((f) => f.startsWith(`${id}-`))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(piLog, f), 'utf8')))

let ws
let billing
let firstSha
let client
const thread = (patch) => ({
  title: 't',
  model: null,
  target: 'pi',
  parentId: null,
  prompt: 'do not send me',
  sessionFile: null,
  removed: false,
  settled: false,
  finished: false,
  branch: null,
  base: null,
  ...patch,
})

before(async () => {
  git(tmp, 'init', '-q', '--bare', 'origin.git')
  billing = join(parent, 'billing')
  git(tmp, 'clone', '-q', join(tmp, 'origin.git'), billing)
  mkdirSync(join(billing, '.cursor'))
  writeFileSync(
    join(billing, '.cursor', 'worktrees.json'),
    JSON.stringify({ 'setup-worktree': ['echo "$SESSION_ID $WORKTREE_PATH $ROOT_WORKTREE_PATH" >> "$SETUP_LOG"'] }),
  )
  firstSha = commit(billing, 'a.txt', 'a')
  git(billing, 'push', '-q', 'origin', 'main')
  git(billing, 'worktree', 'add', '-q', join(parent, 'billing..old'), '-b', 'old')
  mkdirSync(join(parent, 'notes'))
  mkdirSync(join(tmp, 'solo'))
  git(join(tmp, 'solo'), 'init', '-q')
  tmux('-f', join(tmp, 'tmux.conf'), 'new-session', '-d', '-s', 'keep', '-c', tmp)
  assert.ok(tmux('display-message', '-p', '#{socket_path}').startsWith(join(tmp, 'tmux')))
  ws = await import(join(pkg, 'workspace.mjs'))
})

after(() => {
  client?.kill()
  try {
    if (tmux('display-message', '-p', '#{socket_path}').startsWith(join(tmp, 'tmux'))) tmux('kill-server')
  } catch {}
  rmSync(tmp, { recursive: true, force: true })
})

test('projects lists owning git roots once and remembers added repos', () => {
  assert.deepEqual(ws.projects(), [billing, join(tmp, 'solo')])
  assert.equal(ws.rootFor(join(parent, 'billing..old')), billing)
  assert.equal(ws.rootFor(join(billing, '.cursor')), billing)
  assert.equal(ws.rootFor(join(parent, 'notes')), null)
  const extra = join(tmp, 'extra')
  mkdirSync(join(extra, 'sub'), { recursive: true })
  git(extra, 'init', '-q')
  assert.equal(ws.addProject(join(extra, 'sub')), extra)
  assert.equal(ws.addProject(extra), extra)
  assert.deepEqual(ws.projects(), [extra, billing, join(tmp, 'solo')])
  assert.throws(() => ws.addProject(join(parent, 'notes')), /not a git repository/)
})

test('defaultBase fetches the remote default branch and localBases lists refs', async () => {
  const other = join(tmp, 'other')
  git(tmp, 'clone', '-q', join(tmp, 'origin.git'), other)
  const remoteSha = commit(other, 'b.txt', 'b')
  git(other, 'push', '-q', 'origin', 'main')
  assert.deepEqual(await ws.defaultBase(billing), { ref: 'origin/main', sha: remoteSha })
  const refs = ws.localBases(billing).map((b) => b.ref)
  assert.ok(refs.includes('main') && refs.includes('origin/main') && refs.includes('old'))
  assert.ok(!refs.some((r) => r.endsWith('HEAD')))
  assert.ok(ws.localBases(billing).every((b) => /^[0-9a-f]{40}$/.test(b.sha)))
  await assert.rejects(ws.defaultBase(join(tmp, 'solo')), /no git remote/)
})

const wt = () =>
  thread({
    id: 'aa01',
    tmux: 'droner-aa01',
    project: billing,
    cwd: join(parent, 'billing..aa01'),
    branch: 'droner/aa01',
    base: firstSha,
    isolation: 'worktree',
  })

test('prepare creates worktrees with setup once, scratch folders and leaves shared alone', async () => {
  await ws.prepare(wt())
  await ws.prepare(wt())
  assert.equal(git(wt().cwd, 'rev-parse', 'HEAD'), firstSha)
  assert.equal(git(wt().cwd, 'branch', '--show-current'), 'droner/aa01')
  assert.deepEqual(readFileSync(setupLog, 'utf8').trim().split('\n'), [`aa01 ${wt().cwd} ${billing}`])
  assert.equal(git(wt().cwd, 'status', '--porcelain'), '')

  const before = git(billing, 'status', '--porcelain')
  await ws.prepare(thread({ id: 'bb02', project: billing, cwd: billing, isolation: 'shared', parentId: 'aa01' }))
  assert.equal(git(billing, 'status', '--porcelain'), before)

  const scratch = join(tmp, 'home', 'scratch', 'cc03')
  await ws.prepare(thread({ id: 'cc03', project: null, cwd: scratch, isolation: 'scratch' }))
  assert.equal(statSync(scratch).mode & 0o777, 0o700)
  assert.equal(existsSync(join(scratch, '.git')), false)

  await assert.rejects(
    ws.prepare(
      thread({ id: 'dd04', project: billing, cwd: join(parent, 'billing..dd04'), branch: 'x', isolation: 'worktree' }),
    ),
    /base commit/,
  )
})

test('start launches Pi in the background, reattaches and resumes the exact session', async () => {
  const t = { ...wt(), model: 'anthropic/haiku;' }
  assert.equal(await ws.start(t), 'started')
  const [first] = await until(() => runs('aa01').length === 1 && runs('aa01'))
  assert.equal(first.cwd, t.cwd)
  assert.deepEqual(first.argv, ['--extension', join(pkg, 'extension.mjs'), '--model', 'anthropic/haiku;'])
  assert.deepEqual(first.env, {
    DRONER_ID: 'aa01',
    DRONER_HOME: join(tmp, 'home'),
    DRONER_CLI: join(pkg, 'cli.mjs'),
    DRONER_SOCKET: join(tmp, 'home', 'sockets', 'aa01.sock'),
  })
  assert.equal(tmux('show-options', '-v', '-t', '=droner-aa01:', '@droner_id'), 'aa01')
  assert.deepEqual(tmux('list-windows', '-t', '=droner-aa01', '-F', '#{window_index}:#{window_panes}').split('\n'), [
    '1:1',
    '2:1',
    '3:2',
  ])
  assert.equal(tmux('display-message', '-p', '-t', 'keep', '#{session_name}'), 'keep')

  assert.equal(await ws.start(t), 'running')
  process.kill(Number(tmux('display-message', '-p', '-t', '=droner-aa01:1', '#{pane_pid}')))
  await until(() => tmux('display-message', '-p', '-t', '=droner-aa01:1', '#{pane_dead}') === '1')

  await assert.rejects(ws.start({ ...t, sessionFile: join(tmp, 'gone.jsonl') }), /session file is missing/)
  const sessionFile = join(tmp, 'session.jsonl')
  writeFileSync(sessionFile, '{}\n')
  assert.equal(await ws.start({ ...t, sessionFile }), 'resumed')
  const resumed = (await until(() => runs('aa01').length === 2 && runs('aa01')))[1]
  assert.deepEqual(resumed.argv.slice(-2), ['--session', sessionFile])
  assert.equal(tmux('display-message', '-p', '-t', '=droner-aa01:1', '#{pane_dead}'), '0')
})

test('focus switches only the targeted client to window 1', async () => {
  assert.equal(await ws.focus(wt()), false)
  const attach = ['tmux', 'attach-session', '-t', '=keep']
  const args = process.platform === 'darwin' ? ['-q', '/dev/null', ...attach] : ['-qec', attach.join(' '), '/dev/null']
  client = spawn('script', args, { env: { ...process.env, TERM: 'xterm-256color' }, stdio: 'ignore' })
  const name = await until(() => tmux('list-clients', '-F', '#{client_name}'))
  tmux('select-window', '-t', '=droner-aa01:2')
  process.env.DRONER_CLIENT = name
  try {
    assert.equal(await ws.focus(wt()), true)
  } finally {
    delete process.env.DRONER_CLIENT
  }
  assert.equal(tmux('display-message', '-p', '-c', name, '#{session_name}:#{window_index}'), 'droner-aa01:1')
})

test('removeCheckout previews, refuses unsafe removal and restoreCheckout brings the branch back', async () => {
  assert.match(
    (
      await ws.removeCheckout(
        thread({ id: 'bb02', project: billing, cwd: billing, isolation: 'shared', parentId: 'aa01', finished: true }),
      )
    ).blocked,
    /only an existing/,
  )
  assert.match(
    (
      await ws
        .removeCheckout(
          thread({ id: 'cc03', cwd: join(tmp, 'home', 'scratch', 'cc03'), isolation: 'scratch', settled: true }),
          true,
        )
        .catch((e) => e)
    ).message,
    /only an existing/,
  )
  assert.match((await ws.removeCheckout(wt())).blocked, /settle/)

  const t = { ...wt(), settled: true }
  const sha = commit(t.cwd, 'work.txt', 'work')
  writeFileSync(join(t.cwd, 'dirty.txt'), 'x')
  const dirty = await ws.removeCheckout(t)
  assert.equal(dirty.path, t.cwd)
  assert.equal(dirty.branch, 'droner/aa01')
  assert.deepEqual(dirty.dirty, ['?? dirty.txt'])
  assert.deepEqual(dirty.unmerged, [`${sha.slice(0, dirty.unmerged[0].indexOf(' '))} work.txt`])
  await assert.rejects(ws.removeCheckout(t, true), /uncommitted/)
  rmSync(join(t.cwd, 'dirty.txt'))

  tmux('new-session', '-d', '-s', 'other', '-c', t.cwd, 'sleep', '600')
  const busy = await ws.removeCheckout(t)
  assert.deepEqual(busy.inUse, ['other:1 sleep'])
  await assert.rejects(ws.removeCheckout(t, true), /in use/)
  tmux('kill-session', '-t', '=other')

  assert.equal((await ws.removeCheckout(t, true)).removed, true)
  assert.equal(existsSync(t.cwd), false)
  assert.equal(git(billing, 'rev-parse', 'refs/heads/droner/aa01'), sha)
  assert.equal(tmux('display-message', '-p', '-t', '=droner-aa01:1', '#{pane_dead}'), '0')

  const removed = { ...t, removed: true }
  assert.match((await ws.removeCheckout(removed)).blocked, /only an existing/)
  tmux('kill-session', '-t', '=droner-aa01')
  await ws.start(removed)
  assert.equal((await until(() => runs('aa01').length === 3 && runs('aa01')))[2].cwd, join(tmp, 'home'))
  tmux('kill-session', '-t', '=droner-aa01')

  assert.equal(await ws.restoreCheckout(t), t.cwd)
  assert.equal(git(t.cwd, 'rev-parse', 'HEAD'), sha)
  assert.equal(git(t.cwd, 'branch', '--show-current'), 'droner/aa01')
  assert.equal(readFileSync(setupLog, 'utf8').trim().split('\n').length, 2)
  await assert.rejects(ws.restoreCheckout(t), /already exists/)
})
