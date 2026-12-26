// The panel beside a Codex chat: a small MCP server with one page and the two views. The page's own tools are for the
// page only, so the model never sees them; $pigment has two of its own. Codex says which chat each call comes from.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { figureSvg } from '../core/figures.ts'
import { handoffPrompt, resumePrompt, viewFrom } from '../core/lib.ts'
import { askCopy, closeApp } from './app.mjs'
import { checkOffer, closeSummary, forgetSprint, missingFor, offerPigment, pressLog, pressLogLater, report, requestFor, summaryOf, underWay } from './desk.mjs'
import { note } from './events.mjs'
import {
  chooseFolder, chooseLocal, closeSetup, connection, forgetToken, isCounted, readChat, saveSettings, send, setPrefs, settle, setValue,
  startSetup, useCopiedKey, useCopiedToken, useOldKey, write,
} from './store.mjs'
import { copy, openInBrowser } from './system.mjs'
import { hiddenKey, viewFor } from './view.mjs'

const URI = 'ui://pigment/pigment'
const MIME = 'text/html;profile=mcp-app'
const { version } = JSON.parse(readFileSync(new URL('../.codex-plugin/plugin.json', import.meta.url), 'utf8'))
export const page = () => readFileSync(new URL('./panel.html', import.meta.url), 'utf8')
  .replace('<!--DEVELOPER-->', figureSvg('developer', 3)).replace('<!--MANAGER-->', figureSvg('manager', 3)).replace('<!--SMALL-->', figureSvg('developer', 2))

const BUTTONS = [
  'local', 'folder', 'cloud', 'cloud-close', 'card-later', 'key', 'key-trust', 'key-copy', 'server-update', 'server-later', 'server-done', 'team-copy', 'team-later',
  'claim', 'optimize', 'snooze', 'log', 'log-later', 'report', 'summary-open', 'summary-copy', 'summary-close', 'settings', 'jira-token', 'jira-token-forget',
]
const forPage = { ui: { visibility: ['app'] } }
const TOOLS = [
  {
    name: 'pigment', title: 'Pigment',
    description: 'What this chat, its task and its prompts cost, and the sprint. Opened by the person, beside the chat.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: URI, visibility: ['app'] }, 'openai/ui': { entrypoints: [{ type: 'thread' }] } },
  },
  {
    name: 'pigment_press', title: 'Pigment',
    description: "A button of Pigment's own panel.",
    inputSchema: { type: 'object', properties: { button: { type: 'string', enum: BUTTONS }, value: { type: 'string' }, settings: { type: 'object' } }, required: ['button'] },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: forPage,
  },
  {
    name: 'pigment_view', title: "Open one of Pigment's views",
    description: 'Only when the person asks for Pigment by name: sets which of its two views this chat shows, "manager" (the sprint) or "developer" (their own work), and says so.',
    inputSchema: { type: 'object', properties: { view: { type: 'string', enum: ['manager', 'developer'] } } },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'pigment_report', title: 'Make a Pigment report',
    description: 'Only when the person asks Pigment for a report: makes it, saves it and opens it in their browser. `report` is what they asked, like "sprint 23", "sprint last people", "month november", "evolution".',
    inputSchema: { type: 'object', properties: { report: { type: 'string' } }, required: ['report'] },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
]

// ── Work longer than a press may hold ─────────────────────────────

const news = new Map(), busy = new Map(), jobs = new Set()
const tellTo = session => text => { if (text) news.set(session, [...(news.get(session) ?? []), text]) }
/** Starts it and answers at once; how it went comes with the panel's next look. One of a kind at a time in a chat. */
function start(session, what, work) {
  const key = `${session} ${what}`
  if (busy.has(key)) return
  busy.set(key, what)
  const job = work().then(tellTo(session), () => tellTo(session)("That didn't work just now. Nothing changed; try again in a moment.")).finally(() => { busy.delete(key); jobs.delete(job) })
  jobs.add(job)
}

/** "Optimize now": a copy of the chat writes the note, so the chat itself doesn't grow. What it took is part of this chat. */
async function optimize(session, { root }) {
  const count = (model, used) => { for (const u of used ?? []) note(session, { t: 'request', at: Date.now(), turn: 'handoff', kind: 'handoff', model, ...u }) }
  let r
  try { r = await askCopy(session, root, handoffPrompt('chat')) } catch (err) { count(err.model, err.used); r = null }
  if (!r?.text) return "I couldn't write the summary this time. Nothing changed; try again in a moment."
  count(r.model, r.used)
  const dir = join(root, '.pigment', 'handoffs')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '.gitignore'), '*\n')
  const name = `${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.md`
  write(join(dir, name), r.text + '\n')
  setPrefs(root, session, { handoff: `.pigment/handoffs/${name}` })
  return copy(resumePrompt(join(dir, name)))
    ? 'Ready. Open a new chat and paste: it carries on from here.'
    : `Ready. I couldn't copy, so in a new chat ask Codex to read .pigment/handoffs/${name}.`
}

