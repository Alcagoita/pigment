// The sprint and the reports: what is gathered, built and saved, the same from every tool.
import type { LiveSession, PersonTask, Sprint, SprintSummary, TaskCost } from './types'
import type { DayRow, EvolutionData, Period, ReportAsk, ReportData, Span, SprintInfo, SprintPeriod } from './report'
import type { Desk, JiraLink, Port } from './port'
import type { JiraIssue, Line } from './lib'
import type { JiraSprint } from './jira'
// @ts-ignore plain Node needs the extension; the types come through all the same
import { fromLines, liveFrom, NO_TICKET, openQuiet, peopleCost, peopleFrom, quietFrom, sprintIssue, sprintRows, sprintSlug, summaryMarkdown } from './lib.ts'
// @ts-ignore
import { brandPage, comparable, costsFrom, daysFrom, evolutionReport, fillPage, monthFrom, monthName, monthReport, monthSpan, peopleReport, pickSprint, sprintReport, sprintSpan, sprintsFrom } from './report.ts'
// @ts-ignore
import { lastName } from './system.ts'
// @ts-ignore
import { findJira, JIRA_KEY, jiraBase, jiraSearch, jiraSprint, sprintIssues, SPRINT_FIELDS } from './jira.ts'

// ── Reports: a sprint or a month, whenever they're asked for ─────────

const SPRINTS = '.pigment/sprints'
/** Jira text inside a JQL string. */
const quoted = (s: string) => `"${s.replace(/[\\"]/g, '\\$&')}"`

/** Every line in files, for a report: said plainly when the shared folder can't be read, or everyone else would be missing. */
async function fileLines(p: Port, c: Desk): Promise<Line[]> {
  if (c.status === 'folder-needs-path') throw new Error("I can't find the shared folder on this computer, so everyone else's numbers would be missing. Pigment's panel has a button to choose it.")
  return p.lines().catch(err => { throw c.status === 'folder' ? new Error("I couldn't read the shared folder just now.") : err })
}

/** What was spent between two moments, by day, task, model and person. */
async function dayRows(p: Port, c: Desk, span: Span, isAsked = true): Promise<DayRow[]> {
  if (!c.hasServer) return daysFrom(await fileLines(p, c), span)
  const tz = -new Date(span.from).getTimezoneOffset()
  try {
    return (await p.json(`${c.server}/v1/days?from=${Math.trunc(span.from)}&to=${Math.ceil(span.to)}&tz=${tz}`, { authorization: `Bearer ${c.teamKey}` })) as DayRow[]
  } catch (err) {
    if (String((err as Error)?.message) === 'HTTP 404') {
      await p.serverIsOld(isAsked)
      throw new Error("Your team server is out of date, so I can't make this report yet. Pigment's panel has a button to update it.")
    }
    throw new Error("I couldn't reach the team server just now.")
  }
}

type Built = { data: ReportData; now: Period; titles: Map<string, string>; info?: SprintInfo }

/** One sprint with everything a report needs: its span, its tasks from Jira and what was spent in it. */
async function loadSprint(p: Port, c: Desk, link: JiraLink, sprints: SprintInfo[], s: SprintInfo, now: number): Promise<SprintPeriod> {
  const span = sprintSpan(sprints, s, now)
  const [raw, rows] = await Promise.all([jiraSearch(p, c, link, `sprint = ${s.id}`, SPRINT_FIELDS), dayRows(p, c, span)])
  return { id: s.id, raw, startDate: s.startDate!, name: s.name, span, issues: raw.map(sprintIssue), rows }
}

async function buildSprint(p: Port, c: Desk, which: string): Promise<Built> {
  const now = await p.now()
  const link = await findJira(p, c, true)
  if (!link?.project) throw new Error(c.jiraWhy || "I need Jira to know the sprint's tasks, and I can't see it in this session.")
  const project = `project = ${quoted(link.project)}`
  let sprints = sprintsFrom(await jiraSearch(p, c, link, `${project} AND sprint is not EMPTY AND updated >= -120d ORDER BY updated DESC`, ['customfield_10020']))
  let info = pickSprint(sprints, which)
  if (!info && which) {
    // An older one: ask Jira for it by name.
    const name = /^\d+$/.test(which) ? `Sprint ${which}` : which
    sprints = [...sprints, ...sprintsFrom(await jiraSearch(p, c, link, `${project} AND sprint = ${quoted(name)}`, ['customfield_10020']).catch(() => []))]
    info = pickSprint(sprints, which)
  }
  if (!info) throw new Error(which ? `I can't find ${/^\d+$/.test(which) ? `Sprint ${which}` : `a sprint called ${which}`} in Jira.` : `I can't see a sprint in ${link.project}. ${c.command} month shows the month instead.`)
  const picked = info
  const start = Date.parse(picked.startDate!)
  const before = sprints.filter(s => s.id !== picked.id && s.completeDate && Date.parse(s.startDate!) < start).slice(-5)
  const [period, ...earlier] = await Promise.all([picked, ...before].map(s => loadSprint(p, c, link, sprints, s, now)))
  const titles = new Map(earlier.flatMap(e => e.issues.map(i => [i.key, i.summary ?? ''] as const)))
  return { data: sprintReport(period!, earlier, projectName(c), jiraSite(c, link)), now: period!, titles, info: picked }
}

