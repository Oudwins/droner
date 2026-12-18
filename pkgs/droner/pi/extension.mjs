import { createServer } from 'node:net'
import { execFile } from 'node:child_process'
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { cli, ellieEnv, get, update, record, view, uid, transaction } from './store.mjs'

const RECEIPT_MS = 20000
const CHORD_MS = 1500

// Legacy bytes, kitty CSI-u and xterm modifyOtherKeys. Ghostty's ⌘Enter reaches Pi as CSI 13;9u
// (tmux send-keys -H) or CSI 27;9;13~.
export function parseKey(data) {
  if (data.length === 1) {
    const c = data.charCodeAt(0)
    if (c === 13) return { key: 'enter', mods: 0 }
    if (c === 0x18) return { key: 'x', mods: 4 }
    return { key: data.toLowerCase(), mods: 0 }
  }
  let m = /^\x1b\[(\d+)(?::\d*)*(?:;(\d+)(?::(\d))?)?u$/.exec(data)
  if (m) return csi(+m[1], m[2], m[3])
  m = /^\x1b\[27;(\d+);(\d+)~$/.exec(data)
  if (m) return csi(+m[2], m[1])
  return null
}

function csi(code, mods = '1', event) {
  return {
    key: code === 13 ? 'enter' : String.fromCharCode(code).toLowerCase(),
    mods: (+mods - 1) & ~(64 | 128),
    release: event === '3',
  }
}

const isSuperEnter = (k) => k?.key === 'enter' && k.mods === 8
const isCtrlX = (k) => k?.key === 'x' && k.mods === 4
const textOf = (content) =>
  typeof content === 'string'
    ? content
    : (content || [])
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('\n')
const uncertain = { ok: false, error: 'Delivery uncertain' }

export default function droner(pi) {
  const id = process.env.DRONER_ID
  if (!id) return
  const socketFile = process.env.DRONER_SOCKET

  pi.registerMcpServer('droner', {
    command: process.execPath,
    args: [cli, 'mcp', id],
    env: {
      ...ellieEnv(),
      ...Object.fromEntries(
        ['DRONER_ID', 'DRONER_HOME', 'DRONER_CLI', 'DRONER_SOCKET']
          .filter((k) => process.env[k])
          .map((k) => [k, process.env[k]]),
      ),
    },
    description: 'Droner: launch, read and organize threads and their linked pull requests',
    timeout: 150,
    exposure: 'deferred',
    toolExposure: {
      delegate_task: 'direct',
      thread_launch: 'direct',
      thread_organize: 'direct',
      thread_read: 'direct',
      link_pull_request: 'direct',
    },
  })

  let ctx
  let tui
  let server
  let poll
  let runId = null
  let nextRunId = null
  let lastAssistant = null
  let chordAt = 0
  let toggleAt = 0
  let widgetLines = []
  let shownKey = ''
  let promptKind
  let answering = false
  let syncing = false
  let nextRefresh = Date.now() + 60000
  const open = []
  const cache = new Map()

  const safe = (fn, fallback) => {
    try {
      return fn()
    } catch (error) {
      ctx?.ui.notify(`Droner: ${error.message}`, 'error')
      return fallback
    }
  }
  const run = (...args) =>
    new Promise((resolve) =>
      execFile(process.execPath, [cli, ...args, id], { env: process.env }, (error, _out, stderr) =>
        resolve(error ? stderr.trim() || error.message : null),
      ),
    )

  // Input hooks can still reject a draft. Require a receipt for this submission
  // or a matching message_start. Pi's queue flag is shared by all senders.
  function expect(source, text) {
    let resolve
    const promise = new Promise((r) => {
      resolve = r
    })
    const r = { source, text: text.trim(), seen: false, steer: false }
    r.done = (result) => {
      const i = open.indexOf(r)
      if (i < 0) return
      open.splice(i, 1)
      clearTimeout(r.timer)
      resolve(result)
    }
    r.timer = setTimeout(() => r.done(uncertain), RECEIPT_MS)
    open.push(r)
    return { r, promise }
  }

  function startedRun(message) {
    const text = textOf(message.content).trim()
    const r = open[0]
    if (r?.seen && r.submitting !== 'prompt') r.done(open.length === 1 && r.text === text ? { ok: true, runId } : uncertain)
  }

  function markQueued(r) {
    safe(() => update(id, { queued: true }))
    // Pi owns the draft while queued. It can outlast the normal receipt timeout.
    if (r.source === 'interactive') clearTimeout(r.timer)
  }

  function accepted(result, extra) {
    safe(() => record(id, { type: 'accepted', runId: result.runId || undefined, ...extra }))
    return { ok: true, messageId: extra.requestId || uid(), runId: result.runId }
  }

  async function socketSend(req) {
    const t = get(id)
    if (t.removed) return { ok: false, error: 'restore_required' }
    if (t.finished || t.settled || t.stopping) return { ok: false, error: 'Thread is read-only' }
    if (open.length || ctx.hasPendingMessages()) return { ok: false, error: 'Busy' }
    if (!req.message?.trim()) return { ok: false, error: 'Empty message' }
    if (req.outboxKey && (!ctx.isIdle() || promptKind || t.outbox[0]?.key !== req.outboxKey))
      return { ok: false, error: 'Busy' }
    if (req.runId && (ctx.isIdle() || req.runId !== runId)) return { ok: false, error: 'Stale run' }
    const content = [{ type: 'text', text: req.message }]
    for (const a of req.attachments || [])
      if (a.type === 'image') content.push({ type: 'image', mimeType: a.mimeType, data: a.data })
    const extra = { requestId: req.requestId, human: req.human === true }
    const { promise } = expect('extension', req.message)
    pi.sendUserMessage(content, { deliverAs: 'steer' })
    return promise.then((result) => (result.ok ? accepted(result, extra) : result))
  }

  function handle(req) {
    if (req.op === 'interrupt') {
      if (ctx.isIdle() || !runId) return { ok: false, error: 'Not running' }
      if (req.runId && req.runId !== runId) return { ok: false, error: 'Stale run' }
      const stopped = runId
      // Pi synchronously prepends undelivered steering to the editor when aborting.
      const draft = ctx.ui.getEditorText()
      ctx.abort()
      if (req.stop && ctx.ui.getEditorText() !== draft) ctx.ui.setEditorText(draft)
      return { ok: true, runId: stopped }
    }
    if (req.op !== 'send') return { ok: false, error: 'Unknown op' }
    if (!req.requestId) return { ok: false, error: 'Missing requestId' }
    // A repeated requestId gets the original receipt and never resends.
    if (cache.has(req.requestId)) return cache.get(req.requestId)
    const entry = socketSend(req).catch((error) => ({ ok: false, error: error.message }))
    entry.then((value) => {
      if (!value.ok && value !== uncertain) cache.delete(req.requestId)
    })
    cache.set(req.requestId, entry)
    return entry
  }

  function listen() {
    if (!socketFile || server) return
    mkdirSync(dirname(socketFile), { recursive: true, mode: 0o700 })
    try {
      if (lstatSync(socketFile).isSocket()) unlinkSync(socketFile)
    } catch {}
    server = createServer((socket) => {
      let buffer = ''
      socket.setEncoding('utf8')
      socket.on('error', () => {})
      socket.on('data', async (chunk) => {
        buffer += chunk
        if (buffer.length > 64 * 1024 * 1024) return socket.destroy()
        const end = buffer.indexOf('\n')
        if (end < 0) return
        socket.removeAllListeners('data')
        let reply
        try {
          reply = await handle(JSON.parse(buffer.slice(0, end)))
        } catch (error) {
          reply = { ok: false, error: error.message }
        }
        if (!socket.destroyed) socket.end(JSON.stringify(reply) + '\n')
      })
    })
    server.on('error', (error) => ctx?.ui.notify(`Droner socket: ${error.message}`, 'error'))
    server.on('listening', () => chmodSync(socketFile, 0o600))
    const mask = process.umask(0o177)
    try {
      server.listen(socketFile)
    } finally {
      process.umask(mask)
    }
  }

  function refresh() {
    const v = safe(() => view(id))
    if (!v || !ctx) return
    if (!v.thread.parentId && !v.thread.settled && !syncing) {
      const due = v.prs.length && Date.now() >= nextRefresh
      const ready = v.thread.outbox.length && ctx.isIdle() && !v.thread.deliveryError && !promptKind && !open.length
      if (due || ready) {
        if (due) nextRefresh = Date.now() + 60000
        syncing = true
        run(due ? 'prs' : 'deliver').finally(() => {
          syncing = false
        })
      }
    }
    const names = Object.fromEntries(v.children.map((c) => [c.id, c.title]))
    const show = (x) =>
      x == null || x === '' ? 'unavailable' : typeof x === 'object' ? (x.summary ?? x.state ?? JSON.stringify(x)) : String(x)
    const lines = v.prs.map((pr) => {
      const at = pr.refreshedAt
      const stale =
        at && Date.now() - at > 10 * 60000
          ? ` · stale since ${new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
          : ''
      return (
        [
          `#${pr.number} ${show(pr.state)}`,
          `checks ${show(pr.checks)}`,
          `review ${show(pr.review)}`,
          pr.error && 'refresh failed',
          pr.watch && 'watching',
          pr.sourceId && names[pr.sourceId] && `from ${names[pr.sourceId]}`,
          pr.title,
        ]
          .filter(Boolean)
          .join(' · ') + stale
      )
    })
    const running = v.children.filter((c) => !c.finished).map((c) => c.title + ' · ' + c.isolation + ' · ' + c.state)
    lines.push(...running.map((child) => 'Child · ' + child))
    const status = `${v.status} · ${v.count} need${v.count === 1 ? 's' : ''} you`
    const key = JSON.stringify([lines, status])
    if (key === shownKey) return
    shownKey = key
    widgetLines = lines.map((line) => line.replace(/[\x00-\x1f\x7f-\x9f]/g, ' '))
    ctx.ui.setStatus('droner', status)
    tui?.requestRender()
  }

  function widget(t, theme) {
    tui = t
    return {
      render(width) {
        const w = Math.max(width, 1)
        const out = []
        for (const line of widgetLines)
          for (let i = 0; i < line.length; i += w) out.push(theme.fg('dim', line.slice(i, i + w)))
        return out
      },
      invalidate() {},
    }
  }

  // Chords act only while Pi's main editor has focus, so Pi's selectors and dialogs keep Ctrl+X.
  function editorFocused() {
    const f = tui?.focusedComponent
    if (!f || typeof f.getText !== 'function' || !('onSubmit' in f)) return false
    return (f.getExpandedText?.() ?? f.getText()) === ctx.ui.getEditorText()
  }

  async function humanReceipt(text, promise, advance) {
    const result = await promise
    if (result.refused) {
      if (advance && !result.aborted && !ctx.ui.getEditorText()) ctx.ui.setEditorText(text)
      return
    }
    if (!result.ok) {
      if (!ctx.hasPendingMessages() && !ctx.ui.getEditorText().trim()) ctx.ui.setEditorText(text)
      safe(() => update(id, { uncertain: 'Delivery uncertain. Check the transcript before resending.' }))
      ctx.ui.notify('Droner: delivery uncertain. Check the queue and transcript before resending.', 'warning')
      return
    }
    accepted(result, { human: true })
    if (!advance) return
    const error = await run('advance')
    if (error) ctx.ui.notify(`Sent. Navigation failed: ${error}`, 'warning')
  }

  function sendAndAdvance() {
    const text = ctx.ui.getEditorText().trim()
    if (!text) return { consume: true }
    if (ctx.hasPendingMessages() || open.length) {
      ctx.ui.notify('Another message is pending. Your draft is still here.', 'info')
      return { consume: true }
    }
    if (/^[!/]/.test(text)) {
      ctx.ui.notify('⌘Enter only sends messages. Use Enter for commands.', 'warning')
      return { consume: true }
    }
    // Pi 1.7's built-in footer holds the active AgentSession. Only its prompt API
    // exposes the per-call queue receipt. Custom footers fall back to message_start.
    const candidate = tui.children?.at(-1)?.children?.[0]?.session
    const session = candidate?.sessionManager === ctx.sessionManager ? candidate : null
    if (session?.isCompacting || (!ctx.isIdle() && !runId)) {
      ctx.ui.notify('Pi is preparing the conversation. Send again when it finishes.', 'info')
      return { consume: true }
    }
    const { r, promise } = expect('interactive', text)
    void humanReceipt(text, promise, true)
    if (ctx.isIdle()) return { data: '\r' }
    void submitSteer(r, session)
    return { consume: true }
  }

  async function submitSteer(r, session) {
    const refused = () => {
      if (!open.includes(r)) return
      r.done({ refused: true })
      ctx.ui.notify('Pi did not queue the message.', 'warning')
    }
    try {
      // An async input hook can outlive the active turn. Until submit completes,
      // the old turn settling says nothing about whether this draft was accepted.
      if (!session?.isStreaming || typeof session.prompt !== 'function') {
        r.submitting = 'editor'
        await tui.focusedComponent.onSubmit(r.text)
        if (!open.includes(r)) return
        if (!ctx.hasPendingMessages()) return refused()
        r.steer = true
        return markQueued(r)
      }
      r.submitting = 'prompt'
      tui.focusedComponent.addToHistory?.(r.text)
      ctx.ui.setEditorText('')
      await session.prompt(r.text, {
        streamingBehavior: 'steer',
        preflightResult(result) {
          if (!open.includes(r)) return
          if (result === 'handled') return refused()
          if (result === 'started') r.submitting = null
          if (result === 'queued') {
            markQueued(r)
            r.done({ ok: true, runId })
          }
        },
      })
    } catch {
      refused()
    }
  }

  async function chord(letter) {
    const t = safe(() => get(id))
    if (!t) return
    if ((letter === 'd' || letter === 's') && t.parentId) {
      const parent = safe(() => get(t.parentId))
      return ctx.ui.notify(`Settle and snooze belong to the parent${parent ? `: ${parent.title}` : ''}`, 'info')
    }
    if (letter === 'd') {
      if (Date.now() - toggleAt < 500) return
      toggleAt = Date.now()
    }
    const error = await run(...(letter === 'd' ? ['toggle'] : ['popup', { s: 'snooze', p: 'prs', a: 'actions' }[letter]]))
    if (error) ctx.ui.notify(`Droner: ${error}`, 'error')
    refresh()
  }

  function onKey(data) {
    const k = parseKey(data)
    if (!k || k.release) return undefined
    const armed = Date.now() - chordAt < CHORD_MS
    if (!isCtrlX(k) && !armed && !isSuperEnter(k)) return undefined
    if (isSuperEnter(k) && promptKind === 'input') {
      if (!tui?.focusedComponent?.input?.getValue?.().trim()) return { consume: true }
      answering = true
      return { data: '\r' }
    }
    if (!editorFocused()) return isSuperEnter(k) ? { consume: true } : undefined
    if (isCtrlX(k)) {
      chordAt = Date.now()
      return { consume: true }
    }
    chordAt = 0
    if (isSuperEnter(k) || (k.key === 'enter' && k.mods === 0)) return sendAndAdvance()
    if (k.mods === 0 && /^[dspa]$/.test(k.key)) void chord(k.key)
    return { consume: true }
  }

  function keepSession(_event, c) {
    c.ui.notify('This conversation belongs to Droner. Use ⌘N to start another or ⌘K to switch.', 'info')
    return { cancel: true }
  }
  pi.on('session_before_switch', keepSession)
  pi.on('session_before_fork', keepSession)

  pi.on('session_start', async (event, c) => {
    ctx = c
    const t = safe(() => get(id))
    if (!t) return
    const file = c.sessionManager.getSessionFile()
    if (file && t.sessionFile !== file) safe(() => update(id, { sessionFile: file }))
    listen()
    if (c.mode === 'tui') {
      c.ui.setWidget('droner', widget)
      c.ui.onTerminalInput(onKey)
    }
    refresh()
    poll ??= setInterval(refresh, 1500)
    poll.unref?.()

    if (event.reason !== 'startup') return
    const prompt = safe(
      () =>
        transaction(() => {
          const current = get(id)
          if (current.stopping || current.finished) return
          if (current.prompt) update(id, { prompt: '' })
          return current.prompt
        }),
      '',
    )
    if (!prompt) {
      if (['working', 'question'].includes(t.state))
        safe(() => record(id, { type: 'disconnected', reason: 'Pi restarted during the turn. Check the transcript.' }))
      return
    }
    nextRunId = t.runId
    const { promise } = expect('extension', prompt)
    const content = t.attachments?.length ? [{ type: 'text', text: prompt }, ...t.attachments] : prompt
    pi.sendUserMessage(content, { deliverAs: 'steer' })
    void promise.then((result) =>
      result.ok
        ? accepted(result, {})
        : safe(() => update(id, { uncertain: 'Initial prompt delivery uncertain. Check the transcript before resending.' })),
    )
  })

  pi.on('input', async (event, c) => {
    const text = event.text.trim()
    if (event.source === 'interactive') {
      const t = safe(() => get(id))
      const blocked = t?.removed
        ? 'Checkout removed. Restore it from Ctrl+X A before sending.'
        : t?.finished
          ? 'This finished child is read-only.'
          : null
      if (blocked) {
        open.find((r) => r.source === 'interactive')?.done({ refused: true })
        c.ui.setEditorText(event.text)
        c.ui.notify(blocked, 'warning')
        return { action: 'handled' }
      }
      // Plain Enter: track the receipt so an accepted human message reopens or wakes the thread.
      if (!open.some((r) => r.source === 'interactive' && !r.seen && r.text === text)) {
        const { promise } = expect('interactive', text)
        void humanReceipt(event.text, promise, false)
      }
    }
    const r = open.find((r) => !r.seen && r.source === event.source && r.text === text)
    // Other extensions can transform either input after this hook. Text alone cannot
    // distinguish overlapping submissions, even if their drafts started out different.
    if (open.some((pending) => pending !== r)) {
      for (const pending of [...open]) pending.done(uncertain)
    } else if (r) {
      r.seen = true
      r.steer = !r.submitting && event.streamingBehavior === 'steer'
      if (r.steer)
        setImmediate(() => {
          if (!open.includes(r) || !c.hasPendingMessages()) return
          markQueued(r)
        })
    }
    return { action: 'continue' }
  })

  pi.on('agent_start', async () => {
    if (runId) return
    runId = nextRunId || uid()
    nextRunId = null
    lastAssistant = null
    safe(() => record(id, { type: 'working', runId }))
  })

  pi.on('message_start', async (event, c) => {
    if (event.message.role !== 'user') return
    startedRun(event.message)
    if (!c.hasPendingMessages())
      safe(() => {
        if (get(id).queued) update(id, { queued: false })
      })
  })

  pi.on('message_end', async (event) => {
    if (event.message.role === 'assistant') lastAssistant = event.message
  })

  pi.on('agent_settled', async (event) => {
    const finished = runId || undefined
    runId = null
    const m = lastAssistant
    // A steer can be dequeued for editing or returned to the editor by an interrupt.
    for (const r of [...open])
      if (r.steer) r.done({ refused: true, aborted: event.aborted, ok: false, error: 'Steering was not delivered' })
    if (event.aborted) {
      safe(() =>
        record(id, {
          type: 'ready',
          runId: finished,
          reason: get(id).queued ? 'Interrupted; queued steering returned to the draft' : 'Interrupted',
        }),
      )
    } else if (m?.stopReason === 'error')
      safe(() => record(id, { type: 'failed', reason: m.errorMessage || 'Pi reported an error', runId: finished }))
    else safe(() => record(id, { type: 'ready', result: textOf(m?.content).slice(0, 4000), runId: finished }))
    refresh()
  })

  pi.on('ui_prompt_start', async (event) => {
    promptKind = event.kind
    safe(() => update(id, { approval: ['confirm', 'select'].includes(event.kind) }))
    safe(() => record(id, { type: 'question', reason: event.title || 'Pi is waiting for your answer' }))
  })

  pi.on('ui_prompt_end', async (event, c) => {
    promptKind = undefined
    safe(() => update(id, { approval: false }))
    if (answering && event.kind === 'input') void run('advance')
    answering = false
    if (!c.isIdle()) safe(() => record(id, { type: 'unblocked' }))
    else
      safe(() => {
        if (get(id).state === 'question') record(id, { type: 'ready' })
      })
  })

  // Every shutdown replaces or ends this runtime; the replacement listens again on session_start.
  pi.on('session_shutdown', async (event) => {
    clearInterval(poll)
    poll = undefined
    for (const r of [...open]) r.done(uncertain)
    if (event.reason === 'quit' && runId) safe(() => record(id, { type: 'disconnected', reason: 'Pi exited during a turn' }))
    server?.close()
    server = undefined
    if (socketFile)
      try {
        unlinkSync(socketFile)
      } catch {}
  })
}
