import { execFileSync, spawnSync } from 'node:child_process'
import { basename } from 'node:path'
import { cli, home, db, get, update, children, snoozed, status, pending, organize, transaction } from './store.mjs'
import { navigate, open, provision, stop } from './control.mjs'
import { projects, removeCheckout, restoreCheckout } from './workspace.mjs'
import { access, transcript, wait } from './mcp.mjs'
import * as prs from './prs.mjs'

const clean = (s) => String(s).replace(/[\x00-\x1f\x7f]/g, ' ')
const quoted = (s) => "'" + s.replaceAll("'", "'\\''") + "'"
const command = [process.execPath, cli].map(quoted).join(' ')
const time = (ms) =>
  new Date(ms).toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })

const colors = { Question: 33, Failed: 31, Ready: 32, Working: 34, Waiting: 36, Snoozed: 35, Settled: 90 }
const fields = (list) => list.filter(Boolean).map(clean)

// Branch first so the sessionizer finds a thread by it; color adds ANSI to the status for fzf --ansi.
export function label(t, color = false) {
  const parent = t.parentId && get(t.parentId)
  const owner = parent || t
  const wake = snoozed(owner) ? [owner.snoozeUntil > 0 && 'until ' + time(owner.snoozeUntil), t.state] : []
  const state = status(t)
  return [
    ...fields([t.branch, t.title]),
    color ? `\x1b[${colors[state]}m${state}\x1b[0m` : state,
    ...fields([
      ...wake,
      parent && 'child of ' + parent.title,
      t.project ? basename(t.project) : 'No project',
      t.deliveryError || t.reason,
      t.removed && 'Checkout removed',
      ...t.prs.map((p) => '#' + p.number + ' ' + (p.checks || p.state || '')),
    ]),
  ].join(' · ')
}

function fzf(prompt, lines, args = []) {
  const r = spawnSync('fzf', ['--no-multi', '--layout=reverse', '--no-sort', '--prompt', clean(prompt) + ' › ', ...args], {
    input: lines.join('\n'),
    stdio: ['pipe', 'pipe', 'inherit'],
    encoding: 'utf8',
  })
  if (r.error) throw r.error
  if (r.status === 0) return r.stdout.trimEnd()
}
function pick(prompt, choices, describe = (x) => x, options = []) {
  const rows = choices.filter(Boolean)
  const value = fzf(
    prompt,
    rows.map((x, i) => i + '\t' + clean(describe(x))),
    ['--delimiter=\t', '--with-nth=2..', ...options],
  )
  return value && rows[Number(value.split('\t')[0])]
}

export function duration(query, now = Date.now()) {
  const input = query.trim().toLowerCase()
  if (input === 'indefinitely') return -1
  if (!/^(\d+[mhdw])+$/.test(input)) return
  const minutes = [...input.matchAll(/(\d+)([mhdw])/g)].reduce(
    (sum, [, n, unit]) => sum + n * { m: 1, h: 60, d: 1440, w: 10080 }[unit],
    0,
  )
  const until = now + minutes * 60000
  if (minutes > 0 && Number.isFinite(new Date(until).getTime())) return until
}

export function presets(now = Date.now()) {
  const at = (days, hour) => {
    const date = new Date(now)
    date.setDate(date.getDate() + days)
    return date.setHours(hour, 0, 0, 0)
  }
  const seen = new Set()
  return [
    ['1h', 'In 1 hour', duration('1h', now)],
    ['3h', 'In 3 hours', duration('3h', now)],
    ['evening', 'This evening', at(0, 18)],
    ['tomorrow', 'Tomorrow', at(1, 9)],
    ['monday', 'Next week', at(8 - (new Date(now).getDay() || 7), 9)],
  ]
    .sort((a, b) => a[2] - b[2])
    .filter(([, , until]) => {
      const minute = Math.floor(until / 60000)
      if (until <= now || seen.has(minute)) return false
      seen.add(minute)
      return true
    })
}

export function snoozeRows(query) {
  const until = duration(query)
  if (until > 0) return [query.trim() + '\tSnooze for ' + query.trim() + ' · ' + time(until)]
  const rows = presets().map(([key, name, at]) => key + '\t' + name + ' · ' + time(at))
  rows.push('indefinitely\tIndefinitely')
  if (!query) return rows
  return (
    spawnSync('fzf', ['--filter', query, '--delimiter=\t', '--nth=2..'], { input: rows.join('\n'), encoding: 'utf8' })
      .stdout || ''
  )
    .trimEnd()
    .split('\n')
}

async function snooze(t, change = false) {
  if (!change && snoozed(t)) return organize(t.id, 'wake')
  const answer = fzf('Snooze · 3h, 5d, 2h30m', snoozeRows(''), [
    '--disabled',
    '--delimiter=\t',
    '--with-nth=2..',
    '--print-query',
    '--bind',
    'change:reload-sync(' + command + ' snooze-options {q})',
  ])
  if (!answer) return
  const [query, row] = answer.split('\n')
  const key = row?.split('\t')[0]
  const until = duration(query) ?? (key && (duration(key) ?? presets().find((x) => x[0] === key)?.[2]))
  if (!until) return
  organize(t.id, 'snooze', until)
  await navigate(t.id)
}

