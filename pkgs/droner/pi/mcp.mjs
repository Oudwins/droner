import { createInterface } from 'node:readline'
import { readFileSync, existsSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { basename } from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  get,
  update,
  threads,
  uid,
  status,
  snoozed,
  organize,
  needs,
  pending,
  transaction,
  socketPath,
  visiblePRs,
} from './store.mjs'
import { launch, send, stop } from './control.mjs'
import { ellieAvailable } from './ellie.mjs'
import * as prs from './prs.mjs'

const definitions = {
  orchestrator_capabilities: ['List configured runners, models and available actions.', 'projectId? target?'],
  project_list: ['Find allowed projects. Use the returned path as projectId.', 'query? cursor?'],
  thread_launch: [
    'Start independent work in a fresh checkout. Inherit this project or use scratch. Retry with the same requestId.',
    'message requestId projectId? scratch? model? target? baseRef? attachments?',
  ],
  thread_list: ['List accessible threads. view is active, needs_me or all.', 'projectId? view? cursor?'],
  thread_read: ['Read messages, status, PRs and dependencies without changing attention.', 'threadId after? limit?'],
  thread_send: [
    'Start or steer a Pi turn. Use a stable requestId and optional runId guard.',
    'threadId message requestId mode? runId? attachments?',
  ],
  thread_wait: [
    'Start a subscription for one run or check/cancel it using waitId. Cancel leaves the target running.',
    'action threadId? runId? waitId? yieldTurn?',
  ],
  thread_interrupt: [
    'Interrupt the specified run. stop=true asks to stop the task and its children.',
    'threadId runId stop?',
  ],
  thread_organize: [
    'At user request, settle, reopen, snooze or wake. until is an ISO timestamp with offset or indefinitely.',
    'action threadId? until?',
  ],
  link_pull_request: ['Link a full GitHub PR URL to this task.', 'url'],
  list_thread_pull_requests: ['List linked PRs with check and review status.', 'threadId?'],
  unlink_pull_request: ['Remove the local link and stop its watch. The PR is unchanged.', 'url'],
  pull_request_read: ['Read a linked PR, checks and review feedback.', 'url sections? cursor?'],
  ci_logs: ['Read bounded logs for a check at the supplied PR head.', 'url checkId head cursor?'],
  watch_pull_request: ['Resume on feedback, failures or completion. until is checks or closed.', 'url until? yieldTurn?'],
  unwatch_pull_request: ['Stop the watch and keep the link.', 'url'],
  delegate_task: [
    'Start one child with just the task. Default shared sees current edits. worktree starts at committed HEAD. Results return automatically.',
    'task requestId prUrls? isolation? model? target? yieldTurn?',
  ],
  task_status: ['Read your child’s progress or saved result.', 'taskId'],
  task_cancel: ['Cancel your child, retaining its edits.', 'taskId'],
}
const childTools = [
  'orchestrator_capabilities',
  'thread_read',
  'link_pull_request',
  'list_thread_pull_requests',
  'pull_request_read',
  'ci_logs',
]
const flags = ['stop', 'scratch', 'yieldTurn']
function schema(field) {
  if (flags.includes(field)) return { type: 'boolean' }
  if (['cursor', 'limit', 'after'].includes(field)) return { type: 'integer', minimum: 0 }
  if (['prUrls', 'sections'].includes(field)) return { type: 'array', items: { type: 'string' } }
  if (field === 'attachments')
    return {
      type: 'array',
      items: {
        type: 'object',
        required: ['type', 'mimeType', 'data'],
        properties: { type: { const: 'image' }, mimeType: { type: 'string' }, data: { type: 'string' } },
      },
    }
  return { type: 'string', minLength: 1 }
}
export function tools(t) {
  if (t.target !== 'pi' || t.finished) return []
  return Object.entries(definitions)
    .filter(([name]) => (!t.parentId || childTools.includes(name)) && (t.project || !/pull_request|ci_logs/.test(name)))
    .map(([name, [description, fields]]) => {
      const args = fields.split(' ')
      const properties = Object.fromEntries(args.map((a) => a.replace('?', '')).map((k) => [k, schema(k)]))
      const required = args.filter((a) => !a.endsWith('?'))
      return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } }
    })
}

export function summary(t) {
  return {
    threadId: t.id,
    runId: t.runId,
    title: t.title,
    projectId: t.project,
    target: t.target,
    status: status(t),
    reason: t.deliveryError || t.reason,
    snoozeUntil: t.snoozeUntil,
    settled: t.settled,
    branch: t.branch,
    base: t.base,
    ref: t.ref,
    cwd: t.cwd,
    removed: t.removed,
    parentId: t.parentId,
    isolation: t.isolation,
    model: t.model,
    prs: visiblePRs(t),
    link: 'droner open ' + t.id,
  }
}

