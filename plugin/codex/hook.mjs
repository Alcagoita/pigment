// Codex runs this at each step of a chat (hooks.json). It is given the prompt and the answer among other things and
// keeps neither: only ids, the model, token counts and times are written down.
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isBeatDue, note, toTokens } from './events.mjs'

const now = Date.now()

async function main() {
  const store = () => import('./store.mjs')
  if (process.argv[2] === 'beat') {
    const s = await store()
    const chat = s.readChat(process.argv[3])
    if (!chat?.root) return
    const place = { root: chat.root, folder: chat.folder }
    const r = s.settle(chat.session, place, { now, when: 'look' })
    if (r) await s.beat(r.chat, r.person, place)
    return
  }
  let raw = ''
  for await (const part of process.stdin) raw += part
  const e = JSON.parse(raw)
  const session = e.session_id
  if (e.hook_event_name === 'PostModelRequest') {
    if (!e.token_usage) return // failed or cancelled before it cost anything
    note(session, { t: 'request', at: now, turn: e.turn_id, model: e.model, kind: e.kind ?? 'sampling', ...(e.agent_id ? { agent: true } : {}), ...toTokens(e.token_usage) })
    if (isBeatDue(session, now)) spawn(process.execPath, [fileURLToPath(import.meta.url), 'beat', session], { detached: true, stdio: 'ignore' }).unref()
    return
  }
  if (e.agent_id) return // a helper agent's steps are part of the prompt that started it

  const s = await store()
  const place = s.placeOf(e.cwd)
  if (e.hook_event_name === 'UserPromptSubmit') {
    note(session, { t: 'start', at: now, turn: e.turn_id })
    const r = s.settle(session, place, { now, when: 'start' })
    if (r) await s.beat(r.chat, r.person, place)
  } else if (e.hook_event_name === 'Stop' || e.hook_event_name === 'Interrupt') {
    note(session, { t: 'end', at: now, turn: e.turn_id })
    // An interrupt has three seconds in all: count now, send with the next prompt.
    const isShort = e.hook_event_name === 'Interrupt'
    const r = s.settle(session, place, { now, when: 'end', waitMs: isShort ? 1000 : 5000 })
    if (r && !isShort) { await s.send(place); await s.beat(r.chat, r.person, place) }
  } else if (e.hook_event_name === 'SessionEnd') {
    const r = s.settle(session, place, { now, when: 'over' })
    if (r) { await s.send(place); await s.beat(r.chat, r.person, place, true) }
    s.tidy(now)
  }
}

main().catch(err => { console.error(`Pigment: ${err?.message ?? err}`); process.exitCode = 1 })
