import { execFile, execFileSync } from 'node:child_process'
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, delimiter, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { cli, home, socketPath, children, ellieEnv } from './store.mjs'

const exec = promisify(execFile)
const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'nu'])

async function run(cmd, args, opts = {}) {
  try {
    return (await exec(cmd, args, { maxBuffer: 1 << 26, ...opts })).stdout.trim()
  } catch (error) {
    throw new Error(`${cmd} ${args[0] === '-C' ? args[2] : args[0]} failed: ${(error.stderr || error.message).trim()}`)
  }
}

const git = (cwd, ...args) =>
  run('git', ['-C', cwd, ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout: 120_000 })
// tmux splits commands on any argument ending in ";" and format-expands -c paths.
const THEN = Symbol('then')
const tmuxArg = (value) => (value === THEN ? ';' : value.endsWith(';') ? `${value.slice(0, -1)}\\;` : value)
const tmux = (...args) => run('tmux', args.map(tmuxArg))
const dir = (path) => path.replaceAll('#', '##')
const list = (value) => (value ?? '').split(':').filter(Boolean)
const projectsFile = () => join(home, 'projects.json')

function added() {
  try {
    return JSON.parse(readFileSync(projectsFile(), 'utf8'))
  } catch {
    return []
  }
}

// Reads .git directly so listing many folders never spawns git.
function ownRoot(path) {
  try {
    const dotgit = join(path, '.git')
    if (statSync(dotgit).isDirectory()) return realpathSync(path)
    const gitdir = /^gitdir: (.+?)\s*$/m.exec(readFileSync(dotgit, 'utf8'))?.[1]
    const owner = gitdir && /^(.+)\/\.git\/worktrees\/[^/]+$/.exec(resolve(path, gitdir))?.[1]
    return owner && statSync(join(owner, '.git')).isDirectory() ? realpathSync(owner) : null
  } catch {
    return null
  }
}

export function projects() {
  const paths = [...added()]
  for (const parent of list(process.env.CODE_PROJECTS_PARENT_DIRS)) {
    try {
      for (const entry of readdirSync(parent, { withFileTypes: true }))
        if (entry.isDirectory()) paths.push(join(parent, entry.name))
    } catch {}
  }
  paths.push(...list(process.env.CODE_PROJECTS))
  return [...new Set(paths.map(ownRoot).filter(Boolean))]
}

