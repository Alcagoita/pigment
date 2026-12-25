// The reports: what a sprint, or a month, cost. Pure: rows and Jira in, the page's data out.
// Every prompt counts by its date, so a closed report never changes.
import type { JiraIssue, Line, SprintIssue } from './lib'

const NO_TICKET = 'No ticket'
const DAY_MS = 24 * 3_600_000

/** What one person spent on one task with one model on one day. */
export type DayRow = {
  day: string; ticket: string; model: string; person: string; usd: number; prompts: number
  input: number; output: number; cacheRead: number; cacheWrite: number; activeMs: number
  /** The part sent once its task had reached Testing; absent from a server older than this. */
  testingUsd?: number; testingPrompts?: number
}
export type SprintInfo = { id: number; name: string; state?: string; startDate?: string; endDate?: string; completeDate?: string | null }
export type Span = { from: number; to: number; isOpen: boolean }

// ── What was asked ───────────────────────────────────────────────────

export type ReportAsk = { kind: 'sprint' | 'month' | 'evolution'; which: string; isPeople: boolean }

const FILLER = new Set(['resume', 'summary', 'report', 'the', 'for', 'of', 'by', 'cost'])

/** "/pigment sprint 23", "sprint 23 people", "month november", "evolution people": which report, or undefined when it isn't one. */
export function reportAsk(args: string): ReportAsk | undefined {
  const words = args.trim().split(/\s+/)
  const kind = words.shift()?.toLowerCase()
  if (kind !== 'sprint' && kind !== 'month' && kind !== 'evolution') return undefined
  const isPeople = words.some(w => /^(people|person)$/i.test(w))
  return { kind, isPeople, which: words.filter(w => !/^(people|person)$/i.test(w) && !FILLER.has(w.toLowerCase())).join(' ') }
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']

/** The month asked for: "" this one, "last", "november" (the latest one), "2026-11" or "november 2026". */
export function monthFrom(which: string, now: number): { year: number; month: number } | undefined {
  const d = new Date(now)
  const w = which.trim().toLowerCase()
  if (!w || w === 'this') return { year: d.getFullYear(), month: d.getMonth() }
  if (w === 'last') { const l = new Date(d.getFullYear(), d.getMonth() - 1, 1); return { year: l.getFullYear(), month: l.getMonth() } }
  const iso = /^(\d{4})-(\d{1,2})$/.exec(w)
  if (iso && Number(iso[2]) >= 1 && Number(iso[2]) <= 12) return { year: Number(iso[1]), month: Number(iso[2]) - 1 }
  const [name = '', year] = w.split(' ')
  const month = name.length >= 3 ? MONTHS.findIndex(m => m.startsWith(name)) : -1
  if (month < 0 || (year !== undefined && !/^\d{4}$/.test(year))) return undefined
  return { year: year ? Number(year) : month > d.getMonth() ? d.getFullYear() - 1 : d.getFullYear(), month }
}

export function monthName(m: { year: number; month: number }): string {
  const n = MONTHS[m.month]!
  return `${n[0]!.toUpperCase()}${n.slice(1)} ${m.year}`
}

export function monthSpan(m: { year: number; month: number }, now: number): Span {
  const from = new Date(m.year, m.month, 1).getTime()
  const to = new Date(m.year, m.month + 1, 1).getTime()
  return { from, to: Math.min(to, now), isOpen: now < to }
}

// ── Sprints ──────────────────────────────────────────────────────────

/** Every sprint the issues mention that has started, oldest first. */
export function sprintsFrom(issues: JiraIssue[]): SprintInfo[] {
  const by = new Map<number, SprintInfo>()
  for (const i of issues) for (const s of i.fields?.customfield_10020 ?? []) if (s.startDate && s.state !== 'future') by.set(s.id, s)
  return [...by.values()].sort((a, b) => Date.parse(a.startDate!) - Date.parse(b.startDate!))
}

/** The sprint asked for: by name, by its number ("23" is Sprint 23), or the open one, else the last to close. */
export function pickSprint(sprints: SprintInfo[], which: string): SprintInfo | undefined {
  const w = which.trim().toLowerCase()
  if (!w) return sprints.find(s => s.state === 'active') ?? sprints[sprints.length - 1]
  if (w === 'last') return [...sprints].reverse().find(s => s.state !== 'active')
  const exact = [...sprints].reverse().find(s => s.name.toLowerCase() === w || s.name.toLowerCase() === `sprint ${w}`)
  return exact ?? (/^\d+$/.test(w) ? [...sprints].reverse().find(s => new RegExp(`(^|\\D)${w}$`).test(s.name)) : undefined)
}

/**
 * When a sprint's money counts: from its start to its close. The hours between two sprints (under a day, usually
 * planning) count in the next one, so no prompt falls between them and a closed sprint never changes.
 */
export function sprintSpan(sprints: SprintInfo[], s: SprintInfo, now: number): Span {
  const start = Date.parse(s.startDate!)
  const before = sprints.filter(x => x.id !== s.id && x.completeDate).map(x => Date.parse(x.completeDate!)).filter(t => t <= start && start - t < DAY_MS)
  const close = s.completeDate ? Date.parse(s.completeDate) : undefined
  return { from: before.length ? Math.max(...before) : start, to: close ?? now, isOpen: close === undefined }
}

// ── Rows ─────────────────────────────────────────────────────────────

export function localDay(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** The same rows the team server's /v1/days gives, from this project's local files. */
export function daysFrom(lines: Line[], span: Span): DayRow[] {
  const by = new Map<string, DayRow>()
  for (const l of lines) {
    if (l.at < span.from || l.at >= span.to) continue
    const day = localDay(l.at)
    const k = JSON.stringify([day, l.ticket, l.model ?? '', l.person])
    const r = by.get(k) ?? { day, ticket: l.ticket, model: l.model ?? '', person: l.person, usd: 0, prompts: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, activeMs: 0 }
    by.set(k, {
      ...r, usd: r.usd + l.usd, prompts: r.prompts + 1, input: r.input + (l.input ?? 0), output: r.output + (l.output ?? 0),
      cacheRead: r.cacheRead + (l.cacheRead ?? 0), cacheWrite: r.cacheWrite + (l.cacheWrite ?? 0), activeMs: r.activeMs + (l.activeMs ?? 0),
      ...(l.testing ? { testingUsd: (r.testingUsd ?? 0) + l.usd, testingPrompts: (r.testingPrompts ?? 0) + 1 } : {}),
    })
  }
  return [...by.values()].sort((a, b) => a.day.localeCompare(b.day))
}

const sum = (rows: DayRow[], f: (r: DayRow) => number) => rows.reduce((n, r) => n + f(r), 0)
const tokensOf = (r: DayRow) => r.input + r.output + r.cacheRead + r.cacheWrite
/** Jira only lets a link in as https, so nothing else can end up behind a task's name. */
const browse = (site: string) => (/^https:\/\/[^\s"'<>]+$/.test(site) ? site.replace(/\/+$/, '') + '/browse/' : '')

// ── The report ───────────────────────────────────────────────────────

export type ReportTask = { key: string; title: string; isDone: boolean; isCarried?: boolean; before?: number; since?: string; total?: number }
export type Brief = { name: string; usd: number; on: number; days: number; done?: number; tasks?: number; isOpen: boolean }
/** Everything the page reads. No names: a report gets forwarded. */
export type ReportData = {
  kind: 'sprint' | 'month'; project: string; name: string; isOpen: boolean; from: string; to: string; jira: string
  tasks: ReportTask[]
  /** day, ticket, model, cost, prompts, worked ms, tokens, tokens reused, cost in Testing, prompts in Testing */
  rows: [string, string, string, number, number, number, number, number, number, number][]
  history: Brief[]
}

export type Period = { name: string; span: Span; issues: SprintIssue[]; rows: DayRow[] }

const doneBy = (i: SprintIssue, span: Span) => i.stage === 'done' && (i.doneAt === undefined || i.doneAt < span.to)

export function brief(p: Period, kind: 'sprint' | 'month'): Brief {
  const own = new Set(p.issues.map(i => i.key))
  const on = sum(p.rows.filter(r => (kind === 'sprint' ? own.has(r.ticket) : r.ticket !== NO_TICKET)), r => r.usd)
  return {
    name: p.name, usd: sum(p.rows, r => r.usd), on, days: (p.span.to - p.span.from) / DAY_MS, isOpen: p.span.isOpen,
    ...(kind === 'sprint' ? { done: p.issues.filter(i => doneBy(i, p.span)).length, tasks: p.issues.length } : {}),
  }
}

/** The page's rows: one per day, ticket and model, whoever did the work. */
function plainRows(rows: DayRow[]): ReportData['rows'] {
  const by = new Map<string, ReportData['rows'][number]>()
  for (const r of rows) {
    const k = JSON.stringify([r.day, r.ticket, r.model])
    const x = by.get(k) ?? [r.day, r.ticket, r.model, 0, 0, 0, 0, 0, 0, 0]
    by.set(k, [x[0], x[1], x[2], x[3] + r.usd, x[4] + r.prompts, x[5] + r.activeMs, x[6] + tokensOf(r), x[7] + r.cacheRead, x[8] + (r.testingUsd ?? 0), x[9] + (r.testingPrompts ?? 0)])
  }
  return [...by.values()]
}

/** A sprint's report. `earlier`: the sprints before it, oldest first. */
export function sprintReport(p: Period & { id: number; raw: JiraIssue[]; startDate: string }, earlier: Period[], project: string, site: string): ReportData {
  const was = new Map<string, number>()
  for (const e of earlier) for (const r of e.rows) was.set(r.ticket, (was.get(r.ticket) ?? 0) + r.usd)
  const start = Date.parse(p.startDate)
  const carried = new Set(p.raw.filter(i => (i.fields?.customfield_10020 ?? []).some(s => s.id !== p.id && s.startDate && Date.parse(s.startDate) < start)).map(i => i.key))
  return {
    kind: 'sprint', project, name: p.name, isOpen: p.span.isOpen, from: localDay(p.span.from), to: localDay(p.span.to - 1), jira: browse(site),
    tasks: p.issues.map(i => ({
      key: i.key, title: i.summary ?? '', isDone: doneBy(i, p.span),
      ...(carried.has(i.key) ? { isCarried: true } : {}), ...(was.get(i.key) ? { before: was.get(i.key)! } : {}),
    })),
    rows: plainRows(p.rows),
    history: [...earlier.map(e => brief(e, 'sprint')).filter(b => b.usd > 0), brief(p, 'sprint')],
  }
}

/**
 * A month's report, for a team without sprints. `issues`: tasks finished that month, in development now, or worked on.
 * `totals`: what each task has cost since Pigment started counting it.
 */
export function monthReport(p: Period, earlier: Period[], totals: Map<string, number>, project: string, site: string): ReportData {
  const spent = new Set(p.rows.map(r => r.ticket))
  const known = new Map(p.issues.map(i => [i.key, i]))
  const finished = (i: SprintIssue) => i.stage === 'done' && i.doneAt !== undefined && i.doneAt >= p.span.from && i.doneAt < p.span.to
  const keys = [...new Set([...p.issues.filter(i => finished(i) || i.stage === 'doing').map(i => i.key), ...[...spent].filter(t => t !== NO_TICKET)])]
  return {
    kind: 'month', project, name: p.name, isOpen: p.span.isOpen, from: localDay(p.span.from), to: localDay(p.span.to - 1), jira: browse(site),
    tasks: keys.map(k => {
      const i = known.get(k)
      return {
        key: k, title: i?.summary ?? '', isDone: !!i && finished(i),
        ...(i?.stage === 'doing' && i.doingSince ? { since: localDay(i.doingSince) } : {}), ...(totals.get(k) ? { total: totals.get(k)! } : {}),
      }
    }),
    rows: plainRows(p.rows),
    history: [...earlier.map(e => brief(e, 'month')).filter(b => b.usd > 0), brief(p, 'month')],
  }
}

// ── By person ────────────────────────────────────────────────────────

export type PersonReport = {
  name: string; usd: number; prompts: number; ms: number; tokens: number; reused: number; done: number; models: Record<string, number>
  /** state: 'other' is a task that isn't this sprint's; '' is one whose state says nothing here. */
  tasks: { key: string; title: string; state: 'done' | 'open' | 'other' | ''; usd: number; prompts: number; ms: number }[]
}
export type PeopleData = { project: string; name: string; isOpen: boolean; from: string; to: string; jira: string; people: PersonReport[] }

/** Each person's tasks and cost, in name order: it shows the work, it doesn't rank anyone. */
export function peopleReport(d: ReportData, rows: DayRow[], titles: Map<string, string> = new Map()): PeopleData {
  const known = new Map(d.tasks.map(t => [t.key, t]))
  const names = [...new Set(rows.map(r => r.person))].sort((a, b) => a.localeCompare(b))
  return {
    project: d.project, name: d.name, isOpen: d.isOpen, from: d.from, to: d.to, jira: d.jira,
    people: names.map(name => {
      const mine = rows.filter(r => r.person === name)
      const models: Record<string, number> = {}
      for (const r of mine) if (r.model) models[r.model] = (models[r.model] ?? 0) + r.usd
      const tasks = [...new Set(mine.map(r => r.ticket))].map(key => {
        const rs = mine.filter(r => r.ticket === key)
        const t = known.get(key)
        const state: PersonReport['tasks'][number]['state'] = key === NO_TICKET ? '' : !t ? 'other' : t.isDone ? 'done' : d.kind === 'sprint' || t.since ? 'open' : ''
        return { key, title: t?.title || titles.get(key) || '', state, usd: sum(rs, r => r.usd), prompts: sum(rs, r => r.prompts), ms: sum(rs, r => r.activeMs) }
      }).sort((a, b) => Number(a.key === NO_TICKET) - Number(b.key === NO_TICKET) || b.usd - a.usd)
      return {
        name, usd: sum(mine, r => r.usd), prompts: sum(mine, r => r.prompts), ms: sum(mine, r => r.activeMs),
        tokens: sum(mine, tokensOf), reused: sum(mine, r => r.cacheRead), done: tasks.filter(t => t.state === 'done').length, models, tasks,
      }
    }),
  }
}

// ── Evolution: sprint reports, side by side ──────────────────────────

/** As many sprints as a bar chart still reads well with. */
export const MAX_EVOLUTION = 6

export type SprintPeriod = Period & { id: number; raw: JiraIssue[]; startDate: string }
export type LeftOut = { name: string; why: 'early' | 'overlap' }
/** One sprint's report as the page compares it. `at`: when its money started counting. */
export type EvolutionSprint = Omit<ReportData, 'history'> & { id: number; at: number; days: number }
/** `who`: one entry with no name for the team, or one per person in name order. */
export type EvolutionData = {
  project: string; isPeople: boolean; counted: string; max: number; left: LeftOut[]
  who: { name: string; sprints: EvolutionSprint[] }[]
}

/**
 * The sprints that can be compared, oldest first: counted from their first day, and not overlapping the one before,
 * so no prompt counts in two of them. `firstAt`: the first prompt Pigment counted in this project.
 */
export function comparable(sprints: SprintInfo[], firstAt: number, now: number): { fit: SprintInfo[]; left: LeftOut[] } {
  const fit: SprintInfo[] = []
  const left: LeftOut[] = []
  let end = 0
  for (const s of sprints) {
    const span = sprintSpan(sprints, s, now)
    if (span.from < firstAt) { left.push({ name: s.name, why: 'early' }); continue }
    if (span.from < end) { left.push({ name: s.name, why: 'overlap' }); continue }
    fit.push(s)
    end = span.to
  }
  return { fit: fit.slice(-MAX_EVOLUTION), left }
}

/** The team's sprints, or each person's, built from the same report `/pigment sprint` makes. `periods`: oldest first. */
export function evolutionReport(periods: SprintPeriod[], left: LeftOut[], firstAt: number, project: string, site: string, isPeople: boolean): EvolutionData {
  const sprints = (person?: string): EvolutionSprint[] => {
    const mine = periods.map(p => (person === undefined ? p : { ...p, rows: p.rows.filter(r => r.person === person) }))
    return mine.map((p, i) => {
      const { history: _, ...report } = sprintReport(p, mine.slice(0, i), project, site)
      return { ...report, id: p.id, at: p.span.from, days: (p.span.to - p.span.from) / DAY_MS }
    }).filter(r => r.rows.length > 0)
  }
  const names = [...new Set(periods.flatMap(p => p.rows.map(r => r.person)))].sort((a, b) => a.localeCompare(b))
  return {
    project, isPeople, counted: localDay(firstAt), max: MAX_EVOLUTION, left,
    who: isPeople ? names.map(name => ({ name, sprints: sprints(name) })) : [{ name: '', sprints: sprints() }],
  }
}

/** One row per task from the day rows: what it cost in the period, whoever worked on it. */
type RowCost = { ticket: string; usd: number; prompts: number; activeMs: number; models: Record<string, number>; modelPrompts: Record<string, number>; testingUsd: number; testingPrompts: number }
export function costsFrom(rows: DayRow[]): RowCost[] {
  const by = new Map<string, RowCost>()
  for (const r of rows) {
    const t = by.get(r.ticket) ?? { ticket: r.ticket, usd: 0, prompts: 0, activeMs: 0, models: {}, modelPrompts: {}, testingUsd: 0, testingPrompts: 0 }
    by.set(r.ticket, {
      ...t, usd: t.usd + r.usd, prompts: t.prompts + r.prompts, activeMs: t.activeMs + r.activeMs,
      models: r.model ? { ...t.models, [r.model]: (t.models[r.model] ?? 0) + r.usd } : t.models,
      modelPrompts: r.model ? { ...t.modelPrompts, [r.model]: (t.modelPrompts[r.model] ?? 0) + r.prompts } : t.modelPrompts,
      testingUsd: t.testingUsd + (r.testingUsd ?? 0), testingPrompts: t.testingPrompts + (r.testingPrompts ?? 0),
    })
  }
  return [...by.values()]
}

/** A report's template with the shared look in it: every report carries its own copy, so the saved page works alone. */
export function brandPage(template: string, css: string): string {
  return template.split('/*BRAND*/').join(css)
}

/** The page: its template with the data in it. `<` is escaped, so no title can close the script it sits in. */
export function fillPage(template: string, data: ReportData | PeopleData | EvolutionData): string {
  return template.split('/*DATA*/').join(JSON.stringify(data).replace(/</g, '\\u003c'))
}
