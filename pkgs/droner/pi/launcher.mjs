import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { home, transaction } from './store.mjs'

const draftsFile = join(home, 'launch-drafts.json')
const named = {
  '\x1b[13;8u': 'background',
  '\x1b[13;9u': 'background',
  '\x1b[27;9;13~': 'background',
  '\x1b[120;5u': 'chord',
  '\x1b[110;3u': 'project',
  '\x1b[99;5u': 'escape',
  '\x1b[97;5u': 'home',
  '\x1b[101;5u': 'end',
  '\x1b[117;5u': 'kill',
  '\x1b[100;5u': 'delete',
  '\x1b[118;5u': 'image',
  '\x1b[106;5u': 'newline',
  '\x1b[13;3u': 'newline',
  '\x1b[13;5u': 'newline',
  '\x1b[13;2u': 'newline',
  '\x1b[27;2;13~': 'newline',
  '\x1b\r': 'newline',
  '\x1bn': 'project',
  '\x1b[A': 'up',
  '\x1b[B': 'down',
  '\x1b[C': 'right',
  '\x1b[D': 'left',
  '\x1bOA': 'up',
  '\x1bOB': 'down',
  '\x1bOC': 'right',
  '\x1bOD': 'left',
  '\x1b[H': 'home',
  '\x1b[F': 'end',
  '\x1bOH': 'home',
  '\x1bOF': 'end',
  '\x1b[1~': 'home',
  '\x1b[4~': 'end',
  '\x1b[3~': 'delete',
}
const controls = {
  '\r': 'enter',
  '\n': 'newline',
  '\x7f': 'backspace',
  '\b': 'backspace',
  '\x18': 'chord',
  '\x03': 'escape',
  '\x01': 'home',
  '\x05': 'end',
  '\x15': 'kill',
  '\x04': 'delete',
  '\x16': 'image',
}
const maxImageBytes = 5 << 20
const imageTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

// Display text must never carry terminal control sequences (titles, refs, models, errors).
export const clean = (value) => String(value).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
const visible = (ch) => (ch === '\t' ? ' ' : /[\x00-\x1f\x7f-\x9f]/.test(ch) ? '?' : ch)
const tilde = (path) => (path.startsWith(homedir() + '/') ? '~' + path.slice(homedir().length) : path)

