// Codex's answers to what the core asks of a tool (core/port.ts), and what the panel and the hook do with it: the
// sprint, the reports, the offer to log time and the files the team needs.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { declineLog, JIRA_KEY, logOffer, logWork } from '../core/jira.ts'
import { CONFIG_FILE, keepsOffer, logTarget } from '../core/lib.ts'
import { reportAsk } from '../core/report.ts'
import { closeEnded, filesToShare, gatherSprint, runReport } from '../core/sprint.ts'
import { CODEX_FILE, shareRequest, TEAM_FILES, withCodex, withPigment } from '../core/team.ts'
import { callJira, findJiraServer } from './app.mjs'
import { connection, gitSays, HOME, jiraToken, loadProject, localLines, setValue, settings, values, write } from './store.mjs'
import { openInBrowser } from './system.mjs'

const DAY = 24 * 3_600_000
const MIN = 60_000
const desks = new Map()

/** The project as the core sees it. The Jira connection found once is remembered for a day: the hook starts anew each time. */
export function deskFor(place, chat) {
  const { root } = place
  const kept = values(root)
  let d = desks.get(root)
  if (!d) {
    const link = kept.jiraLink
    d = { c: { root, command: '$pigment', jira: link && Date.now() - link.at < DAY ? link.link : null, jiraLookedAt: -Infinity, jiraWhy: '' } }
    d.p = portFor(d.c, place)
    desks.set(root, d)
  }
  const to = connection(place), s = settings()
  Object.assign(d.c, {
    server: to.server, teamKey: to.teamKey, status: to.status, hasServer: to.status === 'cloud',
    o: { jiraSite: s.jiraSite, jiraEmail: s.jiraEmail, jiraToken: jiraToken(), logOnStatus: s.logOnStatus },
    jiraSite: to.config?.jira?.site || s.jiraSite || '', jiraProject: to.config?.jira?.project || s.jiraProject || '',
    ticketNow: async () => chat.ticket,
  })
  return d
}
function remember(c) {
  if (c.jira?.kind === 'mcp' && JSON.stringify(values(c.root).jiraLink?.link) !== JSON.stringify(c.jira)) setValue(c.root, 'jiraLink', { at: Date.now(), link: c.jira })
}

function portFor(c, place) {
  const file = path => join(c.root, path)
  const answer = async (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(20_000) })
  return {
    now: async () => Date.now(),
    get: async key => values(c.root)[key],
    set: async (key, value) => setValue(c.root, key, value),
    read: async path => { try { return readFileSync(file(path), 'utf8') } catch { return null } },
    write: async (path, text) => write(file(path), text),
    page: async name => readFileSync(new URL(`../report/${name}`, import.meta.url), 'utf8'),
    saveHome: async (name, html) => {
      const path = join(HOME, '.pigment', 'reports', name)
      try { write(path, html, 0o600); return path } catch { return null }
    },
    open: openInBrowser,
    json: async (url, headers) => {
      const r = await answer(url, { headers: { accept: 'application/json', ...headers } })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      return r.json()
    },
    post: async (url, headers, body) => answer(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', ...headers }, body }),
    git: async args => gitSays(c.root, args),
    jiraServer: () => findJiraServer(c.root),
    jira: async (server, tool, args) => {
      // A connection that stopped answering is looked for again.
      try { return await callJira(c.root, server, tool, args) } catch (err) { c.jira = null; setValue(c.root, 'jiraLink', undefined); throw err }
    },
    lines: async () => [...localLines(c.root, connection(place)), ...loadProject(c.root).waiting],
    ledger: async () => loadProject(c.root).ledger,
    serverIsOld: async isAsked => { if (isAsked || !values(c.root).serverLater) setValue(c.root, 'serverCard', 'old') },
  }
}

// ── Worked time, logged in Jira ───────────────────────────────────

const offerKey = ticket => `offer:${ticket}`
const targetOf = chat => { const t = logTarget(chat.ticket, chat.lastTicket); return t && JIRA_KEY.test(t) ? t : undefined }