export function transcript(t) {
  if (!t.sessionFile || !existsSync(t.sessionFile)) return t.result ? [{ role: 'assistant', text: t.result }] : []
  const messages = []
  for (const line of readFileSync(t.sessionFile, 'utf8').split('\n')) {
    if (!line) continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (row.type !== 'message' || !['user', 'assistant'].includes(row.message.role)) continue
    const { role, content } = row.message
    const text =
      typeof content === 'string'
        ? content
        : content
            .filter((c) => c.type === 'text')
            .map((c) => c.text)
            .join('\n')
    if (text) messages.push({ role, text })
  }
  return messages
}

export const allowed = (c, t) =>
  t.id === c.id ||
  (!c.parentId &&
    (t.parentId
      ? t.parentId === c.id
      : t.project
        ? t.project === c.project || c.grants.includes(t.project)
        : t.launchedBy === c.id))

export function access(id, project) {
  return update(id, (c) => {
    if (!project || c.project === project || c.parentId) throw Error('Invalid project')
    if (!c.grants.includes(project)) return c.grants.push(project)
    c.grants = c.grants.filter((p) => p !== project)
    c.approvals = c.approvals.filter((a) => get(a.target).project !== project)
    for (const w of c.waits) {
      if (get(w.threadId).project !== project) continue
      w.outcome = { reason: 'Project access revoked' }
      c.outbox = c.outbox.filter((o) => o.key !== w.waitId)
    }
  })
}

export function wait(id, a) {
  return update(id, (c) => {
    if (a.action === 'start') {
      const t = get(a.threadId)
      if (!allowed(c, t) || t.parentId || id === t.id) throw Error('forbidden')
      if (!a.runId || a.runId !== t.runId) throw Error('Stale run')
      if (c.waits.some((w) => w.runId === a.runId && w.threadId === t.id)) return
      const w = { waitId: uid(), threadId: t.id, runId: t.runId, auto: true }
      if (!['working', 'waiting'].includes(t.state)) w.outcome = { state: t.state, result: t.result, reason: t.reason }
      c.waits.push(w)
    } else {
      const w = c.waits.find((w) => w.waitId === a.waitId)
      if (!w || !['status', 'cancel'].includes(a.action)) throw Error('Unknown wait or action')
      if (!w.outcome && a.action === 'cancel') w.outcome = { state: 'cancelled' }
    }
  }).waits.find((w) => (a.action === 'start' ? w.runId === a.runId && w.threadId === a.threadId : w.waitId === a.waitId))
}

async function confirm(c, t, name, args) {
  if ((c.id === t.id && !args.stop) || (!args.stop && t.launchedBy === c.id)) return
  if (snoozed(c) || !existsSync(socketPath(c.id))) throw Error('confirmation_required')
  const key = JSON.stringify({ name, args })
  const a = transaction(() => {
    const prior = pending(get(c.id)).find((a) => a.key === key)
    if (prior) return prior
    const a = { id: uid(), key, target: t.id, runId: t.runId, expires: Date.now() + 120000 }
    update(c.id, (d) => {
      d.approvals = [...d.approvals.filter((a) => a.expires > Date.now()), a]
    })
    return a
  })
  while (Date.now() < a.expires) {
    const caller = get(c.id)
    const decision = caller.approvals.find((p) => p.id === a.id)
    if (!decision || decision.decision === 'decline') throw Error('confirmation_required')
    if (decision.decision === 'allow') {
      const live = get(t.id)
      if (!allowed(caller, live) || live.runId !== a.runId || caller.stopping || caller.settled || snoozed(caller))
        throw Error('Target changed or access revoked')
      return
    }
    await delay(200)
  }
  update(c.id, { reason: 'Approval expired' })
  throw Error('confirmation_required')
}

function page(values, cursor = 0) {
  return { items: values.slice(cursor, cursor + 50), nextCursor: values.length > cursor + 50 ? cursor + 50 : null }
}

function task(t) {
  return { ...summary(t), taskId: t.id, childThreadId: t.id, finished: t.finished, cancelled: t.cancelled, result: t.result }
}