/** What a button did: a sentence for the person, when there is something to say. */
async function press(session, { button, value, settings }) {
  if (button === 'settings') {
    const chat = readChat(session)
    // A view chosen in Settings is for this chat too, whatever $pigment had set here.
    if (chat?.root && settings?.role) setPrefs(chat.root, session, { view: undefined })
    saveSettings(settings)
    return 'Saved. It holds for every project on this computer.'
  }
  if (button === 'jira-token') return useCopiedToken() || 'Saved on this computer, in a file only you can read.'
  if (button === 'jira-token-forget') { forgetToken(); return "Forgotten. It's no longer on this computer." }
  const chat = readChat(session)
  if (!chat?.root || !isCounted(chat.root)) return ''
  const place = { root: chat.root, folder: chat.folder }
  const { root } = place
  const connected = async why => {
    if (why) return why
    closeSetup(root)
    await send(place)
    forgetSprint(place)
    return 'Connected. Everything waiting is on its way.'
  }
  switch (button) {
    case 'local': chooseLocal(root); await send(place); offerPigment(root); forgetSprint(place); return "Done. I'll keep the numbers in .pigment/ in this project, out of git."
    case 'folder': {
      if (!['unchosen', 'folder', 'folder-needs-path'].includes(connection(place).status)) return ''
      start(session, 'folder', async () => {
        const { said, isDone } = await chooseFolder(place, value)
        if (isDone) { await send(place); offerPigment(root); await missingFor(place, chat, true); forgetSprint(place) }
        return said
      })
      return value?.trim() ? '' : 'Choose the folder in the window that opened.'
    }
    case 'cloud': return startSetup(root)
    case 'cloud-close': closeSetup(root); await missingFor(place, chat, true); forgetSprint(place); return ''
    case 'card-later': setValue(root, hiddenKey(connection(place)), true); return ''
    case 'key': return connected(await useCopiedKey(place))
    case 'key-trust': return connected(await useOldKey(place))
    case 'key-copy': {
      // Copied, never shown: for a password manager or a direct message.
      const { teamKey } = connection(place)
      return teamKey && copy(teamKey) ? 'Copied the team key. Send it to each developer privately: a password manager or a direct message.' : "I couldn't copy it. It's saved on this computer in ~/.pigment/keys/."
    }
    case 'server-update': setValue(root, 'serverLater', undefined); return startSetup(root, 'update')
    case 'server-later': closeSetup(root); setValue(root, 'serverLater', true); setValue(root, 'serverCard', undefined); return ''
    case 'server-done': closeSetup(root); setValue(root, 'serverCard', undefined); forgetSprint(place); return ''
    case 'team-copy': case 'team-later': {
      const missing = await missingFor(place, chat)
      setValue(root, 'teamClosed', missing.join('\n'))
      if (button === 'team-later') return ''
      return copy(requestFor(missing)) ? 'Copied. Paste it to Codex in this project.' : `I couldn't copy. Ask Codex to commit ${missing.join(', ')}.`
    }
    case 'claim': settle(session, place, { now: Date.now(), when: 'claim', claim: true }); return ''
    case 'optimize': start(session, 'optimize', () => optimize(session, place)); return 'Writing a short summary of where we are…'
    case 'snooze': setPrefs(root, session, { snoozedAt: (await viewFor(session)).chat.full ?? 0 }); return ''
    case 'log': return pressLog(place, chat)
    case 'log-later': await pressLogLater(place, chat); return ''
    case 'report': start(session, 'report', () => report(place, chat, value ?? '')); return 'Putting the report together…'
    case 'summary-open': { const s = summaryOf(place); return !s?.page || await openInBrowser(join(root, s.page)) ? '' : `It's in ${s.page}.` }
    case 'summary-copy': { const s = summaryOf(place); return !s ? '' : copy(s.text) ? 'Copied.' : `It's in ${s.path}.` }
    case 'summary-close': closeSummary(place); return ''
    default: return ''
  }
}