export async function toggle(id) {
  const settled = transaction(() => {
    db.exec('CREATE TABLE IF NOT EXISTS shortcuts (client TEXT PRIMARY KEY, pressed INTEGER)')
    const client = process.env.TMUX?.split(',')[0] || process.env.DRONER_CLIENT || ''
    const last = db.prepare('SELECT pressed FROM shortcuts WHERE client=?').get(client)
    if (last && Date.now() - last.pressed < 500) return false
    db.prepare('INSERT OR REPLACE INTO shortcuts VALUES (?,?)').run(client, Date.now())
    return organize(id, get(id).settled ? 'reopen' : 'settle').settled
  })
  if (settled) await navigate(id)
}

async function pullRequests(t) {
  const p = pick('Pull requests', [...prs.list(t.id), 'Link a PR'], (p) =>
    typeof p === 'string'
      ? p
      : [p.url, p.title, p.branch, p.head, p.state, p.checks, p.review, p.watch && 'watching', p.refreshedAt]
          .filter(Boolean)
          .join(' · '),
  )
  if (!p) return
  if (typeof p === 'string') {
    const url = fzf('Paste GitHub PR URL', ['Link this PR'], ['--disabled', '--print-query'])?.split('\n')[0]
    if (url) await prs.link(t.id, url)
    return
  }
  const choice = pick('#' + p.number, [
    'Open in browser',
    'Copy URL',
    !t.parentId && 'Unlink',
    !t.parentId && t.target === 'pi' && (p.watch ? 'Unwatch' : 'Watch checks'),
  ])
  if (choice === 'Open in browser') execFileSync(process.platform === 'darwin' ? 'open' : 'xdg-open', [p.url])
  if (choice === 'Copy URL') execFileSync('tmux', ['load-buffer', '-w', '-'], { input: p.url })
  if (choice === 'Unlink') await prs.unlink(t.id, p.url)
  if (choice === 'Watch checks') await prs.watch(t.id, p.url)
  if (choice === 'Unwatch') await prs.unwatch(t.id, p.url)
}

export function previewStop(t) {
  return [t, ...children(t.id).filter((c) => !c.finished)]
    .map(
      (s) =>
        label(s) +
        ' · ' +
        s.waits.length +
        ' waits · ' +
        s.prs.filter((p) => p.watch).length +
        ' watches · ' +
        pending(s).length +
        ' approvals' +
        (s.queued || s.outbox.length ? ' · queued input' : ''),
    )
    .join('\n')
}
const confirm = (action, preview) =>
  pick(action, ['Cancel', action], String, ['--header', preview.split('\n').map(clean).join('\n')]) === action

async function checkout(t) {
  if (t.removed) {
    await restoreCheckout(t)
    update(t.id, { removed: false })
    return
  }
  const preview = await removeCheckout(t, false)
  if (preview.blocked) throw Error(preview.blocked)
  const detail = [
    preview.path,
    'Keep branch ' + preview.branch,
    ...preview.closeSessions.map((name) => 'Close tmux session ' + name + ' and its idle shells'),
    ...preview.unmerged.map((commit) => 'Unpushed · ' + commit),
  ].join('\n')
  if (confirm('Remove checkout', detail)) {
    await removeCheckout(get(t.id), true, preview)
    update(t.id, { removed: true })
    for (const name of preview.closeSessions) {
      try {
        execFileSync('tmux', ['kill-session', '-t', '=' + name + ':'])
      } catch {}
    }
  }
}

function approvals(t) {
  const a = pick('Pending approvals', pending(t), (a) => get(a.target).title + ' · ' + JSON.parse(a.key).name)
  if (!a) return
  const target = get(a.target)
  const { name, args } = JSON.parse(a.key)
  const detail = Object.entries(args).map(([k, v]) => (k === 'attachments' ? v.length + ' attachments' : k + ' · ' + v))
  const details = [t.title + ' → ' + target.title, name, ...detail, args.stop && previewStop(target)]
    .filter(Boolean)
    .join('\n')
  const choice = pick('Allow once?', ['Decline', 'Allow'], String, ['--header', details.split('\n').map(clean).join('\n')])
  if (choice)
    update(t.id, (d) => {
      const p = pending(d).find((p) => p.id === a.id)
      if (p) p.decision = choice.toLowerCase()
    })
}

