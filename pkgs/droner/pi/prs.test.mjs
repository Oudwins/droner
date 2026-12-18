import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'droner-prs-'))
process.env.DRONER_HOME = join(dir, 'home')
process.env.FAKE_GH = join(dir, 'gh.json')
process.env.PATH = `${join(dir, 'bin')}:${process.env.PATH}`

// Fake gh answers only from the fixture file and records every call.
const fake = `#!${process.execPath}
const fs = require('fs')
const args = process.argv.slice(2), s = JSON.parse(fs.readFileSync(process.env.FAKE_GH, 'utf8'))
fs.appendFileSync(process.env.FAKE_GH + '.calls', JSON.stringify(args) + '\\n')
const out = v => process.stdout.write(typeof v === 'string' ? v : JSON.stringify(v))
if (args[0] === 'pr' && args[1] === 'view') {
  const pr = s.prs[args[2]]
  if (!pr) { process.stderr.write('no pull requests found'); process.exit(1) }
  out(pr)
} else if (args[0] === 'api') out({ data: { repository: { pullRequest: { reviewThreads: { nodes: s.threads || [] } } } } })
else if (args[0] === 'run') out(s.logs[args[args.indexOf('--job') + 1] + (args.includes('--log-failed') ? ':failed' : '')] || '')
else process.exit(2)
`
mkdirSync(join(dir, 'bin'))
writeFileSync(join(dir, 'bin', 'gh'), fake, { mode: 0o755 })

const A = 'https://github.com/acme/billing/pull/184'
const B = 'https://github.com/acme/billing/pull/185'
const check = (name, status, conclusion, job) => ({
  __typename: 'CheckRun',
  name,
  status,
  conclusion,
  detailsUrl: `https://github.com/acme/billing/actions/runs/9/job/${job}`,
})
const pr = (url, extra = {}) => ({
  number: +url.split('/').pop(),
  title: 'Fix ' + url.split('/').pop(),
  state: 'OPEN',
  url,
  headRefName: 'fix',
  headRefOid: 'aaaaaaa111',
  reviewDecision: '',
  mergeable: 'MERGEABLE',
  statusCheckRollup: [check('lint', 'IN_PROGRESS', '', 1)],
  reviews: [],
  comments: [],
  ...extra,
})
let gh
const setGh = (patch) => {
  gh = { ...gh, ...patch }
  writeFileSync(process.env.FAKE_GH, JSON.stringify(gh))
}
const calls = () =>
  readFileSync(process.env.FAKE_GH + '.calls', 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))

let store, prs, parent, child, other, scratch
before(async () => {
  setGh({ prs: { [A]: pr(A), [B]: pr(B) }, logs: {} })
  store = await import('./store.mjs')
  prs = await import('./prs.mjs')
  parent = store.insert({ title: 'parent', isolation: 'worktree', state: 'ready' })
  child = store.insert({ title: 'child', parentId: parent.id, isolation: 'shared' })
  other = store.insert({ title: 'other', parentId: parent.id, isolation: 'shared' })
  scratch = store.insert({ title: 'scratch', isolation: 'scratch' })
})
after(() => {
  store.db.close()
  rmSync(dir, { recursive: true, force: true })
})

test('link persists on the owner, dedupes and attributes child reports', async () => {
  const linked = await prs.link(parent.id, A + '/files')
  assert.equal(linked.url, A)
  assert.equal(linked.number, 184)
  assert.equal(linked.checks, 'pending')
  assert.equal(linked.watch, false)
  assert.equal((await prs.link(parent.id, A)).url, A)
  assert.equal(store.get(parent.id).prs.length, 1)

  const reported = await prs.link(child.id, B)
  assert.equal(reported.sourceId, child.id)
  assert.deepEqual(store.get(child.id).prs, [])
  assert.deepEqual(
    store.get(parent.id).prs.map((p) => p.url),
    [A, B],
  )
  await assert.rejects(prs.link(scratch.id, A), /unsupported/)
  await assert.rejects(prs.link(parent.id, 'acme/billing#1'), /full pull request URL/)
})

test('children only see and read their own PRs and explicit grants', async () => {
  assert.deepEqual(
    prs.list(child.id).map((p) => p.url),
    [B],
  )
  assert.deepEqual(prs.list(other.id), [])
  await assert.rejects(prs.read(other.id, { url: B }), /forbidden/)
  await assert.rejects(prs.logs(child.id, { url: A, checkId: '1' }), /forbidden/)
  store.update(other.id, { prUrls: [A] })
  assert.deepEqual(
    prs.list(other.id).map((p) => p.url),
    [A],
  )
  assert.equal((await prs.read(other.id, { url: A })).number, 184)
  await assert.rejects(prs.unlink(child.id, B), /forbidden/)
  await assert.rejects(prs.watch(child.id, B), /forbidden/)
  await assert.rejects(prs.unwatch(child.id, B), /forbidden/)
})

