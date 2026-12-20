import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createConnection } from 'node:net'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  home,
  cli,
  db,
  uid,
  get,
  update,
  insert,
  transaction,
  children,
  record,
  clearWork,
  socketPath,
  needs,
  pending,
} from './store.mjs'
import { defaultBase, localBases, branchName, prepare, start, focus } from './workspace.mjs'
import { ellieAvailable } from './ellie.mjs'

const hash = (input) =>
  createHash('sha256')
    .update(
      JSON.stringify(input, (_key, value) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(
              Object.keys(value)
                .sort()
                .map((k) => [k, value[k]]),
            )
          : value,
      ),
    )
    .digest('hex')
const receipt = (key) => db.prepare('SELECT * FROM receipts WHERE key=?').get(key)
function previous(key, input) {
  const row = receipt(key)
  if (!row) return
  if (row.hash !== hash(input)) throw Error('Request ID reused with different input')
  if (!row.result) throw Error('Delivery uncertain — check the original conversation')
  return JSON.parse(row.result)
}

// Background launches report failures in the tmux status line of the client that asked.
export function notify(message) {
  const client = process.env.DRONER_CLIENT
  const text = String(message)
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .replaceAll('#', '##')
  try {
    execFileSync('tmux', ['display-message', '-d', '10000', ...(client ? ['-c', client] : []), 'Droner: ' + text], {
      stdio: 'ignore',
    })
  } catch {}
}

export async function provision(id) {
  try {
    let t = get(id)
    if (t.stopping || t.cancelled || t.finished) return
    if (t.isolation === 'worktree' && !t.branch) {
      const branch = await branchName(t.project, t.prompt)
      t = update(id, (d) => {
        d.branch = branch
      })
      // Stop may land while the model names the branch.
      if (t.stopping || t.cancelled || t.finished) return
    }
    if (!t.prepared && t.target === 'pi') await prepare(t)
    t = update(id, (d) => {
      d.prepared = true
      if (!d.cancelled && !d.stopping) d.reason = 'Starting'
    })
    if (!t.stopping && !t.cancelled && !t.finished) await start(t)
  } catch (error) {
    record(id, { type: 'failed', reason: error.message })
    throw error
  }
}

export async function launch(input, { caller, child = false, background = true } = {}) {
  const { message, project, requestId, target = 'pi', model, prUrls = [], attachments } = input
  if (!message?.trim() || !requestId) throw Error('Provide a message and requestId')
  const key = hash([caller?.id || 'user', requestId])
  const args = { child, input }
  const old = previous(key, args)
  if (old) return old
  if (!project && (input.baseRef || input.base)) throw Error('Scratch sessions have no base')
  const isolation = target === 'ellie' ? 'ellie' : child ? (input.isolation ?? 'shared') : project ? 'worktree' : 'scratch'
  if (!['pi', 'ellie'].includes(target) || (child && target === 'pi' && !['shared', 'worktree'].includes(isolation)))
    throw Error('unsupported')
  if (
    target === 'ellie' &&
    (input.isolation || input.prUrls || input.baseRef || attachments || !ellieAvailable(project, !child))
  )
    throw Error('Ellie unavailable for this request or project')
  if (prUrls.some((url) => !caller?.prs.some((p) => p.url === url)))
    throw Error('Unlinked PR: ' + prUrls.find((url) => !caller?.prs.some((p) => p.url === url)))
  let base = input.base
  if (child && target === 'pi') {
    if (isolation === 'worktree' && !project) throw Error('No project for worktree')
    if (project) {
      try {
        base = {
          ref: 'HEAD',
          sha: execFileSync('git', ['-C', caller.cwd, 'rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' }).trim(),
        }
      } catch {
        if (isolation === 'worktree') throw Error('Child worktree requires a committed HEAD')
      }
    }
  } else if (isolation === 'worktree' && !base) {
    base = input.baseRef
      ? localBases(project).find((b) => b.ref === input.baseRef || b.sha === input.baseRef)
      : await defaultBase(project)
    if (!base) throw Error('Unknown base reference')
  }
  const id = uid()
  const cwd =
    isolation === 'shared'
      ? caller.cwd
      : isolation === 'ellie'
        ? project
        : join(home, project ? 'worktrees' : 'scratch', project ? basename(project) + '..' + id : id)
  const t = transaction(() => {
    const prior = previous(key, args)
    if (prior) return prior
    if (caller) {
      const live = get(caller.id)
      if (
        live.stopping ||
        live.finished ||
        live.settled ||
        (project && project !== live.project && !live.grants.includes(project))
      )
        throw Error('forbidden')
    }
    const thread = insert({
      id,
      title: message.trim().replace(/\s+/g, ' ').slice(0, 72),
      project,
      model,
      target,
      cwd,
      base: base?.sha,
      ref: base?.ref,
      isolation,
      tmux: 'dr-' + id,
      prompt: message,
      attachments,
      parentId: child ? caller.id : null,
      launchedBy: caller?.id,
      prUrls,
      reason: 'Setting up',
    })
    db.prepare('INSERT INTO receipts VALUES (?,?,?)').run(key, hash(args), JSON.stringify(thread))
    return thread
  })
  if (t.id === id) {
    if (background) {
      const worker = spawn(process.execPath, [cli, 'provision', id], { stdio: 'ignore', detached: true })
      worker.unref()
    } else await provision(id)
  }
  return t
}

