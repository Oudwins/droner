import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { get, update, transaction, children, visiblePRs } from './store.mjs'

const run = promisify(execFile)
const VIEW = 'number,title,state,url,headRefName,headRefOid,reviewDecision,mergeable,statusCheckRollup'
const PAGE = 50
const LOG_LINES = 200
const FAILED = ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']

async function gh(args) {
  const { stdout } = await run('gh', args, { maxBuffer: 64 << 20, timeout: 30000 })
  return stdout
}

function parse(url) {
  const m = String(url || '')
    .trim()
    .match(/^https:\/\/([^/\s]+)\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#]\S*)?$/)
  if (!m) throw Error('Expected a full pull request URL')
  const [, host, owner, name, number] = m
  return {
    url: `https://${host}/${owner}/${name}/pull/${number}`,
    repo: `${owner}/${name}`,
    owner,
    name,
    number: +number,
    host,
  }
}

const same = (a, b) => a.toLowerCase() === b.toLowerCase()
const find = (prs, url) => prs.find((p) => same(p.url, url))

function owner(id) {
  const t = get(id)
  return { t, owner: t.parentId ? get(t.parentId) : t }
}

function checkList(rollup = []) {
  return rollup.map((c) => {
    const job = c.detailsUrl?.match(/\/actions\/runs\/\d+\/job\/(\d+)/)?.[1]
    const result = c.conclusion || c.state || ''
    const done = c.__typename === 'StatusContext' ? !['PENDING', 'EXPECTED'].includes(c.state) : c.status === 'COMPLETED'
    return {
      id: job || c.name || c.context,
      name: c.name || c.context,
      workflow: c.workflowName || null,
      state: !done ? 'pending' : FAILED.includes(result) ? 'failed' : 'passed',
      url: c.detailsUrl || c.targetUrl || null,
    }
  })
}

function summarize(view) {
  const checks = checkList(view.statusCheckRollup)
  const state = checks.some((c) => c.state === 'failed')
    ? 'failed'
    : checks.some((c) => c.state === 'pending')
      ? 'pending'
      : checks.length
        ? 'passed'
        : 'none'
  return {
    number: view.number,
    title: view.title,
    state: view.state.toLowerCase(),
    branch: view.headRefName,
    head: view.headRefOid,
    checks: state,
    passed: checks.filter((c) => c.state === 'passed').length,
    total: checks.length,
    failedChecks: checks.filter((c) => c.state === 'failed').map((c) => c.name),
    review: (view.reviewDecision || 'none').toLowerCase(),
    conflict: view.mergeable === 'CONFLICTING',
  }
}

async function fetchPR(url) {
  try {
    return { ...summarize(JSON.parse(await gh(['pr', 'view', url, '--json', VIEW]))), refreshedAt: Date.now(), error: null }
  } catch (err) {
    return {
      error:
        String(err.stderr || err.message)
          .trim()
          .split('\n')[0] || 'unavailable',
    }
  }
}

// Each significant condition is keyed by head so a fresh push re-arms it and duplicates collapse.
function events(pr) {
  const at = `${pr.url}|`,
    sha = pr.head?.slice(0, 7)
  if (pr.state === 'merged' || pr.state === 'closed')
    return [{ key: at + pr.state, message: `PR ${pr.url} (#${pr.number} ${pr.title}) was ${pr.state}.`, done: true }]
  const list = []
  if (pr.checks === 'failed')
    list.push({
      key: `${at}checks-failed|${pr.head}`,
      message: `PR ${pr.url} (#${pr.number}): checks failed on ${sha}: ${pr.failedChecks.join(', ')}.`,
    })
  if (pr.checks === 'passed')
    list.push({
      key: `${at}checks-passed|${pr.head}`,
      message: `PR ${pr.url} (#${pr.number}): all ${pr.total} checks passed on ${sha}.`,
      done: pr.until === 'checks',
    })
  if (pr.review === 'changes_requested')
    list.push({
      key: `${at}changes-requested|${pr.head}`,
      message: `PR ${pr.url} (#${pr.number}): changes requested on ${sha}.`,
    })
  if (pr.conflict)
    list.push({ key: `${at}conflict|${pr.head}`, message: `PR ${pr.url} (#${pr.number}) has merge conflicts on ${sha}.` })
  return list
}

const forget = (t, url) => {
  t.outbox = (t.outbox || []).filter((o) => !o.url || !same(o.url, url))
}

function attach(d, ref, fresh, sourceId) {
  let p = find(d.prs, ref.url)
  if (!p) {
    p = {
      url: ref.url,
      repo: ref.repo,
      number: ref.number,
      title: null,
      state: 'unknown',
      checks: 'unknown',
      review: 'unknown',
      watch: false,
      ...(sourceId && { sourceId }),
    }
    d.prs.push(p)
  }
  return Object.assign(p, fresh)
}

export async function link(id, url) {
  const ref = parse(url)
  const { t, owner: o } = owner(id)
  if (o.isolation === 'scratch') throw Error('unsupported: scratch threads have no PR tools')
  if (find(o.prs, ref.url)) return find(o.prs, ref.url)
  const fresh = await fetchPR(ref.url)
  return find(
    update(o.id, (d) => {
      if (!find(d.prs, ref.url)) attach(d, ref, fresh, t.id !== o.id && t.id)
    }).prs,
    ref.url,
  )
}

export async function unlink(id, url) {
  const ref = parse(url)
  const t = get(id)
  if (t.parentId) throw Error('forbidden: unlink belongs to the parent thread')
  return transaction(() => {
    const removed = find(get(id).prs, ref.url) || null
    update(id, (d) => {
      d.prs = d.prs.filter((p) => !same(p.url, ref.url))
      forget(d, ref.url)
    })
    for (const c of children(id)) {
      if (c.prUrls?.some((u) => same(u, ref.url)))
        update(c.id, (d) => {
          d.prUrls = d.prUrls.filter((u) => !same(u, ref.url))
        })
    }
    return removed && { ...removed, watch: false }
  })
}

export async function watch(id, url, until = 'checks') {
  if (!['checks', 'closed'].includes(until)) throw Error('until must be checks or closed')
  const ref = parse(url)
  const t = get(id)
  if (t.parentId || t.target !== 'pi' || t.isolation === 'scratch')
    throw Error('forbidden: only a top-level Pi project thread can watch')
  const fresh = await fetchPR(ref.url)
  let satisfied = false
  const pr = find(
    update(id, (d) => {
      forget(d, ref.url)
      const p = attach(d, ref, fresh)
      p.until = until
      const now = events(p)
      satisfied = now.some((e) => e.done)
      // The caller sees the current state in the return value, so only later changes are queued.
      p.seen = now.map((e) => e.key)
      p.watch = !satisfied
    }).prs,
    ref.url,
  )
  return satisfied ? { ...pr, satisfied } : pr
}

export async function unwatch(id, url) {
  const ref = parse(url)
  if (get(id).parentId) throw Error('forbidden: watches belong to the parent thread')
  const t = update(id, (d) => {
    const p = find(d.prs, ref.url)
    if (!p) throw Error('PR is not linked')
    p.watch = false
    delete p.until
    forget(d, ref.url)
  })
  return find(t.prs, ref.url)
}

export function list(id) {
  return visiblePRs(get(id))
}

function allowed(id, url) {
  const ref = parse(url)
  const pr = find(list(id), ref.url)
  if (!pr) throw Error('forbidden: PR is not linked to this thread')
  return { ...ref, url: pr.url }
}

export async function refresh(id) {
  const prs = get(id).prs
  const fresh = await Promise.all(prs.map((p) => fetchPR(p.url)))
  return update(id, (d) => {
    prs.forEach((old, i) => {
      const p = find(d.prs, old.url)
      if (!p) return
      Object.assign(p, fresh[i])
      if (!p.watch || fresh[i].error) return
      const current = events(p)
      // A push or a rerun can supersede queued results before Pi is ready.
      d.outbox = d.outbox.filter((o) => {
        if (o.url !== p.url || current.some((e) => e.key === o.key)) return true
        p.seen = p.seen.filter((key) => key !== o.key)
        return false
      })
      for (const e of current) {
        if (e.done && p.state !== 'open') p.watch = false
        if (p.seen?.includes(e.key)) continue
        p.seen = [...(p.seen || []), e.key]
        if (!d.outbox.some((o) => o.key === e.key))
          d.outbox.push({ key: e.key, message: e.message, url: p.url, finishWatch: e.done })
      }
    })
  }).prs
}

const clip = (s) => (s && s.length > 4000 ? s.slice(0, 4000) + '…' : s || '')

export async function read(id, { url, sections = ['checks', 'reviews', 'comments'], cursor } = {}) {
  const ref = allowed(id, url)
  const view = JSON.parse(await gh(['pr', 'view', ref.url, '--json', VIEW + ',reviews,comments']))
  const out = { url: ref.url, ...summarize(view) }
  delete out.failedChecks
  if (sections.includes('checks')) out.checkRuns = checkList(view.statusCheckRollup)
  const items = []
  if (sections.includes('reviews')) {
    for (const r of view.reviews || [])
      items.push({
        type: 'review',
        author: r.author?.login,
        state: r.state.toLowerCase(),
        body: clip(r.body),
        at: r.submittedAt,
      })
  }
  if (sections.includes('comments')) {
    for (const c of view.comments || [])
      items.push({ type: 'comment', author: c.author?.login, body: clip(c.body), at: c.createdAt })
    const query = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
      reviewThreads(first:100){nodes{isResolved isOutdated path line comments(first:50){nodes{author{login} body createdAt}}}}}}}`
    const data = JSON.parse(
      await gh([
        'api',
        'graphql',
        '--hostname',
        ref.host,
        '-f',
        `query=${query}`,
        '-F',
        `owner=${ref.owner}`,
        '-F',
        `name=${ref.name}`,
        '-F',
        `number=${ref.number}`,
      ]),
    )
    for (const th of data.data.repository.pullRequest.reviewThreads.nodes) {
      if (th.isResolved) continue
      const [first, ...rest] = th.comments.nodes
      items.push({
        type: 'thread',
        path: th.path,
        line: th.line,
        outdated: th.isOutdated,
        author: first?.author?.login,
        body: clip(first?.body),
        at: first?.createdAt,
        replies: rest.map((c) => ({ author: c.author?.login, body: clip(c.body), at: c.createdAt })),
      })
    }
  }
  items.sort((a, b) => String(a.at).localeCompare(String(b.at)))
  const start = +(cursor || 0)
  out.items = items.slice(start, start + PAGE)
  out.nextCursor = start + PAGE < items.length ? start + PAGE : null
  return out
}

// Pages run backwards from the end of the failed steps, where the error usually is.
export async function logs(id, { url, checkId, head, cursor } = {}) {
  const ref = allowed(id, url)
  const view = JSON.parse(await gh(['pr', 'view', ref.url, '--json', VIEW]))
  if (head && head !== view.headRefOid)
    return { url: ref.url, error: 'revision_mismatch', head, currentHead: view.headRefOid }
  const check = checkList(view.statusCheckRollup).find((c) => c.id === String(checkId))
  if (!check) return { url: ref.url, error: 'check_not_found', checkId, currentHead: view.headRefOid }
  if (!/^\d+$/.test(check.id))
    return { url: ref.url, error: 'unsupported', reason: 'Only GitHub Actions jobs have logs', detailsUrl: check.url }
  const repo = ['-R', `${ref.host}/${ref.repo}`]
  let text = await gh(['run', 'view', '--job', check.id, '--log-failed', ...repo])
  if (!text.trim()) text = await gh(['run', 'view', '--job', check.id, '--log', ...repo])
  const rows = text
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('\t'))
  const end = cursor ? +cursor : rows.length
  const start = Math.max(0, end - LOG_LINES)
  return {
    url: ref.url,
    head: view.headRefOid,
    check: check.name,
    state: check.state,
    step: rows.find((r) => r.length > 2)?.[1] || null,
    excerpt: rows
      .slice(start, end)
      .map((r) => r.slice(2).join('\t').slice(0, 500))
      .join('\n'),
    nextCursor: start > 0 ? start : null,
  }
}