async function actions(t) {
  const id = t.id
  const child = !!t.parentId
  const action = pick(t.title, [
    !child && (t.settled ? 'Reopen' : 'Settle') + ' · Ctrl+X D',
    !child && !t.settled && (snoozed(t) ? 'Wake' : 'Snooze') + ' · Ctrl+X S',
    !child && snoozed(t) && 'Change snooze time',
    t.project && 'Pull requests · Ctrl+X P',
    !child && 'Pending approvals',
    !child && 'Waits',
    !child && 'Child tasks',
    !child && t.project && 'Project access',
    child && 'Open parent',
    !t.finished && (child ? 'Cancel child' : 'Stop task'),
    (t.cancelled || t.state === 'failed') && !t.prepared && !t.finished && 'Retry setup',
    t.isolation === 'worktree' && (t.settled || t.finished) && (t.removed ? 'Restore checkout' : 'Remove checkout'),
    'Check delivery',
  ])
  if (!action) return
  if (action.endsWith('Ctrl+X D')) return toggle(id)
  if (action.endsWith('Ctrl+X S') || action === 'Change snooze time') return snooze(t, action === 'Change snooze time')
  if (action.endsWith('Ctrl+X P')) return pullRequests(t)
  if (action === 'Pending approvals') return approvals(t)
  if (action === 'Check delivery') {
    const latest = transcript(t)
      .slice(-5)
      .map((m) => m.role + ' · ' + m.text)
    const choice = pick('Delivery', [
      t.deliveryError || t.uncertain || t.lastAccepted || 'No receipt',
      ...latest,
      t.outbox.length && 'Inspect pending result',
      (t.uncertain || t.deliveryError) && 'Acknowledge and keep draft',
    ])
    if (choice === 'Inspect pending result')
      pick(
        'Pending result',
        t.outbox.flatMap((o) => o.message.split('\n')),
      )
    if (choice === 'Acknowledge and keep draft')
      update(id, (d) => {
        if (d.deliveryError && d.outbox.length) d.outbox.shift()
        d.uncertain = null
        d.deliveryError = null
      })
  }
  if (action === 'Project access') {
    const project = pick(
      'Toggle access',
      projects().filter((p) => p !== t.project),
      (p) => (t.grants.includes(p) ? 'Revoke ' : 'Grant ') + p,
    )
    if (project) access(id, project)
  }
  if (action === 'Open parent') return open(t.parentId)
  if (action === 'Child tasks') {
    const item = pick('Child tasks', children(id), (c) => label(c) + ' · ' + c.isolation)
    if (!item) return
    const choice = pick(item.title, [
      'Open',
      !item.finished && 'Cancel child',
      item.finished && item.isolation === 'worktree' && (item.removed ? 'Restore checkout' : 'Remove checkout'),
    ])
    if (choice === 'Open') return open(item.id)
    if (choice === 'Cancel child' && confirm(choice, previewStop(item))) return stop(item.id, item.runId)
    if (choice?.endsWith('checkout')) return checkout(item)
  }
  if (action === 'Waits') {
    const w = pick(
      'Waits',
      t.waits,
      (w) => get(w.threadId).title + ' · ' + (w.outcome?.state || w.outcome?.reason || 'Pending'),
    )
    if (!w) return
    const choice = pick('Wait', ['Check result', !w.outcome && 'Cancel wait'])
    if (choice === 'Cancel wait') wait(id, { action: 'cancel', waitId: w.waitId })
    if (choice === 'Check result') pick('Result', [JSON.stringify(wait(id, { action: 'status', waitId: w.waitId }))])
  }
  if ((action === 'Stop task' || action === 'Cancel child') && confirm(action, previewStop(t))) return stop(id, t.runId)
  if (action.endsWith('checkout')) return checkout(t)
  if (action === 'Retry setup') {
    update(id, { state: 'working', reason: 'Retrying setup', cancelled: false })
    await provision(id)
    return open(id)
  }
}

export function popup(kind, id) {
  get(id)
  const cmd = command + ' picker ' + quoted(kind) + ' ' + quoted(id)
  execFileSync('tmux', ['display-popup', '-E', '-w', '85%', '-h', '65%', '-e', 'DRONER_HOME=' + home, cmd], {
    stdio: 'inherit',
  })
}

export function history(t) {
  if (process.stdin.isTTY) return picker('history', t.id)
  if (process.env.TMUX) return popup('history', t.id)
  console.log(label(t), transcript(t))
}

export async function picker(kind, id) {
  const t = get(id)
  try {
    if (kind === 'snooze') await snooze(t)
    if (kind === 'prs') await pullRequests(t)
    if (kind === 'actions') await actions(t)
    if (kind === 'history') {
      const action = pick(
        'Read only · ' + label(t),
        ['Actions · Ctrl+X A', ...transcript(t).flatMap((m) => m.text.split('\n'))],
        String,
        ['--bind', 'ctrl-x:rebind(a),start:unbind(a),a:first+accept'],
      )
      if (action === 'Actions · Ctrl+X A') await actions(t)
    }
  } catch (error) {
    pick('Droner', [error.message])
  }
}
