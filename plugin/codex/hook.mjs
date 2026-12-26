// Codex runs this at each step of a chat (hooks.json). It is given the prompt and the answer among other things and
// keeps neither: only ids, the model, token counts and times are written down.
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mayMoveBranch } from '../core/lib.ts'
import { isBeatDue, note, toTokens } from './events.mjs'

const now = Date.now()

/** The same file again, on its own, for work the chat shouldn't wait for. */
const later = (what, session) => spawn(process.execPath, [fileURLToPath(import.meta.url), what, session], { detached: true, stdio: 'ignore', windowsHide: true }).unref()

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
  if (process.argv[2] === 'offer') {
    const [s, desk, app] = await Promise.all([store(), import('./desk.mjs'), import('./app.mjs')])
    const chat = s.readChat(process.argv[3])
    if (chat?.root) try { await desk.checkOffer({ root: chat.root, folder: chat.folder }, chat, now) } finally { app.closeApp() }
    return
  }
  let raw = ''
  for await (const part of process.stdin) raw += part
  const e = JSON.parse(raw)
  const session = e.session_id
  if (e.hook_event_name === 'PostModelRequest') {
    if (!e.token_usage) return // failed or cancelled before it cost anything
    note(session, { t: 'request', at: now, turn: e.turn_id, model: e.model, kind: e.kind ?? 'sampling', ...(e.agent_id ? { agent: true } : {}), ...toTokens(e.token_usage) })
    if (isBeatDue(session, now)) later('beat', session)
    return
  }
  if (e.hook_event_name === 'PostToolUse') {
    // The chat's own command may have moved the branch: its task from now on, the running prompt included.
    const command = e.tool_input?.command
    if (typeof command !== 'string' || !mayMoveBranch(command)) return
    const s = await store()
    const place = s.placeOf(e.cwd)
    const chat = s.readChat(session)
    if (chat && s.branchTicket(place.folder) === chat.ticket) return
    s.settle(session, place, { now, when: 'look', command })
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
    if (r && !isShort) {
      await s.send(place)
      await s.beat(r.chat, r.person, place)
      // Whether the task has reached Testing, so the prompts after that are counted apart even with the panel closed.
      // Jira takes seconds: it is asked by a process of its own, never while the chat waits.
      if (r.chat.model && (await import('./desk.mjs')).isOfferDue(place, r.chat, now)) later('offer', session)
    }
  } else if (e.hook_event_name === 'SessionEnd') {
    // Codex gives a closing chat three seconds in all: what isn't sent by then goes with the next chat's.
    const r = s.settle(session, place, { now, when: 'over', waitMs: 1500 })
    if (r) { await s.send(place); await s.beat(r.chat, r.person, place, true) }
    s.tidy(now)
  }
}

main().catch(err => { console.error(`Pigment: ${err?.message ?? err}`); process.exitCode = 1 })