export function destination(id, direction) {
  const list = needs()
  if (direction === 'advance') return list.find((t) => t.id !== id)
  const index = list.findIndex((t) => t.id === id)
  const next = direction === 'prev' ? (index < 0 ? list.length : index) - 1 : index + 1
  const t = list[(next + list.length) % list.length]
  return t?.id !== id ? t : undefined
}

export async function open(id, attach = false) {
  const t = get(id)
  if (t.removed || t.finished || (!t.prepared && (t.cancelled || t.state === 'failed'))) {
    const { history } = await import('./popup.mjs')
    return history(t)
  }
  if (!t.prepared) throw Error('Still preparing the checkout')
  await start(t)
  if (attach && !process.env.TMUX) execFileSync('tmux', ['attach-session', '-t', '=' + t.tmux + ':1'], { stdio: 'inherit' })
  else await focus(t)
}

export async function navigate(id, direction = 'advance') {
  const next = destination(id, direction)
  if (!next) return
  // A delayed receipt must never pull the user back from another pane.
  if (direction === 'advance' && process.env.TMUX_PANE && id && process.env.DRONER_ID === id) {
    const clients = execFileSync('tmux', ['list-clients', '-F', '#{client_name} #{pane_id}'], { encoding: 'utf8' })
    const active = clients.split('\n').find((l) => l.endsWith(' ' + process.env.TMUX_PANE))
    if (!active) return
    process.env.DRONER_CLIENT = active.split(' ')[0]
  }
  await open(next.id)
}

export function request(id, data) {
  return new Promise((resolve, reject) => {
    let text = ''
    const socket = createConnection(socketPath(id), () => {
      if (data.outboxKey && get(id).outbox[0]?.key !== data.outboxKey) {
        resolve({ ok: false, error: 'Busy' })
        socket.destroy()
        return
      }
      socket.write(JSON.stringify(data) + '\n')
    })
    socket.setTimeout(30000, () => socket.destroy(Error('Delivery uncertain')))
    socket.setEncoding('utf8')
    socket.on('error', reject)
    socket.on('data', (chunk) => {
      text += chunk
      if (!text.includes('\n')) return
      socket.destroy()
      try {
        resolve(JSON.parse(text.split('\n')[0]))
      } catch {
        reject(Error('Invalid Pi response'))
      }
    })
    socket.on('close', () => reject(Error('Pi disconnected')))
  })
}

