import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes, createHash } from 'node:crypto'

export const home = resolve(process.env.DRONER_HOME || join(homedir(), '.droner'))
export const ellieEnv = () =>
  Object.fromEntries(
    ['ELLIE_ACP', 'ELLIE_URL', 'ELLIE_ACP_STATE_DIR'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]),
  )
export const cli = fileURLToPath(new URL('cli.mjs', import.meta.url))
export const uid = () => randomBytes(8).toString('hex')
mkdirSync(home, { recursive: true, mode: 0o700 })
export const db = new DatabaseSync(join(home, 'pi.sqlite'))
db.exec(`
  PRAGMA busy_timeout=5000;
  PRAGMA journal_mode=WAL;
  CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS receipts (key TEXT PRIMARY KEY, hash TEXT, result TEXT);
`)

export function socketPath(id) {
  const dir = join(home, 'sockets')
  if (Buffer.byteLength(join(dir, id)) < 100) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return join(dir, id)
  }
  const hash = createHash('sha256').update(home).digest('hex').slice(0, 20)
  return `/tmp/droner-${process.getuid()}-${hash}-${id}.sock`
}

// A single writer holds the lock only while reading and applying a state transition.
export function transaction(fn) {
  if (db.isTransaction) return fn()
  db.exec('BEGIN IMMEDIATE')
  try {
    const value = fn()
    db.exec('COMMIT')
    return value
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function get(id) {
  const row = id && db.prepare('SELECT data FROM threads WHERE id=?').get(id)
  if (!row) throw Error('Unknown thread')
  return JSON.parse(row.data)
}

export function threads() {
  return db
    .prepare('SELECT data FROM threads')
    .all()
    .map((r) => JSON.parse(r.data))
}

export function insert(fields) {
  const now = Date.now()
  const thread = {
    createdAt: now,
    updatedAt: now,
    changedAt: now,
    id: uid(),
    runId: uid(),
    project: null,
    parentId: null,
    sessionFile: null,
    target: 'pi',
    state: 'working',
    settled: false,
    snoozeUntil: null,
    finished: false,
    removed: false,
    prs: [],
    prUrls: [],
    waits: [],
    approvals: [],
    outbox: [],
    grants: [],
    ...fields,
  }
  db.prepare('INSERT INTO threads VALUES (?,?)').run(thread.id, JSON.stringify(thread))
  return thread
}

export function update(id, patch) {
  return transaction(() => {
    const t = get(id)
    const before = status(t)
    if (typeof patch === 'function') patch(t)
    else Object.assign(t, patch)
    t.updatedAt = Date.now()
    if (status(t) !== before) t.changedAt = t.updatedAt
    db.prepare('UPDATE threads SET data=? WHERE id=?').run(JSON.stringify(t), id)
    return t
  })
}

export const snoozed = (t) => t.snoozeUntil === -1 || t.snoozeUntil > Date.now()
export const pending = (t) => (t.approvals || []).filter((a) => !a.decision && a.expires > Date.now())
export const children = (id) => threads().filter((t) => t.parentId === id)
export const queued = (t) => t.queued || t.pendingSend || t.outbox?.length

export function status(t) {
  if (t.settled) return 'Settled'
  if (snoozed(t) || (t.parentId && snoozed(get(t.parentId)))) return 'Snoozed'
  if (t.state === 'question' || pending(t).length) return 'Question'
  if (t.uncertain || t.deliveryError || t.state === 'failed') return 'Failed'
  if (t.state === 'working' || t.queued) return 'Working'
  return t.state === 'waiting' ? 'Waiting' : 'Ready'
}

export function needs() {
  const order = ['Question', 'Failed', 'Ready']
  return threads()
    .map((t) => ({ t, rank: order.indexOf(status(t)) }))
    .filter(({ t, rank }) => rank >= 0 && (!t.parentId || (rank === 0 && !t.finished)))
    .sort((a, b) => a.rank - b.rank || a.t.changedAt - b.t.changedAt)
    .map((row) => row.t)
}

export function visiblePRs(t) {
  if (!t.parentId) return t.prs
  return get(t.parentId).prs.filter((p) => p.sourceId === t.id || t.prUrls?.includes(p.url))
}

export function view(id) {
  const thread = get(id)
  return { thread, status: status(thread), count: needs().length, prs: visiblePRs(thread), children: children(id) }
}

export function clearWork(t) {
  t.waits = []
  t.outbox = []
  t.approvals = []
  t.settleAfter = null
  for (const pr of t.prs) pr.watch = false
}

export function organize(id, action, until) {
  return update(id, (t) => {
    if (t.parentId) throw Error('Use the parent thread')
    if (action === 'reopen') {
      if (t.removed) throw Error('restore_required')
      t.settled = false
    } else if (action === 'wake') {
      t.snoozeUntil = null
    } else if (action === 'snooze') {
      if (t.settled) throw Error('Reopen first')
      if (until !== -1 && !(Number.isFinite(until) && until > Date.now())) throw Error('Choose a future wake time')
      if ([t, ...children(id)].some((x) => pending(x).length || x.approval || x.queued || x.pendingSend))
        throw Error('Resolve pending approvals and queued input first')
      t.snoozeUntil = until
    } else if (action === 'settle') {
      if (
        ['working', 'question'].includes(t.state) ||
        pending(t).length ||
        queued(t) ||
        t.uncertain ||
        children(id).some((c) => !c.finished)
      )
        throw Error('Finish pending work or use Stop task first')
      clearWork(t)
      t.snoozeUntil = null
      t.settled = true
    } else throw Error('Unknown action')
  })
}

function notify(t) {
  if (t.parentId && !t.finished && t.state === 'failed') {
    update(t.parentId, { deliveryError: 'Child disconnected: ' + t.title + '. Open Child tasks to inspect it.' })
  }
  if (t.parentId && t.finished && !t.cancelled) {
    update(t.parentId, (p) => {
      if (p.stopping || p.settled) return
      p.outbox.push({
        key: 'child-' + t.id,
        message: `Child ${t.title} (${t.id}) ${t.state === 'failed' ? 'failed' : 'finished'}\n${t.result || t.reason || ''}`,
      })
    })
  }
  for (const owner of threads()) {
    if (!owner.waits?.some((w) => !w.outcome && w.threadId === t.id && w.runId === t.runId)) continue
    update(owner.id, (p) => {
      for (const w of p.waits) {
        if (w.outcome || w.threadId !== t.id || w.runId !== t.runId) continue
        w.outcome = { state: t.state, result: t.result, reason: t.reason }
        if (w.auto)
          p.outbox.push({
            key: w.waitId,
            message: `Wait ${w.waitId}: ${t.title} is ${t.state}.\n${t.result || t.reason || ''}`,
          })
      }
    })
  }
}

export function record(id, event) {
  return transaction(() => {
    const before = get(id)
    if (before.finished) return before
    const t = update(id, (t) => {
      if (event.sessionFile) t.sessionFile = event.sessionFile
      if (event.runId) t.runId = event.runId
      if (event.type === 'accepted') {
        if (event.human) {
          t.snoozeUntil = null
          t.settled = false
        }
        t.settleAfter = null
        t.uncertain = null
        t.deliveryError = null
        if (event.requestId) {
          t.lastAccepted = event.requestId
          // Save acceptance in the same transaction as the Pi event. The sending CLI may exit
          // before the socket reply reaches it.
          const ack = { ok: true, runId: t.runId, messageId: event.requestId }
          db.prepare('UPDATE receipts SET result=? WHERE key=? AND result IS NULL').run(JSON.stringify(ack), event.requestId)
        }
        t.state = 'working'
        t.attachments = undefined
        t.result = null
      } else if (event.type === 'working' || event.type === 'unblocked') {
        t.state = 'working'
      } else if (event.type === 'question') {
        t.state = 'question'
      } else if (['ready', 'failed', 'disconnected'].includes(event.type)) {
        t.state = event.type === 'ready' ? 'ready' : 'failed'
        if (event.result != null) t.result = event.result
        t.approval = false
        t.finished = !!t.parentId && event.type !== 'disconnected'
        t.queued = false
        if (t.stopping && t.parentId) t.cancelled = true
      } else throw Error('Unknown Pi event')
      t.reason = event.reason || ''
    })
    if (['ready', 'failed', 'question'].includes(t.state)) notify(t)
    if (t.settleAfter && ['ready', 'failed'].includes(t.state)) {
      update(id, { settleAfter: null })
      if (t.state === 'ready' && t.runId === t.settleAfter) {
        try {
          return organize(id, 'settle')
        } catch (err) {
          return update(id, { reason: err.message })
        }
      }
    }
    return get(id)
  })
}