export async function call(id, name, a = {}) {
  const c = get(id)
  const spec = tools(c).find((tool) => tool.name === name)
  if (!spec || c.stopping || c.settled) throw Error('forbidden')
  const { properties, required } = spec.inputSchema
  if (required.some((k) => a[k] == null)) throw Error('Missing required argument')
  for (const [k, v] of Object.entries(a)) {
    const type = properties[k]?.type
    if (
      type === 'array'
        ? !Array.isArray(v)
        : type === 'integer'
          ? !Number.isInteger(v) || v < 0
          : !type || typeof v !== type || v === ''
    )
      throw Error('Invalid argument: ' + k)
  }
  if (a.attachments?.some((p) => p?.type !== 'image' || typeof p.data !== 'string' || !p.mimeType?.startsWith('image/')))
    throw Error('Invalid image')
  if (a.yieldTurn) delete a.yieldTurn // Pi cannot terminate an MCP tool batch. Keep the caller visible.
  const project = a.scratch ? null : (a.projectId ?? c.project)
  const scope = [c.project, ...c.grants].filter(Boolean)
  if (a.projectId && (!scope.includes(a.projectId) || a.scratch)) throw Error('forbidden')
  const t = a.threadId ? get(a.threadId) : c
  if (!allowed(c, t)) throw Error('forbidden')
  if (['thread_send', 'thread_interrupt', 'thread_organize'].includes(name)) {
    if (t.parentId) throw Error('Use task_cancel for a child')
    await confirm(c, t, name, a)
  }
  switch (name) {
    case 'orchestrator_capabilities': {
      let models = []
      try {
        models = execFileSync(process.env.DRONER_PI || 'pi', ['--list-models'], { encoding: 'utf8', timeout: 8000 })
          .trim()
          .split('\n')
          .slice(1)
      } catch {}
      return {
        targets: !c.parentId && ellieAvailable(project) ? ['pi', 'ellie'] : ['pi'],
        models,
        tools: tools(c).map((x) => x.name),
        automaticReturns: true,
        yieldTurn: false,
      }
    }
    case 'project_list':
      return page(
        scope
          .filter((p) => p.toLowerCase().includes(a.query?.toLowerCase() || ''))
          .map((p) => ({ projectId: p, name: basename(p) })),
        a.cursor,
      )
    case 'thread_launch':
      return summary(await launch({ ...a, project }, { caller: c }))
    case 'thread_list':
      return page(
        (a.view === 'needs_me' ? needs() : threads())
          .filter((r) => allowed(c, r) && (!a.projectId || a.projectId === r.project) && (a.view === 'all' || !r.settled))
          .map(summary),
        a.cursor,
      )
    case 'thread_read': {
      const start = a.after || 0
      const messages = transcript(t).slice(start, start + Math.min(a.limit || 50, 200))
      return { ...summary(t), messages, nextPosition: start + messages.length, waits: t.waits }
    }
    case 'thread_send':
      return send(id, t.id, a)
    case 'thread_wait':
      return wait(id, a)
    case 'thread_interrupt':
      return summary(await stop(t.id, a.runId, a.stop === true))
    case 'thread_organize': {
      if (id === t.id && a.action === 'settle' && t.state === 'working') {
        update(id, { settleAfter: t.runId })
        return { status: 'Settle after successful turn' }
      }
      if (a.until && a.until !== 'indefinitely' && !/(Z|[+-]\d\d:\d\d)$/.test(a.until)) throw Error('Include the time zone')
      return summary(organize(t.id, a.action, a.until === 'indefinitely' ? -1 : Date.parse(a.until)))
    }
    case 'link_pull_request':
      return prs.link(id, a.url)
    case 'unlink_pull_request':
      return prs.unlink(id, a.url)
    case 'list_thread_pull_requests':
      return prs.list(t.id)
    case 'pull_request_read':
      return prs.read(id, a)
    case 'ci_logs':
      return prs.logs(id, a)
    case 'watch_pull_request':
      return prs.watch(id, a.url, a.until)
    case 'unwatch_pull_request':
      return prs.unwatch(id, a.url)
    case 'delegate_task':
      return task(await launch({ ...a, project, message: a.task }, { caller: c, child: true }))
    case 'task_status':
    case 'task_cancel': {
      const child = get(a.taskId)
      if (child.parentId !== id) throw Error('forbidden')
      return task(name === 'task_cancel' ? await stop(child.id, child.runId) : child)
    }
  }
}

export function serve(id) {
  const input = createInterface({ input: process.stdin })
  const respond = (row) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...row }) + '\n')
  input.on('line', async (line) => {
    let req
    try {
      req = JSON.parse(line)
      if (req.id == null) return
      let result
      switch (req.method) {
        case 'initialize':
          result = {
            protocolVersion: req.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'droner', version: '1' },
          }
          break
        case 'ping':
          result = {}
          break
        case 'tools/list':
          result = { tools: tools(get(id)) }
          break
        case 'tools/call': {
          try {
            const value = await call(id, req.params.name, req.params.arguments)
            result = { content: [{ type: 'text', text: JSON.stringify(value ?? { ok: true }) }] }
          } catch (error) {
            result = { isError: true, content: [{ type: 'text', text: error.message }] }
          }
          break
        }
        default:
          return respond({ id: req.id, error: { code: -32601, message: 'Unknown method' } })
      }
      respond({ id: req.id, result })
    } catch (error) {
      respond({ id: req?.id ?? null, error: { code: -32603, message: error.message } })
    }
  })
}