export async function send(caller, id, input) {
  if (!input.requestId || !input.message?.trim()) throw Error('Provide a message and requestId')
  const key = hash([caller, input.requestId])
  const args = { id, input }
  const old = transaction(() => {
    const prior = previous(key, args)
    if (prior) return prior
    const t = get(id)
    if (t.removed) throw Error('restore_required')
    if (t.finished || t.settled || t.stopping) throw Error('Thread is closed')
    if (input.runId && input.runId !== t.runId) throw Error('Stale run')
    if (!['auto', 'steer', undefined].includes(input.mode) || (input.mode === 'steer' && t.state !== 'working'))
      throw Error('unsupported')
    if (t.target === 'ellie' && (input.attachments || t.state === 'working')) throw Error('unsupported')
    db.prepare('INSERT INTO receipts VALUES (?,?,NULL)').run(key, hash(args))
  })
  if (old) return old
  let result
  try {
    result = await request(id, { ...input, op: 'send', requestId: key, human: false })
  } catch (error) {
    if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) {
      db.prepare('DELETE FROM receipts WHERE key=?').run(key)
      throw Error('Pi is offline. Reopen the session first.')
    }
    if (!receipt(key)?.result) {
      update(id, { deliveryError: 'Delivery uncertain. Check the transcript before retrying.' })
      throw error
    }
    result = JSON.parse(receipt(key).result)
  }
  if (!result.ok) {
    if (/uncertain/i.test(result.error)) update(id, { deliveryError: result.error })
    else db.prepare('DELETE FROM receipts WHERE key=?').run(key)
    throw Error(result.error)
  }
  db.prepare('UPDATE receipts SET result=? WHERE key=?').run(JSON.stringify(result), key)
  return result
}

// Only dispatch from the owning Pi session. A lost reply never causes a blind replay.
export async function deliver(id) {
  const t = get(id)
  const item = t.outbox?.[0]
  if (!item || t.settled || t.stopping || pending(t).length || !['ready', 'waiting'].includes(t.state) || t.deliveryError)
    return
  const key = hash(['return-' + id, item.key])
  try {
    if (!receipt(key)?.result)
      await send('return-' + id, id, { requestId: item.key, message: item.message, outboxKey: item.key })
    update(id, (t) => {
      if (item.finishWatch && t.outbox.some((o) => o.key === item.key)) {
        const pr = t.prs.find((p) => p.url === item.url)
        if (pr && pr.checks === 'passed') pr.watch = false
      }
      t.outbox = t.outbox.filter((o) => o.key !== item.key)
    })
  } catch (error) {
    if (error.message !== 'Busy') update(id, { deliveryError: error.message })
  }
}

function paneOffline(t) {
  try {
    return (
      execFileSync('tmux', ['display-message', '-p', '-t', '=' + t.tmux + ':1', '#{pane_dead}'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() !== '0'
    )
  } catch (error) {
    return error.status === 1
  }
}

export async function stop(id, runId, whole = true) {
  const group = transaction(() => {
    const t = get(id)
    if (runId !== t.runId) throw Error('Stale run')
    if (t.finished) return []
    if (!whole) return [t]
    return [t, ...children(id).filter((c) => !c.finished)].map((s) => update(s.id, { stopping: true }))
  })
  await Promise.all(
    group.map(async (t) => {
      try {
        // The launch prompt and the stopping flag are claimed under the same SQLite lock.
        // Until the prompt is claimed there is no turn to interrupt.
        if ((!whole || !t.prompt) && (['working', 'question'].includes(t.state) || t.queued)) {
          try {
            const reply = await request(t.id, { op: 'interrupt', runId: t.runId, stop: whole })
            if (!reply.ok) throw Error(reply.error)
            for (let n = 0; n < 100 && ['working', 'question'].includes(get(t.id).state); n++) await delay(50)
            if (['working', 'question'].includes(get(t.id).state)) throw Error('Stop not confirmed')
          } catch (error) {
            if (!whole || t.target !== 'pi' || !['ENOENT', 'ECONNREFUSED'].includes(error.code) || !paneOffline(t))
              throw error
          }
        }
        if (!whole) return
        transaction(() => {
          if (get(t.id).runId !== t.runId) throw Error('Stale run')
          update(t.id, (d) => {
            clearWork(d)
            d.prompt = ''
            d.cancelled = !!d.parentId || !d.prepared
          })
          record(t.id, { type: 'ready', reason: 'Stopped' })
          update(t.id, { stopping: false, reason: 'Stopped' })
        })
      } catch (error) {
        if (whole) update(t.id, { stopping: false })
        throw error
      }
    }),
  )
  return get(id)
}
