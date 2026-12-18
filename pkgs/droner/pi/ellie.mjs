import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { home, cli, ellieEnv, get, update, transaction, record, socketPath } from './store.mjs'

const self = fileURLToPath(import.meta.url)
const extension = fileURLToPath(new URL('ellie-extension.mjs', import.meta.url))
const INIT = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
}
export const STANDALONE =
  'Standalone Ellie is off: ellie-acp cannot prove exclusive input or reconnect yet (a lost prompt reply can start a second job, and session/load replays the transcript without live turn status).'

export function originRepo(project) {
  try {
    const url = execFileSync('git', ['-C', project, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let remote = url.trim()
    if (remote.includes('://')) {
      const parsed = new URL(remote)
      if (!['https:', 'http:', 'ssh:', 'git:'].includes(parsed.protocol) || parsed.hostname.toLowerCase() !== 'github.com')
        return null
      remote = 'github.com' + parsed.pathname
    }
    return remote.match(/^(?:git@)?github\.com[:/]([a-z0-9_.-]+\/[a-z0-9_.-]+?)(?:\.git)?\/?$/i)?.[1].toLowerCase() ?? null
  } catch {
    return null
  }
}

// Only an explicit repository match can authorize an Ellie prompt.
function match(project, session) {
  const repo = originRepo(project)
  const meta = session?._meta?.ellie
  if (!repo) return { ok: false, reason: 'The project has no GitHub origin remote' }
  if (!meta?.environment)
    return {
      ok: false,
      reason: 'ellie-acp does not report a matching environment. Check the repository and wrapper version.',
    }
  if (meta.repo?.toLowerCase() !== repo)
    return { ok: false, reason: `ellie-acp matched ${meta.repo || 'no repository'}, not ${repo}` }
  return { ok: true, environment: meta.environment }
}

export function ellieCheck(project, standalone = false) {
  if (standalone) return { ok: false, reason: STANDALONE }
  if (!project) return { ok: false, reason: 'Pick a project; scratch threads stay local' }
  const run = spawnSync(process.execPath, [self, 'probe', project], { encoding: 'utf8', timeout: 20000 })
  try {
    return JSON.parse(run.stdout)
  } catch {
    return { ok: false, reason: run.error?.message || 'Could not run ellie-acp' }
  }
}

export const ellieAvailable = (project, standalone = false) => ellieCheck(project, standalone).ok

function connect(onUpdate) {
  const child = spawn(process.env.ELLIE_ACP || 'ellie-acp', [], { stdio: ['pipe', 'pipe', 'pipe'] })
  const waiting = new Map()
  let next = 0,
    buf = '',
    stderr = '',
    dead = null
  const write = (message) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  const fail = (error) => {
    dead ??= Object.assign(error, { lost: true })
    for (const w of waiting.values()) w.reject(dead)
    waiting.clear()
  }
  child.stdin.on('error', () => {})
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-500)
  })
  child.on('error', (error) => fail(Error(error.code === 'ENOENT' ? 'ellie-acp not found; set ELLIE_ACP' : error.message)))
  child.on('close', () => fail(Error('ellie-acp exited' + (stderr.trim() ? ': ' + stderr.trim() : ''))))
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    buf += chunk
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      let m
      try {
        m = JSON.parse(line)
      } catch {
        continue
      }
      if (m.method === 'session/update') onUpdate(m.params.update)
      else if (m.method && m.id != null) write({ id: m.id, error: { code: -32601, message: 'Method not found' } })
      else if (waiting.has(m.id)) {
        const w = waiting.get(m.id)
        waiting.delete(m.id)
        if (m.error) w.reject(Error(m.error.message))
        else w.resolve(m.result)
      }
    }
  })
  return {
    call: (method, params) =>
      new Promise((resolve, reject) => {
        if (dead) return reject(dead)
        waiting.set(++next, { resolve, reject })
        write({ id: next, method, params })
      }),
    notify: (method, params) => dead || write({ method, params }),
    close: () => {
      child.stdin.end()
      child.kill()
    },
  }
}

// ellie-acp reports PRs through an MCP server it must find under T3's name.
const linker = (id) => ({
  name: 't3-code',
  command: process.execPath,
  args: [self, 'link', id],
  env: [{ name: 'DRONER_HOME', value: home }],
})