test('read returns checks, reviews, unresolved threads and a cursor', async () => {
  setGh({
    prs: {
      ...gh.prs,
      [A]: pr(A, {
        reviews: [{ author: { login: 'r' }, state: 'CHANGES_REQUESTED', body: 'nope', submittedAt: '2026-01-01T00:00:00Z' }],
        comments: Array.from({ length: 60 }, (_, i) => ({
          author: { login: 'c' },
          body: 'c' + i,
          createdAt: `2026-01-02T00:00:${String(i).padStart(2, '0')}Z`,
        })),
      }),
    },
    threads: [
      { isResolved: true, path: 'a.js', line: 1, comments: { nodes: [{ author: { login: 'x' }, body: 'old' }] } },
      {
        isResolved: false,
        isOutdated: false,
        path: 'b.js',
        line: 2,
        comments: {
          nodes: [
            { author: { login: 'y' }, body: 'fix', createdAt: '2026-01-03T00:00:00Z' },
            { author: { login: 'z' }, body: 'ok', createdAt: '2026-01-03T00:01:00Z' },
          ],
        },
      },
    ],
  })
  const first = await prs.read(parent.id, { url: A })
  assert.equal(first.head, 'aaaaaaa111')
  assert.equal(first.checkRuns[0].id, '1')
  assert.equal(first.items[0].type, 'review')
  assert.equal(first.items.length, 50)
  assert.equal(first.nextCursor, 50)
  const rest = await prs.read(parent.id, { url: A, cursor: first.nextCursor })
  assert.equal(rest.items.length, 12)
  assert.deepEqual(rest.items.at(-1), {
    type: 'thread',
    path: 'b.js',
    line: 2,
    outdated: false,
    author: 'y',
    body: 'fix',
    at: '2026-01-03T00:00:00Z',
    replies: [{ author: 'z', body: 'ok', at: '2026-01-03T00:01:00Z' }],
  })
  assert.equal(rest.nextCursor, null)
  const checksOnly = await prs.read(parent.id, { url: A, sections: ['checks'] })
  assert.deepEqual(checksOnly.items, [])
  assert.equal(calls().at(-1)[0], 'pr')
})

test('logs return a bounded failed-step excerpt and reject stale heads', async () => {
  setGh({
    prs: { ...gh.prs, [A]: pr(A, { statusCheckRollup: [check('unit', 'COMPLETED', 'FAILURE', 77)] }) },
    logs: {
      '77:failed': Array.from({ length: 250 }, (_, i) => `unit\tRun tests\t2026-01-01T00:00:00Z line ${i}`).join('\n'),
    },
  })
  assert.deepEqual(await prs.logs(parent.id, { url: A, checkId: '77', head: 'old' }), {
    url: A,
    error: 'revision_mismatch',
    head: 'old',
    currentHead: 'aaaaaaa111',
  })
  const page = await prs.logs(parent.id, { url: A, checkId: '77', head: 'aaaaaaa111' })
  assert.equal(page.step, 'Run tests')
  assert.equal(page.excerpt.split('\n').length, 200)
  assert.match(page.excerpt, /line 249$/)
  assert.equal(page.nextCursor, 50)
  const older = await prs.logs(parent.id, { url: A, checkId: '77', cursor: page.nextCursor })
  assert.match(older.excerpt, /^2026-01-01T00:00:00Z line 0\n/)
  assert.equal(older.nextCursor, null)
  assert.equal((await prs.logs(parent.id, { url: A, checkId: 'nope' })).error, 'check_not_found')
})