export function parseKeys(input) {
  const keys = []
  let i = 0
  while (i < input.length) {
    const rest = input.slice(i)
    if (rest.startsWith('\x1b[200~')) {
      const end = rest.indexOf('\x1b[201~')
      if (end < 0) break
      // Terminals paste nothing when the clipboard only holds an image.
      keys.push(end === 6 ? { name: 'image' } : { text: rest.slice(6, end).replace(/\r\n?/g, '\n') })
      i += end + 6
      continue
    }
    if (rest[0] === '\x1b') {
      if (rest.length === 1) break
      let seq = rest.slice(0, 2)
      if (rest[1] === '\x1b') seq = '\x1b'
      else if (rest[1] === '[') {
        const csi = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(rest)
        if (!csi && /^\x1b\[[0-?]*[ -/]*$/.test(rest)) break
        if (csi) seq = csi[0]
      } else if (rest[1] === 'O') {
        if (rest.length < 3) break
        seq = rest.slice(0, 3)
      }
      keys.push({ name: seq === '\x1b' ? 'escape' : (named[seq] ?? 'ignored') })
      i += seq.length
      continue
    }
    const text = /^[^\x00-\x08\x0a-\x1f\x7f]+/.exec(rest)
    if (text) keys.push({ text: text[0] })
    else keys.push({ name: controls[rest[0]] ?? 'ignored' })
    i += text ? text[0].length : 1
  }
  return { keys, rest: input.slice(i) }
}

export function layout(chars, cursor, width) {
  const rows = [[]]
  let pos = [0, 0]
  chars.forEach((ch, i) => {
    if (ch !== '\n' && rows.at(-1).length >= width) rows.push([])
    if (i === cursor) pos = [rows.length - 1, rows.at(-1).length]
    if (ch === '\n') rows.push([])
    else rows.at(-1).push(visible(ch))
  })
  if (cursor === chars.length) {
    if (rows.at(-1).length >= width) rows.push([])
    pos = [rows.length - 1, rows.at(-1).length]
  }
  return { rows: rows.map((r) => r.join('')), pos }
}

function loadDrafts() {
  try {
    return JSON.parse(readFileSync(draftsFile, 'utf8'))
  } catch {
    return {}
  }
}

// Apply one project's draft to the latest file under the SQLite lock; launchers and workers share it.
function saveDraft(key, draft) {
  transaction(() => {
    const drafts = loadDrafts()
    if (draft) drafts[key] = draft
    else delete drafts[key]
    const tmp = `${draftsFile}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(drafts), { mode: 0o600 })
    renameSync(tmp, draftsFile)
  })
}

// Same payload retries reuse the request id so a lost receipt cannot launch twice.
const fingerprint = (request) => createHash('sha256').update(JSON.stringify(request)).digest('hex')

// A failed background launch puts its prompt back unless a newer draft took the slot.
export function restoreDraft({ requestId, ...request }) {
  const key = request.project ?? ''
  return transaction(() => {
    if (loadDrafts()[key]?.text) return false
    saveDraft(key, {
      text: request.message,
      model: request.model,
      target: request.target,
      images: request.attachments ?? [],
      requestId,
      attempt: fingerprint(request),
    })
    return true
  })
}

const output = (command, args) =>
  new Promise((resolve) =>
    execFile(command, args, { encoding: 'buffer', maxBuffer: 64 << 20 }, (error, stdout) =>
      resolve(error ? null : stdout),
    ),
  )

export async function readClipboardImage() {
  if (process.platform === 'darwin') {
    const out = await output('osascript', ['-e', 'the clipboard as «class PNGf»'])
    const hex = out && /«data PNGf([0-9A-F]*)»/i.exec(out.toString())?.[1]
    return hex ? { type: 'image', mimeType: 'image/png', data: Buffer.from(hex, 'hex').toString('base64') } : null
  }
  for (const [list, read] of [
    [['wl-paste', ['--list-types']], (type) => ['wl-paste', ['--no-newline', '--type', type]]],
    [
      ['xclip', ['-selection', 'clipboard', '-t', 'TARGETS', '-o']],
      (type) => ['xclip', ['-selection', 'clipboard', '-t', type, '-o']],
    ],
  ]) {
    const available = (await output(...list))
      ?.toString()
      .toLowerCase()
      .split('\n')
      .map((t) => t.trim())
    const mimeType = imageTypes.find((t) => available?.includes(t))
    const data = mimeType && (await output(...read(mimeType)))
    if (data?.length) return { type: 'image', mimeType, data: data.toString('base64') }
  }
  return null
}

function run(command, args, input, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', input === undefined ? 'ignore' : 'inherit'] })
    let out = ''
    child.stdout.setEncoding('utf8').on('data', (d) => {
      out += d
    })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, out }))
    child.stdin.on('error', () => {})
    child.stdin.end(input ?? '')
  })
}

// fzf draws on /dev/tty; rows are "index<TAB>label" so a label can never become the result.
async function pick(items, prompt, header = '') {
  const lines = items.map((item, i) => `${i}\t${clean(item.label)}\n`).join('')
  const args = ['--prompt', clean(prompt), '--delimiter', '\t', '--with-nth', '2..', '--layout', 'reverse', '--no-multi']
  if (header) args.push('--header', clean(header))
  const { code, out } = await run('fzf', args, lines)
  return code === 0 ? items[Number(out.split('\t')[0])] : undefined
}

async function ask(prompt) {
  const { code, out } = await run(
    'fzf',
    ['--print-query', '--prompt', prompt, '--layout', 'reverse', '--info', 'hidden'],
    '',
  )
  const query = out.split('\n')[0].trim()
  return code === 130 || !query ? undefined : query
}

let modelList
async function models(cwd) {
  modelList ??= run(process.env.DRONER_PI || 'pi', ['--list-models'], undefined, cwd).then(({ code, out }) => {
    if (code !== 0) throw Error('pi --list-models failed')
    return out
      .split('\n')
      .slice(1)
      .map((l) => l.trim().split(/\s+/))
      .filter((c) => c.length > 1)
      .map(([p, m]) => `${p}/${m}`)
  })
  return modelList.catch((error) => {
    modelList = undefined
    throw error
  })
}

export async function launcher({ here, current, launch, ellieAvailable, workspace, clipboard = readClipboardImage }) {
  const ws = workspace ?? (await import('./workspace.mjs'))
  const { stdin, stdout } = process
  if (!stdin.isTTY) throw Error('droner launch needs a terminal')
  const bases = new Map()
  const chosen = new Map()

  async function pickProject(note = '') {
    for (;;) {
      const drafts = loadDrafts()
      const items = [
        ...ws
          .projects()
          .map((p) => ({ label: `${basename(p)}  ${tilde(p)}${drafts[p]?.text ? '  · draft' : ''}`, value: p })),
        { label: '+ Add repository', add: true },
        { label: `No project (scratch)${drafts['']?.text ? '  · draft' : ''}`, value: null },
      ]
      const item = await pick(items, 'Project> ', note)
      if (!item?.add) return item?.value
      const path = await ask('Repository path> ')
      if (!path) continue
      try {
        return ws.addProject(path.replace(/^~(?=\/|$)/, homedir()))
      } catch (error) {
        note = `Add failed: ${error.message}`
      }
    }
  }

  let project
  if (here && current) project = current.project
  else if (here && process.env.DRONER_CWD) project = ws.rootFor(process.env.DRONER_CWD) ?? undefined
  if (project === undefined) project = await pickProject()
  if (project === undefined) return null

  let s
  const ellieOk = () => project !== null && ellieAvailable(project)
  const base = () => chosen.get(project) ?? bases.get(project)?.value
  function open(p) {
    project = p
    const d = loadDrafts()[p ?? ''] ?? {}
    const chars = Array.from(d.text ?? '')
    s = {
      chars,
      cursor: chars.length,
      model: d.model ?? null,
      images: d.images ?? [],
      target: d.target === 'ellie' && ellieOk() ? 'ellie' : 'pi',
      requestId: d.requestId ?? randomUUID(),
      attempt: d.attempt,
    }
    if (p === null || bases.has(p)) return
    const entry = { pending: true }
    bases.set(p, entry)
    ws.defaultBase(p)
      .then(
        (v) => {
          entry.value = v
        },
        (e) => {
          entry.error = e?.message ?? String(e)
        },
      )
      .finally(() => {
        entry.pending = false
        render()
      })
  }
  const persist = () => {
    const key = project ?? ''
    const keep = s.chars.length || s.images.length || s.model || s.target !== 'pi'
    saveDraft(
      key,
      keep && {
        text: s.chars.join(''),
        model: s.model,
        target: s.target,
        images: s.images,
        requestId: s.requestId,
        attempt: s.attempt,
      },
    )
  }

  let pending = '',
    chord = false,
    busy = false,
    suspended = false,
    closed = false,
    status = '',
    top = 0,
    escTimer

  function baseLabel() {
    if (project === null) return 'No project · private scratch folder, no Git setup'
    const b = base()
    const entry = bases.get(project)
    if (b) return `${b.ref} ${String(b.sha).slice(0, 12)}${b === entry.value ? '' : ' · Local only'}`
    if (entry.pending) return 'Fetching default branch…'
    return `Fetch failed: ${entry.error} · Ctrl+X B to pick a Local only base`
  }

  function render() {
    if (suspended || closed) return
    const width = stdout.columns || 80
    const height = stdout.rows || 24
    const fit = (line) => clean(line).slice(0, width)
    const header = [
      `Project  ${project === null ? 'No project' : tilde(project)}`,
      `Base     ${baseLabel()}`,
      `Run      ${s.target === 'ellie' ? 'Ellie' : 'Pi'} · ${s.model ?? 'default model'}`,
      ...(s.images.length ? [`Images   ${s.images.length} attached · Ctrl+X I removes the last`] : []),
      chord
        ? 'Ctrl+X… B base · M model · L Pi/Ellie · I remove image'
        : status || 'Enter start · Ctrl+V image · Ctrl+X B/M/L · ⌘N project · Esc close',
      '─'.repeat(width),
    ].map(fit)
    const { rows, pos } = layout(s.chars, s.cursor, width)
    const room = Math.max(1, height - header.length)
    top = Math.min(Math.max(top, pos[0] - room + 1), pos[0])
    const body = rows.slice(top, top + room)
    stdout.write(`\x1b[H\x1b[2J${[...header, ...body].join('\r\n')}\x1b[${header.length + pos[0] - top + 1};${pos[1] + 1}H`)
  }

  return new Promise((resolve, reject) => {
    const onData = (data) => {
      clearTimeout(escTimer)
      const { keys, rest } = parseKeys(pending + data)
      pending = rest
      for (const key of keys) if (!busy && !closed) handle(key)
      if (pending === '\x1b')
        escTimer = setTimeout(() => {
          pending = ''
          if (!busy) handle({ name: 'escape' })
          render()
        }, 40)
      if (!busy && !closed) persist()
      render()
    }
    const attach = () => {
      suspended = false
      stdin.setRawMode(true)
      stdin.on('data', onData).resume()
      // tmux popups collapse modified Enter to CR unless modifyOtherKeys is enabled.
      stdout.write('\x1b[>4;2m\x1b[?2004h')
      render()
    }
    const detach = () => {
      suspended = true
      stdin.off('data', onData).pause()
      stdin.setRawMode(false)
      stdout.write('\x1b[>4;0m\x1b[?2004l\x1b[H\x1b[2J')
    }
    const finish = (value) => {
      closed = true
      clearTimeout(escTimer)
      process.off('SIGHUP', hangup)
      stdout.off('resize', render)
      if (!suspended) detach()
      resolve(value)
    }
    const task = (fn) => {
      busy = true
      fn()
        .catch((error) => {
          status = clean(error?.message ?? error)
        })
        .finally(() => {
          busy = false
          if (!closed) {
            persist()
            render()
          }
        })
    }
    const modal = (fn) =>
      task(async () => {
        detach()
        try {
          await fn()
        } finally {
          if (!closed) attach()
        }
      })
    const insert = (text) => {
      const chars = Array.from(text)
      s.chars.splice(s.cursor, 0, ...chars)
      s.cursor += chars.length
    }
    const lineStart = (at) => (at === 0 ? 0 : s.chars.lastIndexOf('\n', at - 1) + 1)
    const lineEnd = (at) => {
      const e = s.chars.indexOf('\n', at)
      return e < 0 ? s.chars.length : e
    }

    function submit() {
      const message = s.chars.join('')
      if (!message.trim()) return
      if (s.target === 'ellie' && s.images.length) {
        status = 'Ellie does not take images · Ctrl+X I removes them'
        return
      }
      const b = base()
      // An unresolved base is fetched by the background launch.
      const request = {
        project,
        base: b ? { ref: b.ref, sha: b.sha } : null,
        model: s.model,
        target: s.target,
        message,
        attachments: s.images.length ? s.images : undefined,
      }
      const attempt = fingerprint(request)
      if (s.attempt && s.attempt !== attempt) s.requestId = randomUUID()
      s.attempt = attempt
      // Clear the draft before the handoff so a fast failure can restore it.
      saveDraft(project ?? '')
      task(async () => {
        try {
          await launch({ ...request, requestId: s.requestId })
          finish(request)
        } catch (error) {
          status = `Launch failed: ${clean(error?.message ?? error)} · draft kept`
        }
      })
    }

    function pasteImage() {
      task(async () => {
        status = 'Reading clipboard…'
        render()
        const image = await clipboard()
        if (!image) status = 'No image in the clipboard'
        else if (Buffer.byteLength(image.data, 'base64') > maxImageBytes) status = 'Image is too large (max 5 MiB)'
        else {
          s.images.push(image)
          status = ''
        }
      })
    }

    function handle(key) {
      if (key.text !== undefined && !chord) {
        insert(key.text)
        status = ''
        return
      }
      if (chord) {
        chord = false
        const c = key.text?.toLowerCase()
        if (key.name === 'enter' || key.name === 'background') submit()
        else if (c === 'i') s.images.pop()
        else if (c === 'b') chooseBase()
        else if (c === 'm') chooseModel()
        else if (c === 'l') chooseTarget()
        return
      }
      const { name } = key
      if (name === 'enter' || name === 'background') submit()
      else if (name === 'image') pasteImage()
      else if (name === 'chord') chord = true
      else if (name === 'escape') {
        persist()
        finish(null)
      } else if (name === 'newline') insert('\n')
      else if (name === 'project')
        modal(async () => {
          persist()
          const p = await pickProject()
          if (p !== undefined) {
            open(p)
            status = ''
          }
        })
      else if (name === 'backspace' && s.cursor > 0) s.chars.splice(--s.cursor, 1)
      else if (name === 'delete') s.chars.splice(s.cursor, 1)
      else if (name === 'left') s.cursor = Math.max(0, s.cursor - 1)
      else if (name === 'right') s.cursor = Math.min(s.chars.length, s.cursor + 1)
      else if (name === 'home') s.cursor = lineStart(s.cursor)
      else if (name === 'end') s.cursor = lineEnd(s.cursor)
      else if (name === 'kill') {
        const start = lineStart(s.cursor)
        s.chars.splice(start, s.cursor - start)
        s.cursor = start
      } else if (name === 'up' || name === 'down') {
        const start = lineStart(s.cursor)
        const col = s.cursor - start
        if (name === 'up') s.cursor = start === 0 ? 0 : Math.min(lineStart(start - 1) + col, start - 1)
        else {
          const end = lineEnd(s.cursor)
          s.cursor = end === s.chars.length ? end : Math.min(end + 1 + col, lineEnd(end + 1))
        }
      }
    }

    function chooseBase() {
      if (project === null) {
        status = 'No project uses a scratch folder without a base'
        return
      }
      const entry = bases.get(project)
      let locals
      try {
        locals = ws.localBases(project)
      } catch (error) {
        status = clean(`Local bases failed: ${error.message}`)
        return
      }
      const items = [
        ...(entry.value
          ? [{ label: `${entry.value.ref}  ${String(entry.value.sha).slice(0, 12)}  default`, value: entry.value }]
          : []),
        ...locals.map((b) => ({ label: `${b.ref}  ${String(b.sha).slice(0, 12)}  Local only`, value: b })),
      ]
      if (!items.length) {
        status = 'No base available · draft kept'
        return
      }
      modal(async () => {
        const header = entry.pending ? 'Fetching default branch…' : entry.error ? `Fetch failed: ${entry.error}` : ''
        const item = await pick(items, 'Base> ', header)
        if (item) chosen.set(project, item.value)
      })
    }

    function chooseModel() {
      task(async () => {
        status = 'Loading models…'
        render()
        const list = await models(project ?? homedir())
        status = ''
        detach()
        try {
          const item = await pick(
            [{ label: 'Default (Pi settings)', value: null }, ...list.map((m) => ({ label: m, value: m }))],
            'Model> ',
          )
          if (item) s.model = item.value
        } finally {
          attach()
        }
      })
    }

    function chooseTarget() {
      const items = [{ label: 'Pi (local)', value: 'pi' }]
      if (ellieOk()) items.push({ label: 'Ellie', value: 'ellie' })
      const header = ellieOk()
        ? ''
        : project === null
          ? 'Ellie unavailable: needs a verified project'
          : 'Ellie unavailable: project not verified'
      modal(async () => {
        const item = await pick(items, 'Run with> ', header)
        if (item) s.target = item.value
      })
    }

    const hangup = () => {
      persist()
      finish(null)
    }
    open(project)
    process.on('SIGHUP', hangup)
    stdout.on('resize', render)
    try {
      attach()
    } catch (error) {
      reject(error)
    }
  })
}