// Runs one delegated Ellie job. A claimed prompt is never sent twice.
export function job(id, show = () => {}) {
  let current,
    sessionId,
    cancelled = false,
    reply = '',
    out = ''
  const onUpdate = (u) => {
    if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
      reply += u.content.text
      out += u.content.text
    } else if (u.sessionUpdate === 'tool_call') out += `\n• ${u.title}\n`
    else return
    show((out = out.slice(-4000)))
  }

  async function reconnect() {
    const t = get(id)
    const acp = (current = connect(onUpdate))
    reply = ''
    try {
      await acp.call('initialize', INIT)
      await acp.call('session/load', { sessionId: t.acpSession, cwd: t.cwd, mcpServers: [linker(id)] })
      record(id, {
        type: 'disconnected',
        result: reply.trim() || null,
        reason: 'Lost the live Ellie stream. The result is the transcript at reconnect; check Ellie for live status.',
      })
    } catch (error) {
      record(id, {
        type: 'failed',
        reason: `Delivery uncertain: could not reattach to Ellie session ${t.acpSession} (${error.message}). Check Ellie before retrying.`,
      })
    } finally {
      acp.close()
    }
  }

  async function run() {
    const t = get(id)
    if (t.finished || t.stopping) return
    if (!t.prompt) return t.acpSession && t.state === 'working' ? reconnect() : undefined
    const acp = (current = connect(onUpdate))
    let claimed
    try {
      await acp.call('initialize', INIT)
      const session = await acp.call('session/new', { cwd: t.cwd, mcpServers: [linker(id)] })
      const check = match(t.project, session)
      if (!check.ok) return record(id, { type: 'failed', reason: check.reason })
      if (t.model) {
        const models = session.configOptions?.find((o) => o.id === 'model')?.options?.flatMap((o) => o.options ?? [o]) ?? []
        if (!models.some((m) => m.value === t.model))
          return record(id, { type: 'failed', reason: `Ellie has no model ${t.model}` })
        await acp.call('session/set_config_option', { sessionId: session.sessionId, configId: 'model', value: t.model })
      }
      claimed = transaction(() => {
        const live = get(id)
        if (!live.prompt || live.stopping || live.finished || cancelled) return
        update(id, { prompt: '', acpSession: session.sessionId, environment: check.environment })
        return live.prompt
      })
      if (!claimed) return cancelled && record(id, { type: 'failed', reason: 'Cancelled before Ellie started' })
      sessionId = session.sessionId
      record(id, { type: 'working', reason: `Running in Ellie environment ${check.environment}` })
      const { stopReason } = await acp.call('session/prompt', { sessionId, prompt: [{ type: 'text', text: claimed }] })
      if (stopReason === 'end_turn') record(id, { type: 'ready', result: reply.trim() || 'Ellie finished without a reply' })
      else
        record(id, {
          type: 'failed',
          reason: stopReason === 'cancelled' ? 'Cancelled in Ellie' : `Ellie stopped: ${stopReason}`,
        })
    } catch (error) {
      if (claimed && error.lost) return await reconnect()
      record(id, { type: 'failed', reason: error.message })
    } finally {
      acp.close()
    }
  }

  return {
    done: run(),
    cancel() {
      cancelled = true
      if (sessionId) current.notify('session/cancel', { sessionId })
    },
  }
}

// Socket contract: interrupt cancels in Ellie; follow-up input is not supported for a child.
export function serve(id, j, path = socketPath(id)) {
  rmSync(path, { force: true })
  const server = createServer((socket) => {
    let buf = ''
    socket.on('error', () => {})
    socket.setEncoding('utf8').on('data', (chunk) => {
      if (!(buf += chunk).includes('\n')) return
      let req = {}
      try {
        req = JSON.parse(buf.split('\n')[0])
      } catch {}
      let reply = { ok: false, error: 'unsupported: an Ellie child takes no follow-up input' }
      if (req.op === 'interrupt') {
        if (req.runId && req.runId !== get(id).runId) reply = { ok: false, error: 'Stale run' }
        else {
          j.cancel()
          reply = { ok: true }
        }
      }
      socket.end(JSON.stringify(reply) + '\n')
    })
  })
  server.listen(path, () => chmodSync(path, 0o600))
  return server
}

export function start(t) {
  try {
    execFileSync('tmux', ['has-session', '-t', '=' + t.tmux], { stdio: 'ignore' })
    return
  } catch {}
  const env = { ...ellieEnv(), DRONER_ID: t.id, DRONER_HOME: home, DRONER_CLI: cli, DRONER_SOCKET: socketPath(t.id) }
  execFileSync('tmux', [
    'new-session',
    '-d',
    '-s',
    t.tmux,
    '-c',
    t.cwd,
    ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    process.env.DRONER_PI || 'pi',
    '--no-extensions',
    '-e',
    extension,
    '--no-tools',
    '--no-skills',
    '--no-prompt-templates',
    '--no-context-files',
    '--no-mcp',
    '--no-approve',
    '--no-session',
    '--offline',
  ])
  execFileSync('tmux', ['set-option', '-t', '=' + t.tmux + ':', '@droner_id', t.id])
}

async function probe(project) {
  const acp = connect(() => {})
  try {
    await acp.call('initialize', INIT)
    return match(project, await acp.call('session/new', { cwd: project, mcpServers: [] }))
  } finally {
    acp.close()
  }
}

// Minimal MCP stdio server so ellie-acp can report this job's PRs to Droner.
async function serveLink(id) {
  const { link } = await import('./prs.mjs')
  const reply = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  const tool = {
    name: 'link_pull_request',
    description: 'Link a pull request to this Droner thread',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
  }
  let buf = ''
  process.stdin.setEncoding('utf8').on('data', async (chunk) => {
    buf += chunk
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const m = JSON.parse(buf.slice(0, i))
      buf = buf.slice(i + 1)
      if (m.id == null) continue
      if (m.method === 'initialize')
        reply({
          id: m.id,
          result: {
            protocolVersion: m.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'droner-ellie', version: '1' },
          },
        })
      else if (m.method === 'tools/list') reply({ id: m.id, result: { tools: [tool] } })
      else if (m.method === 'ping') reply({ id: m.id, result: {} })
      else if (m.method === 'tools/call' && m.params.name === tool.name) {
        try {
          await link(id, m.params.arguments.url)
          reply({ id: m.id, result: { content: [{ type: 'text', text: 'Linked' }] } })
        } catch (error) {
          reply({ id: m.id, result: { content: [{ type: 'text', text: error.message }], isError: true } })
        }
      } else reply({ id: m.id, error: { code: -32601, message: 'Method not found' } })
    }
  })
}

if (process.argv[1] && realpathSync(process.argv[1]) === self) {
  const [command, arg] = process.argv.slice(2)
  if (command === 'probe')
    probe(arg)
      .catch((error) => ({ ok: false, reason: error.message }))
      .then((result) => process.stdout.write(JSON.stringify(result), () => process.exit()))
  else if (command === 'link') serveLink(arg)
}