export function isOfferDue(place, chat, now) {
  const ticket = targetOf(chat)
  return !!ticket && !(now - values(place.root)[offerKey(ticket)]?.at < 5 * MIN)
}
/** Whether this chat's task (or the last one it had) reached Testing, asked of Jira every five minutes at most. */
export async function checkOffer(place, chat, now = Date.now()) {
  const ticket = targetOf(chat)
  if (!ticket) return
  if (!isOfferDue(place, chat, now)) return
  const had = values(place.root)[offerKey(ticket)]
  setValue(place.root, offerKey(ticket), { ...had, at: now })
  const { p, c } = deskFor(place, chat)
  const offer = await logOffer(p, c, ticket)
  remember(c)
  if (offer !== null) setValue(place.root, offerKey(ticket), { at: now, offer })
}
export function offerFor(place, chat) {
  const ticket = targetOf(chat)
  const offer = ticket && values(place.root)[offerKey(ticket)]?.offer
  return offer && keepsOffer(offer.ticket, chat.ticket) ? offer : undefined
}
const dropOffer = (place, ticket) => setValue(place.root, offerKey(ticket), { at: Date.now() })
const logging = new Set()
export async function pressLog(place, chat) {
  const offer = offerFor(place, chat)
  const key = `${place.root} ${offer?.ticket}`
  if (!offer || logging.has(key)) return ''
  logging.add(key)
  try {
    const { p, c } = deskFor(place, chat)
    const { isLogged, said } = await logWork(p, c, offer)
    if (isLogged) dropOffer(place, offer.ticket)
    return said
  } finally { logging.delete(key) }
}
export async function pressLogLater(place, chat) {
  const offer = offerFor(place, chat)
  if (!offer) return
  const { p, c } = deskFor(place, chat)
  await declineLog(p, c, offer.ticket)
  dropOffer(place, offer.ticket)
}

// ── The sprint and the reports ────────────────────────────────────

const sprints = new Map()
const REFRESH = 15_000
/** The sprint as last gathered, and a new look under way when it's older than fifteen seconds. `tell` gets news of a sprint that ended. */
export function sprintFor(place, chat, tell) {
  const s = sprints.get(place.root) ?? { at: 0 }
  sprints.set(place.root, s)
  if (!s.running && Date.now() - s.at > REFRESH) {
    const { p, c } = deskFor(place, chat)
    s.running = (async () => {
      const got = await gatherSprint(p, c)
      s.sprint = got.sprint
      remember(c)
      const ended = await closeEnded(p, c, got)
      if (ended) { if (ended.summary) s.summary = ended.summary; tell(ended.said) }
    })().catch(() => {}).finally(() => { s.at = Date.now(); s.running = undefined })
  }
  return s
}
export const forgetSprint = place => { const s = sprints.get(place.root); if (s) s.at = 0 }

/** "sprint 23 people": built, saved and opened. Says how it went. */
export async function report(place, chat, words) {
  const ask = reportAsk(words)
  if (!ask) return 'I know these reports: sprint 23, sprint 23 people, sprint last, month, month november, evolution and evolution people.'
  const { p, c } = deskFor(place, chat)
  const { said, summary } = await runReport(p, c, ask)
  remember(c)
  if (summary) sprints.set(place.root, { at: 0, ...sprints.get(place.root), summary })
  return said
}
export const summaryOf = place => sprints.get(place.root)?.summary
export function closeSummary(place) { const s = sprints.get(place.root); if (s) s.summary = undefined }
/** Everything still being gathered. */
export const underWay = () => [...sprints.values()].map(s => s.running)
export const hasJira = (place, chat) => { const { c } = deskFor(place, chat); return !!c.jira || !!(c.o.jiraSite && c.o.jiraEmail && c.o.jiraToken) }

// ── The files the team needs ──────────────────────────────────────

/** Puts the offer of Pigment in the project, for Claude Code and for Codex; whatever else those files hold is kept. */
export function offerPigment(root) {
  if (!existsSync(join(root, CONFIG_FILE)) || gitSays(root, ['rev-parse', '--is-inside-work-tree']) === null) return
  for (const [path, add] of [['.claude/settings.json', withPigment], [CODEX_FILE, withCodex]]) {
    let text = null
    try { text = readFileSync(join(root, path), 'utf8') } catch { /* not there yet */ }
    const next = add(text)
    if (next !== (text ?? '') && next) write(join(root, path), next)
  }
}
const teams = new Map()
/** The files the team can't pull yet, looked at every five minutes. */
export async function missingFor(place, chat, isForced = false) {
  const had = teams.get(place.root)
  if (!isForced && had && Date.now() - had.at < 5 * MIN) return had.missing
  const { p, c } = deskFor(place, chat)
  if (c.status === 'unchosen') return []
  offerPigment(place.root)
  const missing = (await filesToShare(p, TEAM_FILES)) ?? []
  teams.set(place.root, { at: Date.now(), missing })
  return missing
}
export const requestFor = missing => shareRequest(missing)
