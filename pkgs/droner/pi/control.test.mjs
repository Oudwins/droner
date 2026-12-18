import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'

process.env.DRONER_HOME = mkdtempSync(join(tmpdir(), 'droner-state-'))
const { insert, record, update, get, needs, organize, status, socketPath, db } = await import('./store.mjs')
const { destination, deliver, send, stop } = await import('./control.mjs')
const { access, call, tools, wait } = await import('./mcp.mjs')
const { duration, presets, snoozeRows } = await import('./popup.mjs')
after(() => {
  db.close()
  rmSync(process.env.DRONER_HOME, { recursive: true })
})

test('one attention order, relative brackets, and snooze hides the family until wake', () => {
  const a = insert({ state: 'ready' })
  const b = insert({ state: 'failed' })
  const child = insert({ parentId: a.id, state: 'question' })
  assert.deepEqual(
    needs().map((t) => t.id),
    [child.id, b.id, a.id],
  )
  assert.equal(destination(a.id, 'next').id, child.id)
  assert.equal(destination(child.id, 'prev').id, a.id)
  assert.equal(destination(child.id, 'advance').id, b.id)
  assert.throws(() => organize(a.id, 'settle'), /pending/)
  organize(a.id, 'snooze', -1)
  assert.equal(status(child), 'Snoozed')
  assert.equal(destination(b.id, 'next'), undefined)
  record(child.id, { type: 'accepted', human: true })
  assert.equal(status(get(a.id)), 'Snoozed')
  record(a.id, { type: 'accepted', human: false })
  assert.equal(status(get(a.id)), 'Snoozed')
  update(a.id, { snoozeUntil: Date.now() - 1 })
  assert.equal(status(get(a.id)), 'Working')
  record(a.id, { type: 'ready' })
  assert.equal(status(get(a.id)), 'Ready')
  organize(a.id, 'snooze', -1)
  record(a.id, { type: 'accepted', human: true })
  assert.equal(status(get(a.id)), 'Working')
})

test('snooze uses fuzzy presets or a duration counted from confirmation', () => {
  const now = new Date(2026, 11, 18, 14).getTime()
  assert.equal(duration('5d', now), now + 5 * 86400000)
  assert.equal(duration('2h30m', now), now + 150 * 60000)
  for (const value of ['0m', '5days', '3h!', '1']) assert.equal(duration(value), undefined)
  assert.deepEqual(
    presets(now).map((r) => r[0]),
    ['1h', '3h', 'evening', 'tomorrow', 'monday'],
  )
  assert.equal(presets(now + 3600000).filter((r) => r[2] === now + 4 * 3600000).length, 1)
  assert.match(snoozeRows('tmrw')[0], /Tomorrow/)
  assert.match(snoozeRows('3h')[0], /^3h\t/)
})

test('settle on a successful turn, reopen on a human send, and refuse removed checkouts', async () => {
  const t = insert({})
  await call(t.id, 'thread_organize', { action: 'settle' })
  record(t.id, { type: 'ready', result: 'Want more?' })
  assert.equal(get(t.id).settled, true)
  record(t.id, { type: 'accepted', human: true })
  assert.equal(get(t.id).settled, false)
  await call(t.id, 'thread_organize', { action: 'settle' })
  record(t.id, { type: 'failed' })
  assert.equal(get(t.id).settled, false)
  update(t.id, { removed: true, settled: true })
  assert.throws(() => organize(t.id, 'reopen'), /restore_required/)
  await assert.rejects(send('caller', t.id, { requestId: 'r', message: 'go' }), /restore_required/)
})

test('wait follows one run, cancel leaves it active, revocation cancels even an approved wait', async () => {
  const a = insert({ project: '/a' }),
    b = insert({ project: '/b' })
  const req = { action: 'start', threadId: b.id, runId: b.runId }
  assert.throws(() => wait(a.id, req), /forbidden/)
  access(a.id, b.project)
  const w = wait(a.id, req)
  update(a.id, { approvals: [{ target: b.id, expires: Date.now() + 5000 }] })
  access(a.id, b.project)
  assert.equal(get(a.id).approvals.length, 0)
  assert.match(wait(a.id, { action: 'status', waitId: w.waitId }).outcome.reason, /revoked/)
  record(b.id, { type: 'ready', result: 'private' })
  assert.deepEqual(get(a.id).outbox, [])
  await assert.rejects(call(a.id, 'thread_read', { threadId: b.id }), /forbidden/)
  const c = insert({ project: '/a' })
  const sub = wait(a.id, { action: 'start', threadId: c.id, runId: c.runId })
  wait(a.id, { action: 'cancel', waitId: sub.waitId })
  assert.equal(get(c.id).state, 'working')
  record(c.id, { type: 'ready' })
  assert.deepEqual(get(a.id).outbox, [])
})