test('watch queues each significant event once and unwatch or unlink cancels', async () => {
  setGh({ prs: { [A]: pr(A), [B]: pr(B) } })
  const watched = await prs.watch(parent.id, A)
  assert.equal(watched.watch, true)
  assert.equal(watched.until, 'checks')
  await prs.refresh(parent.id)
  assert.deepEqual(store.get(parent.id).outbox, [])

  setGh({
    prs: {
      ...gh.prs,
      [A]: pr(A, { statusCheckRollup: [check('lint', 'COMPLETED', 'FAILURE', 1)], reviewDecision: 'CHANGES_REQUESTED' }),
    },
  })
  await prs.refresh(parent.id)
  await prs.refresh(parent.id)
  let outbox = store.get(parent.id).outbox
  assert.deepEqual(
    outbox.map((o) => o.key),
    [`${A}|checks-failed|aaaaaaa111`, `${A}|changes-requested|aaaaaaa111`],
  )
  assert.ok(outbox.every((o) => o.url === A && typeof o.message === 'string'))
  assert.match(outbox[0].message, /lint/)

  // Only the current head's green checks can finish a watch, and only on delivery.
  setGh({
    prs: {
      ...gh.prs,
      [A]: pr(A, { headRefOid: 'bbbbbbb222', statusCheckRollup: [check('lint', 'COMPLETED', 'SUCCESS', 2)] }),
    },
  })
  const after = await prs.refresh(parent.id)
  outbox = store.get(parent.id).outbox
  assert.equal(outbox.at(-1).key, `${A}|checks-passed|bbbbbbb222`)
  assert.equal(after.find((p) => p.url === A).watch, true)
  await prs.refresh(parent.id)
  assert.equal(store.get(parent.id).outbox.length, 1)
  setGh({ prs: { ...gh.prs, [A]: pr(A, { headRefOid: 'newhead' }) } })
  await prs.refresh(parent.id)
  assert.deepEqual(store.get(parent.id).outbox, [])
  assert.equal(store.get(parent.id).prs.find((p) => p.url === A).watch, true)

  const green = pr(A, { headRefOid: 'bbbbbbb222', statusCheckRollup: [check('lint', 'COMPLETED', 'SUCCESS', 2)] })
  setGh({ prs: { ...gh.prs, [A]: green } })
  await prs.refresh(parent.id)
  assert.equal(store.get(parent.id).outbox[0].key, `${A}|checks-passed|bbbbbbb222`)
  setGh({ prs: { ...gh.prs, [A]: { ...green, statusCheckRollup: [check('lint', 'COMPLETED', 'FAILURE', 3)] } } })
  await prs.refresh(parent.id)
  assert.deepEqual(
    store.get(parent.id).outbox.map((o) => o.key),
    [`${A}|checks-failed|bbbbbbb222`],
  )
  assert.equal(store.get(parent.id).prs.find((p) => p.url === A).watch, true)

  // Unwatched PRs still refresh status but never queue events.
  setGh({ prs: { ...gh.prs, [B]: pr(B, { state: 'MERGED' }) } })
  await prs.refresh(parent.id)
  assert.equal(store.get(parent.id).prs.find((p) => p.url === B).state, 'merged')
  assert.equal(store.get(parent.id).outbox.length, 1)

  const unwatched = await prs.unwatch(parent.id, A)
  assert.equal(unwatched.watch, false)
  assert.deepEqual(store.get(parent.id).outbox, [])
})

test('watch reports an already satisfied condition without queueing it', async () => {
  const done = await prs.watch(parent.id, B, 'closed')
  assert.equal(done.satisfied, true)
  assert.equal(done.watch, false)
  await prs.refresh(parent.id)
  assert.deepEqual(store.get(parent.id).outbox, [])
})

test('closed mode keeps watching after green checks and fires on merge', async () => {
  setGh({
    prs: { ...gh.prs, [A]: pr(A, { headRefOid: 'ccc', statusCheckRollup: [check('lint', 'COMPLETED', 'SUCCESS', 3)] }) },
  })
  assert.equal((await prs.watch(parent.id, A, 'closed')).watch, true)
  setGh({ prs: { ...gh.prs, [A]: pr(A, { state: 'CLOSED' }) } })
  await prs.refresh(parent.id)
  const t = store.get(parent.id)
  assert.deepEqual(
    t.outbox.map((o) => o.key),
    [`${A}|closed`],
  )
  assert.equal(t.prs.find((p) => p.url === A).watch, false)
})

test('refresh failures keep the last known status and mark the error', async () => {
  const beforeTime = store.get(parent.id).prs.find((p) => p.url === A).refreshedAt
  setGh({ prs: { [B]: gh.prs[B] } })
  const rows = await prs.refresh(parent.id)
  const row = rows.find((p) => p.url === A)
  assert.equal(row.state, 'closed')
  assert.equal(row.refreshedAt, beforeTime)
  assert.match(row.error, /no pull requests found/)
})

test('unlink removes the link, its queued events and child grants', async () => {
  setGh({ prs: { [A]: pr(A), [B]: pr(B) } })
  await prs.watch(parent.id, A)
  setGh({ prs: { ...gh.prs, [A]: pr(A, { mergeable: 'CONFLICTING' }) } })
  await prs.refresh(parent.id)
  assert.equal(store.get(parent.id).outbox.length, 1)
  store.update(parent.id, (t) => {
    t.outbox.push({ key: 'child-x', message: 'child done' })
  })

  const removed = await prs.unlink(parent.id, A)
  assert.equal(removed.url, A)
  assert.equal(removed.watch, false)
  const t = store.get(parent.id)
  assert.deepEqual(
    t.prs.map((p) => p.url),
    [B],
  )
  assert.deepEqual(
    t.outbox.map((o) => o.key),
    ['child-x'],
  )
  assert.deepEqual(store.get(other.id).prUrls, [])
  await assert.rejects(prs.read(other.id, { url: A }), /forbidden/)
  await assert.rejects(prs.read(parent.id, { url: A }), /forbidden/)
  assert.equal(await prs.unlink(parent.id, A), null)

  setGh({ prs: { ...gh.prs, [A]: pr(A, { state: 'MERGED' }) } })
  await prs.refresh(parent.id)
  assert.deepEqual(
    store.get(parent.id).outbox.map((o) => o.key),
    ['child-x'],
  )
  assert.ok(
    calls().every(
      (args) =>
        ['pr', 'api', 'run'].includes(args[0]) &&
        !['create', 'edit', 'merge', 'close', 'comment', 'review'].includes(args[1]),
    ),
  )
})