export function rootFor(path) {
  try {
    const common = execFileSync('git', ['-C', path, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return basename(common) === '.git' ? realpathSync(dirname(common)) : null
  } catch {
    return null
  }
}

export function addProject(path) {
  const root = rootFor(resolve(path))
  if (!root) throw new Error(`not a git repository: ${path}`)
  const current = added()
  if (!current.includes(root)) {
    mkdirSync(home, { recursive: true })
    writeFileSync(projectsFile(), `${JSON.stringify([...current, root], null, 2)}\n`)
  }
  return root
}

export async function defaultBase(project) {
  const remotes = (await git(project, 'remote')).split('\n').filter(Boolean)
  const remote = remotes.includes('origin') ? 'origin' : remotes[0]
  if (!remote) throw new Error(`no git remote in ${project}`)
  const head = await git(project, 'ls-remote', '--symref', remote, 'HEAD')
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(head)?.[1]
  if (!branch) throw new Error(`cannot resolve the default branch of ${remote}`)
  await git(project, 'fetch', '--quiet', '--no-tags', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`)
  const ref = `${remote}/${branch}`
  return { ref, sha: await git(project, 'rev-parse', '--verify', `refs/remotes/${ref}^{commit}`) }
}

export function localBases(project) {
  return execFileSync(
    'git',
    [
      '-C',
      project,
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname)%09%(refname:short)%09%(objectname)',
      'refs/heads',
      'refs/remotes',
    ],
    { encoding: 'utf8' },
  )
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\t'))
    .filter(([full]) => !full.endsWith('/HEAD'))
    .map(([, ref, sha]) => ({ ref, sha }))
}

async function setup(thread) {
  const marker = join(await git(thread.cwd, 'rev-parse', '--absolute-git-dir'), 'droner-setup-done')
  if (existsSync(marker)) return
  let config = ''
  try {
    config = readFileSync(join(thread.project, '.cursor', 'worktrees.json'), 'utf8').trim()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const steps = config ? (JSON.parse(config)['setup-worktree'] ?? []) : []
  const env = { ...process.env, ROOT_WORKTREE_PATH: thread.project, WORKTREE_PATH: thread.cwd, SESSION_ID: thread.id }
  for (const step of steps.map((s) => s.trim()).filter(Boolean)) {
    // Setup steps are the repository's own shell commands, as in Droner's Go backend.
    try {
      await exec('sh', ['-lc', step], { cwd: thread.cwd, env, maxBuffer: 1 << 26 })
    } catch (error) {
      throw new Error(`setup step failed: ${step}: ${(error.stderr || error.stdout || error.message).trim()}`)
    }
  }
  writeFileSync(marker, '')
}

const namingPrompt = `Generate a short (1-3 words) git branch name for this coding session.

Return ONLY the name, with no additional text.
Rules:
- lowercase ASCII
- only letters a-z, numbers 0-9, and hyphen (-)
- kebab-case
- no spaces
- no punctuation
- no quotes
- no markdown

User prompt:
`
const slug = (s) =>
  s
    .trim()
    .split('\n')[0]
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')

// A small model names the branch from the prompt, as Droner's Go backend did; a random suffix keeps it unique.
export async function branchName(project, prompt) {
  const pi = process.env.DRONER_PI || which('pi')
  const model = process.env.DRONER_NAMING_MODEL || 'cliproxyapi/claude-haiku-5-5'
  const args = ['-p', '--no-session', '--no-tools', '--no-skills', '--no-prompt-templates', '--no-context-files']
  const call = exec(pi, [...args, '--thinking', 'off', '--model', model, namingPrompt + prompt], {
    cwd: project,
    timeout: 30_000,
  })
  // Pi -p waits on an open stdin.
  call.child.stdin.end()
  const prefix = await call.then(({ stdout }) => slug(stdout), () => '')
  const letters = 'abcdefghijklmnopqrstuvwxyz'
  for (let i = 0; i < 100; i++) {
    const pick = () => letters[Math.floor(Math.random() * letters.length)]
    const suffix = pick() + pick() + pick() + '-' + String(Math.floor(Math.random() * 100)).padStart(2, '0')
    const name = prefix ? prefix + '-' + suffix : suffix
    const taken = await git(project, 'rev-parse', '--verify', '--quiet', 'refs/heads/' + name).then(
      () => true,
      () => false,
    )
    if (!taken) return name
  }
  throw new Error('no free branch name')
}

export async function prepare(thread) {
  if (thread.isolation === 'shared') return
  if (thread.isolation !== 'worktree') return void mkdirSync(thread.cwd, { recursive: true, mode: 0o700 })
  if (!existsSync(join(thread.cwd, '.git'))) {
    if (!thread.base || !thread.branch) throw new Error('a worktree needs a base commit and a branch')
    await git(thread.project, 'worktree', 'add', '-b', thread.branch, thread.cwd, thread.base)
  }
  await setup(thread)
}

function which(name) {
  for (const path of (process.env.PATH ?? '').split(delimiter)) {
    try {
      accessSync(join(path, name), constants.X_OK)
      return join(path, name)
    } catch {}
  }
  return name
}

function piCommand(thread) {
  const extension = fileURLToPath(new URL('./extension.mjs', import.meta.url))
  const args = [
    'env',
    ...Object.entries(ellieEnv()).map(([k, v]) => k + '=' + v),
    `DRONER_ID=${thread.id}`,
    `DRONER_HOME=${home}`,
    `DRONER_CLI=${cli}`,
    `DRONER_SOCKET=${socketPath(thread.id)}`,
    process.env.DRONER_PI || which('pi'),
    '--extension',
    extension,
  ]
  if (thread.model) args.push('--model', thread.model)
  if (thread.sessionFile) {
    if (!existsSync(thread.sessionFile)) throw new Error(`pi session file is missing: ${thread.sessionFile}`)
    args.push('--session', thread.sessionFile)
  }
  return args
}

export async function start(thread) {
  if (thread.target === 'ellie') return (await import('./ellie.mjs')).start(thread)
  // A removed checkout opens its saved conversation from a folder outside any repository.
  const cwd = thread.removed ? home : thread.cwd
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`missing checkout: ${cwd}`)

  const session = `=${thread.tmux}:`
  const pi = `${session}1`
  // remain-on-exit is set in the same tmux call so a Pi that exits at once keeps its window.
  const keep = [THEN, 'set-option', '-w', '-t', pi, 'remain-on-exit', 'on']
  if (
    await tmux('has-session', '-t', session).then(
      () => true,
      () => false,
    )
  ) {
    const dead = await tmux('display-message', '-p', '-t', pi, '#{pane_dead}').catch(() => null)
    if (dead === '0') return 'running'
    if (dead === '1') await tmux('respawn-pane', '-k', '-t', pi, '-c', dir(cwd), ...piCommand(thread))
    else await tmux('new-window', '-d', '-t', pi, '-n', 'pi', '-c', dir(cwd), ...piCommand(thread), ...keep)
    return 'resumed'
  }
  await tmux(
    'new-session',
    '-d',
    '-s',
    thread.tmux,
    '-n',
    'pi',
    '-c',
    dir(cwd),
    ...piCommand(thread),
    ...keep,
    THEN,
    'set-option',
    '-t',
    session,
    '@droner_id',
    thread.id,
  )
  await tmux('new-window', '-d', '-t', `${session}2`, '-c', dir(cwd))
  await tmux('new-window', '-d', '-t', `${session}3`, '-c', dir(cwd))
  await tmux('split-window', '-d', '-h', '-t', `${session}3`, '-c', dir(cwd))
  return 'started'
}

export async function focus(thread) {
  const client = process.env.DRONER_CLIENT
  if (!process.env.TMUX && !client) return false
  await tmux('select-window', '-t', `=${thread.tmux}:1`)
  await tmux('switch-client', ...(client ? ['-c', client] : []), '-t', `=${thread.tmux}:`)
  return true
}

async function checkout(thread) {
  const { cwd, branch } = thread
  const result = { path: cwd, branch, dirty: [], unmerged: [], inUse: [], closeSessions: [], blocked: null }
  if (thread.isolation !== 'worktree' || thread.removed)
    return { ...result, blocked: 'only an existing Droner worktree can be removed' }
  if (thread.parentId ? !thread.finished : !thread.settled)
    return { ...result, blocked: thread.parentId ? 'the child task is still running' : 'settle the thread first' }
  if (!existsSync(cwd)) return { ...result, blocked: 'the checkout is missing' }
  if ((await git(cwd, 'branch', '--show-current')) !== branch)
    return { ...result, blocked: 'The checkout has switched branches' }
  const paths = [cwd, realpathSync(cwd)]
  const inside = (path) => path && paths.some((p) => path === p || path.startsWith(p + sep))
  result.dirty = (await git(cwd, 'status', '--porcelain')).split('\n').filter(Boolean)
  if (branch)
    result.unmerged = (
      await git(cwd, 'log', '--format=%h %s', branch, '--not', '--remotes', ...(thread.base ? [thread.base] : []), '--')
    )
      .split('\n')
      .filter(Boolean)
  const sessions = new Set([
    thread.tmux,
    ...children(thread.id)
      .filter((c) => c.finished && c.isolation === 'shared')
      .map((c) => c.tmux),
  ])
  const panes = await tmux(
    'list-panes',
    '-a',
    '-F',
    '#{session_name}\t#{window_index}\t#{pane_dead}\t#{pane_current_command}\t#{pane_current_path}',
  ).catch(() => '')
  for (const [session, window, dead, command, path] of panes
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('\t'))) {
    if (sessions.has(session)) {
      if (!result.closeSessions.includes(session)) result.closeSessions.push(session)
      if ((window === '1' && ['node', 'pi', 'env'].includes(command)) || SHELLS.has(command)) continue
    }
    if (dead === '0' && (inside(path) || sessions.has(session))) result.inUse.push(`${session}:${window} ${command}`)
  }
  result.blocked = result.dirty.length
    ? 'the checkout has uncommitted changes'
    : result.inUse.length
      ? 'the checkout is in use'
      : null
  return result
}

export async function removeCheckout(thread, confirmed = false, expected) {
  const preview = await checkout(thread)
  if (!confirmed) return preview
  if (expected && JSON.stringify(expected) !== JSON.stringify(preview)) throw Error('Checkout changed. Review it again.')
  if (preview.blocked) throw new Error(`cannot remove checkout: ${preview.blocked}`)
  await git(thread.project, 'worktree', 'remove', thread.cwd)
  return { ...preview, removed: true }
}

export async function restoreCheckout(thread) {
  if (thread.isolation !== 'worktree' || !thread.branch) throw new Error('only a Droner worktree can be restored')
  if (existsSync(thread.cwd)) throw new Error(`path already exists: ${thread.cwd}`)
  await git(thread.project, 'rev-parse', '--verify', '--quiet', `refs/heads/${thread.branch}`).catch(() => {
    throw new Error(`branch is missing: ${thread.branch}`)
  })
  await git(thread.project, 'worktree', 'add', thread.cwd, thread.branch)
  await setup(thread)
  return thread.cwd
}