async function buildMonth(p: Port, c: Desk, which: string): Promise<Built> {
  const now = await p.now()
  const m = monthFrom(which, now)
  if (!m) throw new Error(`I don't know the month "${which}". Try ${c.command} month november, or 2026-11.`)
  const span = monthSpan(m, now)
  if (span.from > now) throw new Error(`${monthName(m)} hasn't started yet.`)
  const rows = await dayRows(p, c, span)
  // Without Jira it still says what the month cost, only without titles or what finished.
  const link = await findJira(p, c, true).catch(() => null)
  const iso = (y: number, mo: number) => { const d = new Date(y, mo, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01` }
  const raw: JiraIssue[] = []
  if (link?.project) {
    raw.push(...await jiraSearch(p, c, link, `project = ${quoted(link.project)} AND ((statusCategory = Done AND statusCategoryChangedDate >= "${iso(m.year, m.month)}" AND statusCategoryChangedDate < "${iso(m.year, m.month + 1)}") OR statusCategory = "In Progress")`, SPRINT_FIELDS))
    const known = new Set(raw.map(i => i.key))
    const missing = [...new Set(rows.map(r => r.ticket))].filter(t => JIRA_KEY.test(t) && !known.has(t))
    if (missing.length) raw.push(...await jiraSearch(p, c, link, `key in (${missing.slice(0, 100).join(', ')})`, SPRINT_FIELDS).catch(() => []))
  }
  const issues = raw.map(sprintIssue)
  const all = c.hasServer
    ? (await p.json(`${c.server}/v1/tasks`, { authorization: `Bearer ${c.teamKey}` })) as TaskCost[]
    : fromLines(await fileLines(p, c)).tasks
  const earlier = await Promise.all([5, 4, 3, 2, 1].map(async n => {
    const d = new Date(m.year, m.month - n, 1)
    const em = { year: d.getFullYear(), month: d.getMonth() }
    const es = monthSpan(em, now)
    return { name: monthName(em), span: es, issues: [], rows: await dayRows(p, c, es) }
  }))
  const period: Period = { name: monthName(m), span, issues, rows }
  return {
    data: monthReport(period, earlier, new Map(all.map(t => [t.ticket, t.usd])), projectName(c), link ? jiraSite(c, link) : ''),
    now: period, titles: new Map(issues.map(i => [i.key, i.summary ?? ''])),
  }
}

/** The last sprints side by side, for the team or with a tab per developer. */
async function buildEvolution(p: Port, c: Desk, isPeople: boolean): Promise<EvolutionData> {
  const now = await p.now()
  const link = await findJira(p, c, true)
  if (!link?.project) throw new Error(c.jiraWhy || "I need Jira to know each sprint's tasks, and I can't see it in this session.")
  const sprints = sprintsFrom(await jiraSearch(p, c, link, `project = ${quoted(link.project)} AND sprint is not EMPTY AND updated >= -120d ORDER BY updated DESC`, ['customfield_10020']))
  if (!sprints.length) throw new Error(`I can't see a sprint in ${link.project}, so there's nothing to compare. ${c.command} month shows a month instead.`)
  const tasks = c.hasServer
    ? (await p.json(`${c.server}/v1/tasks`, { authorization: `Bearer ${c.teamKey}` }).catch(() => { throw new Error("I couldn't reach the team server just now.") })) as TaskCost[]
    : fromLines(await fileLines(p, c)).tasks
  const firstAt = tasks.reduce((n, t) => Math.min(n, t.firstAt ?? Infinity), Infinity)
  if (!Number.isFinite(firstAt)) throw new Error("I haven't counted anything in this project yet.")
  const { fit, left } = comparable(sprints, firstAt, now)
  if (!fit.length) throw new Error("No sprint has been counted from its first day yet. The next one you start will be.")
  const periods = await Promise.all(fit.map(s => loadSprint(p, c, link, sprints, s, now)))
  return evolutionReport(periods, left, firstAt, projectName(c), jiraSite(c, link), isPeople)
}

function projectName(c: Desk): string { return lastName(c.root) || 'Project' }
function jiraSite(c: Desk, link: JiraLink): string { return link.kind === 'rest' ? jiraBase(c) : link.url ?? '' }

async function template(p: Port, page: 'sprint' | 'people' | 'evolution'): Promise<string> {
  const read = (f: string) => p.page(f)
  return brandPage(await read(`${page}.html`), await read('brand.css'))
}

/** Writes the page and the Markdown summary next to each other in `.pigment/sprints/`, and shows them in the sprint view. */
async function saveReport(p: Port, c: Desk, b: Built): Promise<{ path: string; summary?: SprintSummary }> {
  const page = `${SPRINTS}/${sprintSlug(b.data.name)}.html`
  await p.write(page, fillPage(await template(p, 'sprint'), b.data))
  if (b.data.kind === 'month') return { path: page }
  const cost = new Map(costsFrom(b.now.rows).map(t => [t.ticket, t]))
  const blank = (ticket: string) => ({ ticket, usd: 0, prompts: 0, activeMs: 0, models: {} })
  const done = new Set(b.data.tasks.filter(t => t.isDone).map(t => t.key))
  const tasks: TaskCost[] = b.now.issues.map(i => ({ ...(cost.get(i.key) ?? blank(i.key)), lastAt: 0, summary: i.summary, estimateMs: i.estimateMs, stage: done.has(i.key) ? 'done' : i.stage === 'todo' ? 'todo' : 'doing' }))
  const own = new Set(tasks.map(t => t.ticket))
  for (const [k, t] of cost) if (!own.has(k)) tasks.push({ ...t, lastAt: 0, summary: b.titles.get(k) })
  const hasEnded = !b.data.isOpen
  const sum = summaryMarkdown(b.data.name, tasks, {
    startDate: b.data.from, endDate: b.data.to, hasEnded, writtenAt: await p.now(), own,
    people: peopleCost(b.now.rows, tasks.map(t => t.ticket), [...done]),
  })
  const path = `${SPRINTS}/${sprintSlug(b.data.name)}.md`
  await p.write(path, sum.text)
  return { path: page, summary: { name: b.data.name, path, page, text: sum.text, usd: sum.usd, prompts: sum.prompts, activeMs: sum.activeMs, hasEnded } }
}

/** The per-person page goes in the person's own home folder, readable only by them: names don't belong in the repository. */
async function savePeople(p: Port, c: Desk, b: Built): Promise<string> {
  const html = fillPage(await template(p, 'people'), peopleReport(b.data, b.now.rows, b.titles))
  return saveAtHome(p, `${sprintSlug(projectName(c))}-${sprintSlug(b.data.name)}-people.html`, html)
}

/** The evolution page: the team's next to the sprint reports, the one with names at home like the other. */
async function saveEvolution(p: Port, c: Desk, d: EvolutionData): Promise<string> {
  const html = fillPage(await template(p, 'evolution'), d)
  if (d.isPeople) return saveAtHome(p, `${sprintSlug(d.project)}-evolution-people.html`, html)
  await p.write(`${SPRINTS}/evolution.html`, html)
  return `${c.root}/${SPRINTS}/evolution.html`
}

async function saveAtHome(p: Port, file: string, html: string): Promise<string> {
  const path = await p.saveHome(file, html)
  if (!path) throw new Error("I couldn't save the per-person report on this computer.")
  return path
}

async function openedText(p: Port, what: string, path: string): Promise<string> {
  return (await p.open(path)) ? `${what} is open in your browser. It's saved in ${path}.` : `${what} is saved in ${path}. I couldn't open it from here.`
}

/** "/pigment sprint 23", "/pigment sprint 23 people", "/pigment month", "/pigment evolution": builds it, saves it, opens it. Says how it went. */
export async function runReport(p: Port, c: Desk, ask: ReportAsk): Promise<{ said: string; summary?: SprintSummary }> {
  try {
    if (ask.kind === 'evolution') {
      if (ask.which && ask.which !== 'team') return { said: `There are two: ${c.command} evolution for the team, and ${c.command} evolution people, with a tab for each developer.` }
      const path = await saveEvolution(p, c, await buildEvolution(p, c, ask.isPeople))
      return { said: await openedText(p, ask.isPeople ? "Each developer's evolution" : "The team's evolution", path) }
    }
    const b = await (ask.kind === 'sprint' ? buildSprint(p, c, ask.which) : buildMonth(p, c, ask.which))
    const saved = ask.isPeople ? { path: await savePeople(p, c, b), summary: undefined } : await saveReport(p, c, b)
    const path = ask.isPeople ? saved.path : `${c.root}/${saved.path}`
    const what = ask.isPeople ? `Cost by person for ${b.data.name}` : `${b.data.name}${b.data.isOpen ? ' so far' : ''}`
    return { said: await openedText(p, what, path), summary: saved.summary }
  } catch (err) {
    return { said: String((err as Error)?.message ?? err).slice(0, 300) }
  }
}

/** Per person and task: asked of the team server only when a summary is written. null: the server couldn't say. */
async function peopleRows(p: Port, c: Desk): Promise<PersonTask[] | null> {
  if (c.hasServer) {
    try { return (await p.json(`${c.server}/v1/people`, { authorization: `Bearer ${c.teamKey}` })) as PersonTask[] } catch { return null }
  }
  return c.status === 'local' || c.status === 'folder' ? fileLines(p, c).then(peopleFrom, () => null) : null
}

/** The plain Markdown summary, for a server that can't count by day yet. */
async function writeSummary(p: Port, c: Desk, name: string, tasks: TaskCost[], dates: { startDate?: string; endDate?: string }, hasEnded: boolean): Promise<{ path: string; summary: SprintSummary }> {
  const now = await p.now()
  const rows = await peopleRows(p, c)
  const people = rows ? peopleCost(rows, tasks.map(t => t.ticket)) : null
  const sum = summaryMarkdown(name, tasks, { ...dates, hasEnded, writtenAt: now, people })
  const path = `${SPRINTS}/${sprintSlug(name)}.md`
  await p.write(path, sum.text)
  return { path, summary: { name, path, text: sum.text, usd: sum.usd, prompts: sum.prompts, activeMs: sum.activeMs, hasEnded } }
}

// ── The sprint view ──────────────────────────────────────────────────

/** The sprint as it stands, for the manager's view: Jira's open sprint, everyone's costs and who is at work. */
export async function gatherSprint(p: Port, c: Desk): Promise<{ sprint: Sprint; open: JiraSprint | null; costs: TaskCost[] }> {
  const now = await p.now()
  let note: string | undefined
  let js: JiraSprint | null = null
  const link = await findJira(p, c).catch(() => null)
  try { js = link?.project ? await jiraSprint(p, c, link) : null } catch (err) {
    note = `I couldn't read the sprint from Jira just now (${String((err as Error)?.message ?? err).slice(0, 120)}). Showing the last two weeks instead.`
  }
  if (!link && c.jiraWhy && !note) note = c.jiraWhy
  if (link?.project && !js && !note) note = "I can't see an open sprint yet. Costs are still counted by task."

  let costs: TaskCost[]
  let others: TaskCost[] = []
  let live: LiveSession[]
  let quietPool: LiveSession[] = []
  if (c.hasServer) {
    try {
      const h = { authorization: `Bearer ${c.teamKey}` }
      costs = (await p.json(`${c.server}/v1/tasks`, h)) as TaskCost[]
      live = (await p.json(`${c.server}/v1/live`, h)) as LiveSession[]
      quietPool = live
    } catch {
      note = "I couldn't reach the team server just now. I'll try again in a moment."
      const l = await p.ledger()
      costs = Object.values(l.tasks)
      live = Object.values(l.sessions)
    }
  } else if (c.status === 'local' || c.status === 'folder') {
    // Every person's files, in this project's .pigment folder or the shared one, plus this computer's live sessions.
    const lines = await p.lines().catch(err => { if (c.status === 'local') throw err; return null })
    if (!lines) note = "I couldn't read the shared folder just now. I'll try again in a moment."
    const fromFiles = lines ? fromLines(lines) : { tasks: Object.values((await p.ledger()).tasks), sessions: [] }
    costs = fromFiles.tasks
    const mine = Object.values((await p.ledger()).sessions)
    live = [...mine, ...fromFiles.sessions.filter(f => !mine.some(m => m.session === f.session))]
    quietPool = mine // only this computer knows which of its sessions ended
  } else {
    if (c.status === 'folder-needs-path') note = "I can't find the shared folder on this computer, so this is only what I counted here."
    const l = await p.ledger()
    costs = Object.values(l.tasks)
    live = Object.values(l.sessions)
    quietPool = live
  }
  // The open sprint's own money: from its start, so "No ticket" doesn't bring in every sprint before it.
  const start = js?.startDate ? Date.parse(js.startDate) : NaN
  const spent = Number.isNaN(start) ? null : await dayRows(p, c, { from: start, to: now + 1, isOpen: true }, false).catch(() => null)
  if (js && spent) {
    const inSprint = new Map(costsFrom(spent).map(t => [t.ticket, t]))
    const own = new Set(js.issues.map(i => i.key))
    costs = costs.filter(t => own.has(t.ticket) || inSprint.has(t.ticket)).map(t => ({ ...t, usd: 0, prompts: 0, models: undefined, modelPrompts: undefined, testingUsd: undefined, testingPrompts: undefined, ...(inSprint.has(t.ticket) ? { usd: inSprint.get(t.ticket)!.usd, prompts: inSprint.get(t.ticket)!.prompts, models: inSprint.get(t.ticket)!.models, modelPrompts: inSprint.get(t.ticket)!.modelPrompts, testingUsd: inSprint.get(t.ticket)!.testingUsd, testingPrompts: inSprint.get(t.ticket)!.testingPrompts } : {}) }))
    others = costs.filter(t => !own.has(t.ticket) && t.ticket !== NO_TICKET)
  }
  const tasks = [...sprintRows(costs, js?.issues ?? null, now), ...others]
  const next: Sprint = {
    name: js?.name,
    source: js ? 'jira' : 'recent',
    where: c.hasServer ? 'on the team server' : c.status === 'folder' ? 'in the shared folder' : 'on this computer',
    tasks,
    total: tasks.reduce((n, t) => n + t.usd, 0),
    live: liveFrom(live, now),
    quiet: openQuiet(quietFrom(quietPool, now), tasks),
    updatedAt: now,
    note,
  }
  return { sprint: next, open: js, costs }
}

/** A sprint that was open last time and isn't now has ended: writes its report once, and says so. */
export async function closeEnded(p: Port, c: Desk, got: { sprint: Sprint; open: JiraSprint | null; costs: TaskCost[] }): Promise<{ said: string; summary?: SprintSummary } | null> {
  const link = await findJira(p, c).catch(() => null)
  if (!link?.project || got.sprint.note) return null
  const js = got.open, now = await p.now()
  const seenKey = `sprintSeen:${c.root}`
  const seen = (await p.get(seenKey)) as { id: number; name: string; startDate?: string; endDate?: string } | undefined
  let done: { said: string; summary?: SprintSummary } | null = null
  if (seen && seen.id !== js?.id && !(await p.get(`summarized:${c.root}:${seen.id}`))) {
    try {
      const b = await buildSprint(p, c, seen.name).catch(() => null)
      // A server that can't count by day yet still gets the plain summary.
      const { path, summary } = b && !b.data.isOpen ? await saveReport(p, c, b) : await writeSummary(p, c, seen.name, sprintRows(got.costs, await sprintIssues(p, c, link, seen.id), now), seen, true)
      await p.set(`summarized:${c.root}:${seen.id}`, true)
      done = { said: `${seen.name} has ended. Its report is in ${path}; ${c.command} ${seen.name.toLowerCase()} opens it any time.`, summary }
    } catch { /* try again next refresh */ }
  }
  if (js) await p.set(seenKey, { id: js.id, name: js.name, startDate: js.startDate, endDate: js.endDate })
  return done
}

/** The files the team can't pull yet as they are here; null when git couldn't say, or it isn't a git project. */
export async function filesToShare(p: Port, files: readonly string[]): Promise<string[] | null> {
  if ((await p.git(['rev-parse', '--is-inside-work-tree'])) === null) return null
  const missing: string[] = []
  for (const f of files) {
    if ((await p.read(f)) === null) continue
    const pushed = await p.git(['rev-list', '-1', '--remotes', '--', f])
    const changed = await p.git(['status', '--porcelain', '--', f])
    // A git answer that didn't come back is no answer: never a reason to say the team can't see it.
    if (pushed === null || changed === null) continue
    if (!pushed.trim() || !!changed.trim()) missing.push(f)
  }
  return missing
}