test('child actions stay scoped and stopping a task leaves independent work alone', async () => {
  const p = insert({ project: '/p', state: 'ready' })
  const c = insert({ parentId: p.id, project: '/p', state: 'waiting' })
  const other = insert({ launchedBy: p.id, project: '/p' })
  assert.ok(!tools(c).some((t) => t.name === 'delegate_task'))
  await assert.rejects(call(c.id, 'thread_organize', { action: 'settle', threadId: p.id }), /forbidden/)
  await assert.rejects(call(c.id, 'thread_read', { threadId: p.id }), /forbidden/)
  await assert.rejects(
    call(p.id, 'delegate_task', { requestId: 'x', task: 'work', prUrls: ['https://github.com/a/b/pull/1'] }),
    /Unlinked PR/,
  )
  await assert.rejects(stop(p.id, 'old'), /Stale/)
  assert.equal(get(c.id).finished, false)
  await stop(p.id, p.runId)
  assert.ok(get(c.id).cancelled)
  record(c.id, { type: 'ready', result: 'late' })
  assert.deepEqual(get(p.id).outbox, [])
  assert.equal(get(other.id).state, 'working')
})

test('Stop cancels unclaimed prompts, reconciles offline children and releases failed stops', async () => {
  const p = insert({ state: 'ready', prepared: true })
  const booting = insert({ parentId: p.id, prepared: true, prompt: 'never submit' })
  const gone = insert({ parentId: p.id, state: 'question', tmux: 'dr-missing', prepared: true })
  process.env.TMUX_TMPDIR = process.env.DRONER_HOME
  await stop(p.id, p.runId)
  assert.equal(get(booting.id).prompt, '')
  assert.ok(get(booting.id).cancelled && get(gone.id).finished)
  assert.ok(organize(p.id, 'settle').settled)
  const t = insert({ prepared: true, waits: [{ waitId: 'keep' }] })
  const socket = createServer((conn) => conn.once('data', () => conn.end('{"ok":false,"error":"Busy"}\n')))
  await new Promise((resolve) => socket.listen(socketPath(t.id), resolve))
  try {
    await assert.rejects(stop(t.id, t.runId), /Busy/)
    assert.equal(get(t.id).stopping, false)
    assert.equal(get(t.id).waits.length, 1)
  } finally {
    socket.close()
  }
})

test('one child result survives a lost acknowledgement without replay or waking a snooze', async () => {
  const parent = insert({ state: 'working', snoozeUntil: -1 })
  const child = insert({ parentId: parent.id })
  let count = 0
  const socket = createServer((conn) =>
    conn.once('data', (chunk) => {
      const { requestId } = JSON.parse(chunk)
      count++
      record(parent.id, { type: 'accepted', requestId, human: false })
      conn.destroy()
    }),
  )
  await new Promise((resolve) => socket.listen(socketPath(parent.id), resolve))
  try {
    record(child.id, { type: 'ready', result: 'done' })
    record(child.id, { type: 'ready', result: 'late' })
    assert.equal(get(parent.id).outbox.length, 1)
    await deliver(parent.id)
    assert.equal(count, 0)
    record(parent.id, { type: 'ready' })
    await deliver(parent.id)
    assert.equal(count, 1)
    assert.equal(get(parent.id).outbox.length, 0)
    assert.equal(get(parent.id).snoozeUntil, -1)
    record(parent.id, { type: 'ready' })
    await deliver(parent.id)
    assert.equal(count, 1)
  } finally {
    socket.close()
  }
})

test('an event withdrawn during socket connection never reaches Pi', async () => {
  const event = { key: 'pr-green', message: 'checks passed' }
  const t = insert({ state: 'ready', outbox: [event] })
  let sent = false
  const socket = createServer((conn) =>
    conn.once('data', () => {
      sent = true
      conn.end('{"ok":true}\n')
    }),
  )
  await new Promise((resolve) => socket.listen(socketPath(t.id), resolve))
  try {
    const delivery = deliver(t.id)
    update(t.id, { outbox: [] })
    await delivery
    await new Promise((resolve) => socket.close(resolve))
    assert.equal(sent, false)
    assert.ok(!get(t.id).deliveryError)
  } finally {
    if (socket.listening) socket.close()
  }
})

test('cross-thread decisions are scoped to the caller and must still match at approval', async () => {
  const caller = insert({ project: '/one', state: 'ready' })
  const t = insert({ project: '/one', state: 'ready' })
  const sock = createServer()
  await new Promise((resolve) => sock.listen(socketPath(caller.id), resolve))
  const settle = () => call(caller.id, 'thread_organize', { threadId: t.id, action: 'settle' })
  try {
    const first = settle()
    assert.equal(status(get(caller.id)), 'Question')
    assert.throws(() => organize(caller.id, 'snooze', -1), /approval/)
    update(caller.id, (c) => {
      c.approvals[0].decision = 'decline'
    })
    await assert.rejects(first, /confirmation_required/)
    assert.equal(get(t.id).settled, false)
    const stale = settle()
    update(t.id, { runId: 'different' })
    update(caller.id, (c) => {
      c.approvals.at(-1).decision = 'allow'
    })
    await assert.rejects(stale, /changed/)
    assert.equal(get(t.id).settled, false)
    organize(caller.id, 'snooze', -1)
    await assert.rejects(settle(), /confirmation_required/)
    assert.equal(status(get(caller.id)), 'Snoozed')
  } finally {
    sock.close()
  }
})