// ── What Codex asks ───────────────────────────────────────────────

const text = said => ({ content: [{ type: 'text', text: said }] })
async function callTool(session, name, args = {}) {
  if (name === 'pigment_view' || name === 'pigment_report') {
    const chat = readChat(session)
    if (!chat?.root) return text('Nothing counted in this chat yet. I start with the next prompt.')
    if (!isCounted(chat.root)) return text("This chat is outside the folder Pigment counts, so there's nothing to show.")
    if (name === 'pigment_report') return text(await report(chat, chat, String(args.report ?? '')))
    if (viewFrom(args.view ?? '')) setPrefs(chat.root, session, { view: viewFrom(args.view) })
    const { role } = await viewFor(session)
    return text(`${role === 'manager' ? 'The sprint view' : 'Your work view'} is set for this chat. It's in Pigment's panel, beside the chat.`)
  }
  if (name !== 'pigment' && name !== 'pigment_press') return { ...text('I know no such tool.'), isError: true }
  const said = name === 'pigment_press' ? await press(session, args) : ''
  const tell = tellTo(session)
  let view = await viewFor(session, tell)
  // The server is there: what was waiting for it goes now, not with the next prompt.
  if (view.setup?.is === 'done' && view.waiting > 0) { await send(view.place); view = await viewFor(session, tell) }
  if (view.isCounted && name === 'pigment') lookAtJira(session, view.place)
  const told = [said, ...(news.get(session) ?? [])].filter(Boolean)
  news.delete(session)
  const isBusy = [...busy].filter(([key]) => key.startsWith(`${session} `)).map(([, what]) => what)
  return { ...text(view.isCounted ? `This chat: ${view.chat.usd}` : 'Nothing counted in this chat yet.'), structuredContent: { ...view, busy: isBusy, ...(told.length ? { said: told.at(-1) } : {}) } }
}
/** The offer to log time, looked for while the panel is open too; every five minutes at most. */
function lookAtJira(session, place) {
  const job = checkOffer(place, readChat(session)).catch(() => {}).finally(() => jobs.delete(job))
  jobs.add(job)
}

async function answer(method, params) {
  if (method === 'initialize') {
    return {
      protocolVersion: params?.protocolVersion ?? '2025-06-18', serverInfo: { name: 'pigment', title: 'Pigment', version },
      capabilities: { tools: {}, resources: {}, extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [MIME] } } },
    }
  }
  if (method === 'ping') return {}
  if (method === 'tools/list') return { tools: TOOLS }
  if (method === 'resources/list') return { resources: [{ uri: URI, name: 'Pigment', mimeType: MIME }] }
  if (method === 'resources/templates/list') return { resourceTemplates: [] }
  if (method === 'resources/read') return { contents: [{ uri: URI, mimeType: MIME, text: page(), _meta: { 'openai/ui': { availableDisplayModes: ['fullscreen'] } } }] }
  if (method === 'tools/call') return callTool(params?._meta?.threadId ?? params?._meta?.thread_id, params?.name, params?.arguments)
  return null
}

const say = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
const asked = new Set()
createInterface({ input: process.stdin }).on('line', line => {
  let m
  try { m = JSON.parse(line) } catch { return }
  if (m.id === undefined || !m.method) return
  const job = answer(m.method, m.params)
    .then(result => say(result ? { id: m.id, result } : { id: m.id, error: { code: -32601, message: 'Method not found' } }), err => say({ id: m.id, error: { code: -32603, message: String(err?.message ?? err) } }))
    .finally(() => asked.delete(job))
  asked.add(job)
}).on('close', async () => {
  // Codex closed the panel: what was asked is finished, and nothing is left running.
  while (asked.size || jobs.size) await Promise.allSettled([...asked, ...jobs])
  await Promise.allSettled(underWay())
  closeApp()
})
