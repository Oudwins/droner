#!/usr/bin/env node
import { basename } from 'node:path'
import { parseArgs } from 'node:util'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { text } from 'node:stream/consumers'
import { cli, get, threads, needs, organize, uid, snoozed, record } from './store.mjs'
import { launch, open, navigate, provision, deliver, notify } from './control.mjs'
import { projects, addProject, rootFor } from './workspace.mjs'
import { ellieAvailable } from './ellie.mjs'
import { serve, summary } from './mcp.mjs'
import { picker, popup, toggle, duration, snoozeRows, label } from './popup.mjs'
import * as prs from './prs.mjs'

const [cmd, arg, extra] = process.argv.slice(2)
const output = (value) => console.log(JSON.stringify(value))
const current = () => {
  if (process.env.DRONER_CURRENT) return threads().find((t) => t.tmux === process.env.DRONER_CURRENT)
  if (process.env.DRONER_ID) return get(process.env.DRONER_ID)
}

function sessions() {
  const all = threads()
  if (!all.some((t) => t.prepared && !t.finished && !t.settled && t.state === 'working')) return all
  let live
  try {
    const panes = execFileSync('tmux', ['list-panes', '-a', '-F', '#S #{window_index} #{pane_dead}'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    live = new Set(
      panes
        .split('\n')
        .filter((row) => row.endsWith(' 1 0'))
        .map((row) => row.slice(0, -4)),
    )
  } catch {
    live = new Set()
  }
  return all.map((t) =>
    t.prepared && !t.finished && t.state === 'working' && Date.now() - t.updatedAt > 30000 && !live.has(t.tmux)
      ? record(t.id, { type: 'disconnected', reason: 'Pi is offline' })
      : t,
  )
}

function project(value) {
  if (!value) return rootFor(process.cwd())
  if (existsSync(value)) return addProject(value)
  const matches = projects().filter((p) => basename(p) === value)
  if (matches.length !== 1) throw Error('Specify an unambiguous project path')
  return matches[0]
}

async function main() {
  switch (cmd) {
    case 'mcp':
      return serve(arg)
    case 'deliver':
      return deliver(arg)
    case 'provision':
      return provision(arg).catch((error) => {
        if (process.env.DRONER_NOTIFY) notify(`Setup failed · ${get(arg).title} · ${error.message} · Ctrl+X A to retry`)
        throw error
      })
    case 'picker':
      return picker(arg, extra)
    case 'popup':
      return popup(arg, extra)
    case 'snooze-options':
      return console.log(snoozeRows(arg || '').join('\n'))
    case 'launch': {
      const { launcher } = await import('./launcher.mjs')
      await launcher({
        here: arg === '--here',
        current: current(),
        ellieAvailable: (project) => ellieAvailable(project, true),
        // Hand off to a detached worker so the popup closes and the user stays put.
        launch: (input) =>
          new Promise((resolve, reject) => {
            const worker = spawn(process.execPath, [cli, 'submit'], {
              stdio: ['pipe', 'ignore', 'ignore'],
              detached: true,
            })
            worker.on('error', reject)
            worker.stdin.on('error', reject)
            worker.stdin.end(JSON.stringify(input), (error) => (error ? reject(error) : resolve()))
            worker.unref()
          }),
      })
      // The default-branch lookup may still be running. Close the popup now.
      process.exit()
    }
    case 'submit': {
      const input = JSON.parse(await text(process.stdin))
      // The provision worker inherits this and reports setup failures too.
      process.env.DRONER_NOTIFY = '1'
      try {
        await launch(input, { background: true })
      } catch (error) {
        const { restoreDraft } = await import('./launcher.mjs')
        notify(`Launch failed · ${error.message}${restoreDraft(input) ? ' · draft restored' : ''}`)
        throw error
      }
      return
    }
    case 'new': {
      const { values: a } = parseArgs({
        args: process.argv.slice(3),
        options: {
          project: { type: 'string' },
          'no-project': { type: 'boolean' },
          prompt: { type: 'string' },
          base: { type: 'string' },
          model: { type: 'string' },
          'request-id': { type: 'string' },
          background: { type: 'boolean' },
        },
      })
      if (a.project && a['no-project']) throw Error('Choose project or --no-project')
      const root = a['no-project'] ? null : project(a.project)
      if (!root && !a['no-project']) throw Error('Specify --project or --no-project')
      const t = await launch(
        { project: root, baseRef: a.base, message: a.prompt, model: a.model, requestId: a['request-id'] || uid() },
        { background: !!a.background },
      )
      output(summary(t))
      if (!a.background && process.env.TMUX) await open(t.id)
      return
    }
    case 'rows':
      // Children stay out of the tmux switcher. Open them from the parent's Child tasks.
      for (const t of sessions().filter((t) => !t.parentId))
        console.log([t.id, t.tmux, label(t, true), snoozed(t) ? 1 : 0].join('\t'))
      return
    case 'sessions': {
      const all = sessions()
      for (const t of arg === '--needs-me' ? needs() : all.filter((t) => !t.settled || arg === '--all'))
        console.log(t.id, label(t))
      return
    }
    case 'next':
    case 'prev':
    case 'advance':
      sessions()
      return navigate(arg || current()?.id, cmd)
    case 'open':
      return open(arg, extra === '--attach')
    case 'toggle':
      return toggle(arg)
    case 'snooze':
    case 'wake':
    case 'settle':
    case 'reopen':
      return output(summary(organize(arg, cmd, extra && duration(extra))))
    case 'prs':
      return output(await prs.refresh(arg))
    case 'link':
      return output(await prs.link(arg, extra))
    case 'unlink':
      return output(await prs.unlink(arg, extra))
    case 'projects':
      return output(projects())
    case 'add':
      return output(addProject(arg))
    default:
      console.log(`Droner · Pi in tmux
  new [--project PATH | --no-project] --prompt TEXT [--base REF] [--model MODEL] [--background]
  launch [--here]                  open the interactive launcher
  sessions [--needs-me | --all]    list conversations
  open ID | next | prev            switch to Pi
  settle ID | reopen ID
  snooze ID 3h|5d|indefinitely | wake ID
  prs ID | link ID URL | unlink ID URL
  projects | add PATH`)
      if (cmd && !['help', '--help', '-h'].includes(cmd)) process.exitCode = 1
  }
}

main().catch((error) => {
  console.error('Droner:', error.message)
  process.exitCode = 1
})
