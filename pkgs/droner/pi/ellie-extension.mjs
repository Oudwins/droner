import { get } from './store.mjs'
import { job, serve } from './ellie.mjs'

// A read-only Pi view of one delegated Ellie job. Local Pi never runs a model, command or tool here.
export default function (pi) {
  const id = process.env.DRONER_ID
  let server
  const notice = 'This view only follows the Ellie child. Reply from the parent thread.'
  pi.on('input', (_event, ctx) => {
    ctx.ui?.notify(notice, 'warning')
    return { action: 'handled' }
  })
  pi.on('user_bash', () => ({ result: { output: notice, exitCode: 1, cancelled: false, truncated: false } }))
  pi.on('agent_start', (_event, ctx) => ctx.abort())
  pi.on('session_start', (_event, ctx) => {
    if (!id || globalThis.dronerEllie) return
    const t = get(id)
    const head = `Ellie · ${t.title}`
    const show = (lines) => ctx.ui.setWidget('ellie', [head, ...lines.split('\n').slice(-30)])
    const j = (globalThis.dronerEllie = job(id, show))
    server = serve(id, j, process.env.DRONER_SOCKET)
    show(t.result || t.reason || 'Starting')
    j.done.then(() => {
      const t = get(id)
      ctx.ui.setStatus('ellie', `${t.state}${t.reason ? ': ' + t.reason : ''}`)
      if (t.result) show(t.result)
    })
  })
  pi.on('session_shutdown', (event) => {
    if (event.reason === 'quit') server?.close()
  })
}
