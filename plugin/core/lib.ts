// The core: what Pigment counts and how it says it, whichever tool the work was done in.
// Pure, and free of any tool: no `$`, no Claude Code or Codex import. Files here import only each
// other, so plain Node runs them as they are (core/test.mjs holds that).
import type { Ledger, LiveSession, PersonCost, PersonTask, PromptCost, Signal, TaskCost, Tool } from './types'
// @ts-ignore plain Node needs the extension; the types come through all the same
import { isWithin, lastName } from './system.ts'

export const NO_TICKET = 'No ticket'

/** Context fill (percent of the way to compaction, else of the window) from which answers tend to get less sharp. */
export const LONG_PERCENT = 65

/**
 * How full the conversation is, as a percentage of where it stops: the session's own compaction point when
 * Claude Code compacts it (its setting, e.g. 400K on a 1M model), else the model's window.
 */
export function fillPercent(context: { tokens?: number; percent?: number }, compactAt: number | undefined): number | undefined {
  if (compactAt && compactAt > 0 && context.tokens !== undefined) return Math.round((context.tokens / compactAt) * 100)
  return context.percent
}

/** The fill line: against compaction when the session compacts, else against the window. */
export function fillText(percent: number, compactAt: number | undefined): string {
  return compactAt ? `Conversation ${Math.round(percent)}% of the way to compacting` : `Conversation ${Math.round(percent)}% full`
}
/** Last three prompts cost at least this many times the first three. */
export const CLIMB_RATIO = 2
/** A prompt read at least this many input tokens with under this share from the cache. */
export const REREAD_TOKENS = 30_000
export const REREAD_SHARE = 0.4
/** A session counts as working now if it did something in this window. */
export const LIVE_MS = 10 * 60_000
/** A gap between prompts up to this long is reading and thinking, and counts as work; longer is a pause. */
export const IDLE_MS = 15 * 60_000
/** An open session silent this long is worth a look; past QUIET_MAX_MS it's left alone (probably forgotten). */
export const QUIET_MS = 45 * 60_000
export const QUIET_MAX_MS = 12 * 3_600_000

/** Active time for one prompt: the turn, plus the gap before it when it's short enough to be thinking. */
export function activeFor(submitAt: number, endAt: number, lastEndAt: number | undefined): number {
  const turn = Math.max(0, endAt - submitAt)
  const gap = lastEndAt === undefined ? Infinity : submitAt - lastEndAt
  return turn + (gap >= 0 && gap <= IDLE_MS ? gap : 0)
}

/** Every list of people goes by name, never by cost, time or tasks: Pigment doesn't rank anyone. */
const byName = (a: { person: string }, b: { person: string }) => a.person.localeCompare(b.person)

/** Open sessions that have gone quiet: not ended, silent for QUIET_MS, but not for half a day. */
export function quietFrom(sessions: LiveSession[], now: number): LiveSession[] {
  return sessions
    .filter(s => s.endedAt === undefined && now - s.lastAt >= QUIET_MS && now - s.lastAt < QUIET_MAX_MS && s.ticket !== NO_TICKET)
    .sort((a, b) => byName(a, b) || a.lastAt - b.lastAt)
}

/** Quiet sessions worth a word: only while their task is still open. A task that's done needs no more work, whatever its session left behind. */
export function openQuiet(quiet: LiveSession[], tasks: TaskCost[]): LiveSession[] {
  const done = new Set(tasks.filter(t => t.stage === 'done' || t.doneAt !== undefined).map(t => t.ticket))
  return quiet.filter(s => !done.has(s.ticket))
}

/** Which session moved a folder's branch, and to what: kept per folder, so a session starting there knows whose task it is. */
export type BranchOwner = { ticket: string; session: string; at: number }

/** How long a session that said nothing more is still taken to be open, for who holds a branch. */
export const HOLD_MS = 4 * 3_600_000

/** A command that may move the branch, so Pigment compares it before and after. */
export function mayMoveBranch(command: string): boolean {
  return /\b(git|gh)\b/.test(command)
}

/** A checkout or switch naming the branch already checked out: a session saying it is working on that branch too. */
export function claimsBranch(command: string, branch: string): boolean {
  if (!branch) return false
  const name = branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`\\bgit\\s+(checkout|switch)\\b[^;&|]*\\s${name}(\\s|$|[;&|])`).test(command)
}

/**
 * The task a session takes from its folder's branch when it starts (or Pigment reloads). Two sessions share a
 * checkout's branch, so the branch is this session's when it moved the branch there itself, when the session
 * that did has closed, or, with no record of who moved it, when no other session is open in this folder.
 * Unsure, it takes none: a task left out beats a task counted on the wrong one. `heldBy` is the branch's ticket.
 */
export function ticketFor(
  branchTicket: string, me: string, owner: BranchOwner | undefined, sessions: LiveSession[], now: number,
): { ticket: string; heldBy?: string } {
  if (branchTicket === NO_TICKET) return { ticket: NO_TICKET }
  const isOpen = (id: string, fallbackAt: number) => {
    const s = sessions.find(x => x.session === id)
    if (s) return s.endedAt === undefined && now - s.lastAt < HOLD_MS
    return now - fallbackAt < HOLD_MS
  }
  if (owner && owner.ticket === branchTicket) {
    if (owner.session === me || !isOpen(owner.session, owner.at)) return { ticket: branchTicket }
    return { ticket: NO_TICKET, heldBy: branchTicket }
  }
  const other = sessions.find(s => s.session !== me && s.endedAt === undefined && now - s.lastAt < HOLD_MS)
  return other ? { ticket: NO_TICKET, heldBy: branchTicket } : { ticket: branchTicket }
}

export function ticketFrom(branch: string): string {
  const name = branch.trim().replace(/^(feature|bugfix|fix|hotfix)\//, '')
  const jira = /^([A-Z][A-Z0-9]{1,9}-\d+)(\b|[-_])/.exec(name)
  if (jira) return jira[1] ?? NO_TICKET
  const issue = /^#?(\d+)[-_]/.exec(name)
  if (issue) return '#' + issue[1]
  return NO_TICKET
}

/** Whether a session rooted at `root` is one to measure, given the configured folder. */
export function isInside(root: string, folder: string): boolean {
  const f = folder.trim()
  return f === '' || isWithin(root, f)
}

const avg = (xs: PromptCost[]) => xs.reduce((n, x) => n + x.usd, 0) / xs.length

/** Why a fresh start would help now. */
export function signalsFor(w: { contextPercent?: number; prompts: PromptCost[] }): Signal[] {
  const out: Signal[] = []
  if ((w.contextPercent ?? 0) >= LONG_PERCENT) out.push('long')
  const p = w.prompts
  if (p.length >= 6) {
    const early = avg(p.slice(0, 3))
    const late = avg(p.slice(-3))
    if (early > 0 && late >= CLIMB_RATIO * early && late >= 0.05) out.push('climbing')
  }
  const last = p[p.length - 1]
  if (last) {
    const read = last.input + last.cacheRead + last.cacheWrite
    if (read >= REREAD_TOKENS && last.cacheRead / read < REREAD_SHARE) out.push('rereading')
  }
  return out
}

/** How many times the last three prompts cost, on average, against the first three; 0 before six prompts. */
export function climbRatio(prompts: PromptCost[]): number {
  if (prompts.length < 6) return 0
  const early = avg(prompts.slice(0, 3))
  return early > 0 ? avg(prompts.slice(-3)) / early : 0
}

export function reasonText(signals: Signal[], prompts: PromptCost[]): string {
  if (signals.includes('long')) return 'This conversation has grown long. From here, answers can get less sharp.'
  if (signals.includes('climbing')) {
    const times = Math.round(avg(prompts.slice(-3)) / avg(prompts.slice(0, 3)))
    return `Each prompt now costs about ${times} times what it did at the start.`
  }
  return 'The last prompt had to re-read most of the conversation, which costs more.'
}

export function usd(n: number): string {
  if (n > 0 && n < 0.01) return '<$0.01'
  return '$' + n.toFixed(2)
}

export function tokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M'
  if (n >= 1_000) return Math.round(n / 1_000) + 'k'
  return String(n)
}

export function ago(ms: number): string {
  const m = Math.round(ms / 60_000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min ago`
  return `${Math.round(m / 60)} h ago`
}

export const emptyLedger = (): Ledger => ({ tasks: {}, sessions: {} })

/** Adds one prompt to the ledger: its task's total and its session's running cost. */
/** Adds a cost to a model's share; a prompt with no model adds nothing. */
export function addModel(models: Record<string, number> | undefined, model: string | undefined, usd: number): Record<string, number> | undefined {
  if (!model) return models
  return { ...models, [model]: (models?.[model] ?? 0) + usd }
}

/** One more prompt on a task: its cost, its model's share, and the Testing part. */
export function countPrompt(t: TaskCost, usd: number, model: string | undefined, isTesting: boolean | undefined): TaskCost {
  const models = addModel(t.models, model, usd)
  const modelPrompts = addModel(t.modelPrompts, model, 1)
  return {
    ...t, usd: t.usd + usd, prompts: t.prompts + 1,
    ...(models ? { models } : {}), ...(modelPrompts ? { modelPrompts } : {}),
    ...(isTesting ? { testingUsd: (t.testingUsd ?? 0) + usd, testingPrompts: (t.testingPrompts ?? 0) + 1 } : {}),
  }
}

/** "Opus 5.5 · 310 prompts · $92.10", one line per model, the costliest first, over the given tasks. */
export function modelLines(tasks: TaskCost[]): string[] {
  const by = new Map<string, { usd: number; prompts: number }>()
  for (const t of tasks) {
    for (const [id, v] of Object.entries(t.models ?? {})) {
      const m = by.get(modelName(id)) ?? { usd: 0, prompts: 0 }
      by.set(modelName(id), { usd: m.usd + v, prompts: m.prompts + (t.modelPrompts?.[id] ?? 0) })
    }
  }
  return [...by.entries()].sort((a, b) => b[1].usd - a[1].usd || a[0].localeCompare(b[0]))
    .map(([name, m]) => [name, m.prompts ? `${m.prompts} ${m.prompts === 1 ? 'prompt' : 'prompts'}` : '', usd(m.usd)].filter(Boolean).join(' · '))
}

export function addPrompt(l: Ledger, row: PromptCost, session: string, person: string, sessionUsd: number): Ledger {
  const t = countPrompt(l.tasks[row.ticket] ?? { ticket: row.ticket, usd: 0, prompts: 0, lastAt: 0 }, row.usd, row.model, row.testing)
  return {
    tasks: { ...l.tasks, [row.ticket]: { ...t, lastAt: row.at, firstAt: t.firstAt ?? row.at, activeMs: (t.activeMs ?? 0) + row.activeMs } },
    sessions: { ...l.sessions, [session]: { session, person, ticket: row.ticket, usd: sessionUsd, lastAt: row.at, ...(row.model ? { model: row.model } : {}) } },
  }
}

/** "Opus 5.5" from claude-opus-5-5 (a date or a [1m] after it is left out), "GPT-6.3 Astra" from gpt-6.3-astra; any other id as it is. */
export function modelName(id: string): string {
  const gpt = /^gpt-(\d+(?:\.\d+)?)((?:-[a-z]+)*)(?:-\d{4}-\d{2}-\d{2})?$/.exec(id)
  if (gpt) return `GPT-${gpt[1]}${gpt[2]!.replace(/-([a-z])/g, (_, c: string) => ' ' + c.toUpperCase())}`
  const m = /(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?=$|[-@\[])/i.exec(id)
  if (!m) return id
  const family = m[1]!.charAt(0).toUpperCase() + m[1]!.slice(1).toLowerCase()
  return `${family} ${m[2]}${m[3] ? '.' + m[3] : ''}`
}

/** "Opus 5.5" for one model; "Opus 5.5 80% · Sonnet 5.5 20%" by share of cost for several. */
export function modelsText(models: Record<string, number> | undefined): string {
  const named = new Map<string, number>()
  for (const [id, n] of Object.entries(models ?? {})) named.set(modelName(id), (named.get(modelName(id)) ?? 0) + n)
  const rows = [...named.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  if (rows.length <= 1) return rows[0]?.[0] ?? ''
  const total = rows.reduce((n, [, v]) => n + v, 0)
  if (total <= 0) return rows.map(([name]) => name).join(' · ')
  return rows.map(([name, v]) => `${name} ${Math.round((v / total) * 100)}%`).join(' · ')
}

/** Keeps the ledger small: sessions idle for a week are dropped. Tasks stay. */
export function prune(l: Ledger, now: number): Ledger {
  const keep = Object.fromEntries(Object.entries(l.sessions).filter(([, s]) => now - s.lastAt < 7 * 24 * 3_600_000))
  return { ...l, sessions: keep }
}

export function liveFrom(sessions: LiveSession[], now: number): LiveSession[] {
  return sessions.filter(s => s.endedAt === undefined && now - s.lastAt < LIVE_MS).sort((a, b) => byName(a, b) || b.lastAt - a.lastAt)
}

/**
 * The sprint's rows: every sprint ticket (zero if nothing was spent on it yet) with its cost,
 * then any spending on tickets outside the sprint list ("No ticket" included) when it has one.
 * Without a sprint list, the tasks with activity in the last two weeks.
 */
export type SprintIssue = { key: string; summary?: string; startedAt?: number; doneAt?: number; estimateMs?: number; stage?: 'todo' | 'doing' | 'done'; assignee?: string; doingSince?: number }

/** Tasks that need a look first, then the most expensive. */
function byAttention(now: number) {
  const rank = (t: TaskCost) => ({ over: 0, near: 1 })[timeFor(t, now)?.look ?? 'none' as never] ?? 2
  return (a: TaskCost, b: TaskCost) => rank(a) - rank(b) || b.usd - a.usd
}

export function sprintRows(costs: TaskCost[], sprint: SprintIssue[] | null, now: number): TaskCost[] {
  const byKey = new Map(costs.map(c => [c.ticket, c]))
  if (sprint) {
    const rows: TaskCost[] = sprint.map(s => {
      const c = byKey.get(s.key) ?? { ticket: s.key, usd: 0, prompts: 0, lastAt: 0 }
      return { ...c, summary: s.summary, startedAt: s.startedAt, doneAt: s.doneAt, estimateMs: s.estimateMs, stage: s.stage, assignee: s.assignee, doingSince: s.doingSince }
    })
    const none = byKey.get(NO_TICKET)
    if (none && none.usd > 0) rows.push(none)
    return rows.sort(byAttention(now))
  }
  return costs.filter(c => now - c.lastAt < 14 * 24 * 3_600_000).sort((a, b) => b.lastAt - a.lastAt)
}

// ── Where the numbers live ─────────────────────────────────────────────

/** Where a project keeps its choice, and the .gitignore that keeps local numbers out of git. */
export const CONFIG_FILE = '.pigment/config.json'
export const LOCAL_GITIGNORE = '# Pigment: the numbers stay on this computer\n*.jsonl\n'

/** `.pigment/config.json`, committed with the project: shared, never secret. */
export type ProjectConfig = {
  version: 1
  storage: 'local' | 'folder' | 'cloud'
  /** With 'folder': the name of the project's folder inside the one the team shares (core/folder.ts). */
  folder?: string
  provider?: 'cloudflare'
  serverUrl?: string
  jira?: { site: string; project: string }
}

/** The view a /pigment argument asks for: "manager", "developer" (or "dev", "work"); else none. */
export function viewFrom(args: string): 'manager' | 'developer' | undefined {
  const word = args.trim().toLowerCase()
  if (word === 'manager') return 'manager'
  if (word === 'developer' || word === 'dev' || word === 'work') return 'developer'
  return undefined
}

/** How a person appears to the team: their Pigment name, else the name in their git settings, else "me". */
export function personName(setting: string | undefined, gitName: string): string {
  return (setting ?? '').trim() || gitName.trim().slice(0, 80) || 'me'
}

/** The pane's title: the project first, so it's always clear whose numbers these are. */
export function paneTitle(role: 'developer' | 'manager', root: string, sprintName?: string): string {
  const project = lastName(root)
  const view = role === 'developer' ? 'Your work' : sprintName || 'The sprint'
  return ['Pigment', project, view].filter(Boolean).join(' · ')
}

/** What this session can do with the numbers right now. */
export type StorageStatus = 'unchosen' | 'local' | 'folder' | 'folder-needs-path' | 'cloud' | 'cloud-needs-key'

/** A folder name Pigment gives: it becomes part of a path, and the file it comes from is the project's. */
export const isFolderId = (name: unknown): name is string => typeof name === 'string' && /^pigment-[a-z0-9-]{1,60}$/.test(name)

export function parseConfig(text: string | null): ProjectConfig | null {
  if (!text) return null
  try {
    const c = JSON.parse(text) as Partial<ProjectConfig>
    if (c.storage !== 'local' && c.storage !== 'folder' && c.storage !== 'cloud') return null
    const folder = c.storage === 'folder' ? c.folder : undefined
    if (c.storage === 'folder' && !isFolderId(folder)) return null
    const serverUrl = typeof c.serverUrl === 'string' ? c.serverUrl.trim().replace(/\/+$/, '') : undefined
    const jira = c.jira && typeof c.jira.site === 'string' && typeof c.jira.project === 'string' ? c.jira : undefined
    return { version: 1, storage: c.storage, ...(folder ? { folder } : {}), provider: c.provider === 'cloudflare' ? 'cloudflare' : undefined, serverUrl, jira }
  } catch {
    return null
  }
}

/** `hasFolder`: the project's shared folder is on this computer, and there right now. */
export function statusFor(config: ProjectConfig | null, settings: { serverUrl: string; teamKey: string; hasFolder?: boolean }): StorageStatus {
  const serverUrl = config?.serverUrl || settings.serverUrl
  const storage = config?.storage ?? (settings.serverUrl ? 'cloud' : undefined)
  if (!storage) return 'unchosen'
  if (storage === 'local') return 'local'
  if (storage === 'folder') return settings.hasFolder ? 'folder' : 'folder-needs-path'
  return serverUrl && settings.teamKey ? 'cloud' : 'cloud-needs-key'
}

export function slug(name: string): string {
  return name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'me'
}

/** One line of a local `.pigment/<person>-<yyyy-mm>.jsonl` file: numbers only. */
export type Line = {
  at: number; session: string; person: string; ticket: string; usd: number
  input: number; output: number; cacheRead: number; cacheWrite: number
  activeMs: number
  model?: string
  /** Where the work was done; a line without it is from before Pigment counted anywhere but Claude Code. */
  tool?: Tool
  /** Sent once its task had reached Testing. */
  testing?: true
}

export function toLine(row: PromptCost, session: string, person: string, tool: Tool): Line {
  return {
    at: row.at, session, person, tool, ticket: row.ticket, usd: row.usd,
    input: row.input, output: row.output, cacheRead: row.cacheRead, cacheWrite: row.cacheWrite,
    activeMs: row.activeMs,
    ...(row.model ? { model: row.model } : {}),
    ...(row.testing ? { testing: true as const } : {}),
  }
}

/**
 * A person's local file for the month. Each tool writes its own: adding a line rewrites the whole file, so two
 * tools on one file could lose each other's lines. Whoever reads takes every .jsonl in the folder.
 */
export function fileFor(person: string, at: number, tool: Tool = 'claude-code'): string {
  return `.pigment/${slug(person)}-${new Date(at).toISOString().slice(0, 7)}${tool === 'claude-code' ? '' : `.${tool}`}.jsonl`
}

/** The lines by the file each belongs in. */
export function linesByFile(person: string, lines: Line[]): Map<string, Line[]> {
  const byFile = new Map<string, Line[]>()
  for (const l of lines) {
    const file = fileFor(person, l.at, l.tool)
    byFile.set(file, [...(byFile.get(file) ?? []), l])
  }
  return byFile
}

/** A local file's text with these lines added, one per row, even when its last row was left without a line break. */
export function withLines(before: string, lines: Line[]): string {
  const sep = before === '' || before.endsWith('\n') ? '' : '\n'
  return before + sep + lines.map(l => JSON.stringify(l)).join('\n') + '\n'
}

/** A request that gives the team server numbers. */
export function teamPost(teamKey: string, body: unknown): { method: 'POST'; headers: Record<string, string>; body: string } {
  return { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${teamKey}` }, body: JSON.stringify(body) }
}

/**
 * Puts waiting lines in the chosen place, in order, and returns those that still wait: all of them while nothing is
 * chosen or the key is missing, and from the first the team server or the shared folder didn't take.
 */
export async function deliver(
  waiting: Line[], status: StorageStatus,
  to: { append: (lines: Line[]) => Promise<void>; post: (line: Line) => Promise<boolean> },
): Promise<Line[]> {
  if (waiting.length === 0) return []
  if (status === 'local') {
    await to.append(waiting)
    return []
  }
  if (status === 'folder') {
    // One file at a time, so what is written is known when the folder goes away halfway.
    const file = (l: Line) => fileFor(l.person, l.at, l.tool)
    for (let from = 0, end = 0; from < waiting.length; from = end) {
      while (end < waiting.length && file(waiting[end]!) === file(waiting[from]!)) end++
      try { await to.append(waiting.slice(from, end)) } catch { return waiting.slice(from) }
    }
    return []
  }
  if (status !== 'cloud') return waiting
  for (let i = 0; i < waiting.length; i++) {
    if (!(await to.post(waiting[i]!))) return waiting.slice(i)
  }
  return []
}

/** Reads JSONL text, skipping any line that does not parse (a half-written last line). */
export function parseLines(text: string): Line[] {
  const out: Line[] = []
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue
    try {
      const l = JSON.parse(raw) as Line
      if (typeof l.usd === 'number' && typeof l.ticket === 'string') out.push(l)
    } catch { /* skip */ }
  }
  return out
}

/** Task totals and recent sessions from local lines (every person's files in the folder). */
export function fromLines(lines: Line[]): { tasks: TaskCost[]; sessions: LiveSession[] } {
  const tasks = new Map<string, TaskCost>()
  const sessions = new Map<string, LiveSession>()
  for (const l of lines) {
    const t = countPrompt(tasks.get(l.ticket) ?? { ticket: l.ticket, usd: 0, prompts: 0, lastAt: 0 }, l.usd, l.model, l.testing)
    tasks.set(l.ticket, { ...t, lastAt: Math.max(t.lastAt, l.at), firstAt: Math.min(t.firstAt ?? l.at, l.at), activeMs: (t.activeMs ?? 0) + (l.activeMs ?? 0) })
    const s = sessions.get(l.session) ?? { session: l.session, person: l.person, ticket: l.ticket, usd: 0, lastAt: 0 }
    const isLatest = l.at >= s.lastAt
    sessions.set(l.session, { ...s, ticket: isLatest ? l.ticket : s.ticket, usd: s.usd + l.usd, lastAt: Math.max(s.lastAt, l.at), ...(isLatest && l.model ? { model: l.model } : {}) })
  }
  return { tasks: [...tasks.values()], sessions: [...sessions.values()] }
}

/** Per person and task, from local lines: the same shape the team server's /v1/people gives. */
export function peopleFrom(lines: Line[]): PersonTask[] {
  const rows = new Map<string, PersonTask>()
  for (const l of lines) {
    const k = `${l.person}\u0000${l.ticket}\u0000${l.model ?? ''}`
    const r = rows.get(k) ?? { person: l.person, ticket: l.ticket, ...(l.model ? { model: l.model } : {}), usd: 0, prompts: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, activeMs: 0 }
    rows.set(k, {
      ...r, usd: r.usd + l.usd, prompts: r.prompts + 1, input: r.input + (l.input ?? 0), output: r.output + (l.output ?? 0),
      cacheRead: r.cacheRead + (l.cacheRead ?? 0), cacheWrite: r.cacheWrite + (l.cacheWrite ?? 0), activeMs: r.activeMs + (l.activeMs ?? 0),
    })
  }
  return [...rows.values()]
}

/** Each person's totals over the given tasks, in name order: people are never ranked. */
export function peopleCost(rows: PersonTask[], tickets: string[], doneTickets?: string[]): PersonCost[] {
  const wanted = new Set(tickets)
  const by = new Map<string, PersonCost & { seen: Set<string> }>()
  for (const r of rows) {
    if (!wanted.has(r.ticket)) continue
    const p = by.get(r.person) ?? { person: r.person, usd: 0, prompts: 0, activeMs: 0, tasks: 0, tokens: 0, cacheRead: 0, models: {}, seen: new Set<string>() }
    p.seen.add(r.ticket)
    by.set(r.person, {
      ...p, usd: p.usd + (r.usd ?? 0), prompts: p.prompts + (r.prompts ?? 0), activeMs: p.activeMs + (r.activeMs ?? 0),
      tokens: p.tokens + (r.input ?? 0) + (r.output ?? 0) + (r.cacheRead ?? 0) + (r.cacheWrite ?? 0),
      cacheRead: p.cacheRead + (r.cacheRead ?? 0), tasks: p.seen.size, models: addModel(p.models, r.model, r.usd ?? 0) ?? p.models,
    })
  }
  const isDone = new Set(doneTickets)
  return [...by.values()].map(({ seen, ...p }) => ({ ...p, ...(doneTickets ? { tasks: [...seen].filter(t => t !== NO_TICKET).length, done: [...seen].filter(t => isDone.has(t)).length } : {}) })).sort(byName)
}

// ── Time per task ─────────────────────────────────────────────────────

/** From this share of its estimate, a task is worth a look. */
export const NEAR_SHARE = 0.8

export type TaskTime = { elapsedMs: number; isOpen: boolean; look: 'over' | 'near' | null }

/** Time worked on the task in sessions (not the clock on the wall), and whether it needs a look. */
export function timeFor(t: TaskCost, _now: number): TaskTime | null {
  if (!t.activeMs) return null
  const isOpen = t.doneAt === undefined
  const elapsedMs = t.activeMs
  let look: TaskTime['look'] = null
  if (isOpen && t.estimateMs && t.estimateMs > 0) {
    if (elapsedMs >= t.estimateMs) look = 'over'
    else if (elapsedMs >= NEAR_SHARE * t.estimateMs) look = 'near'
  }
  return { elapsedMs, isOpen, look }
}

/** 45m, 5h, 2h 10m, 3d 4h. */
export function duration(ms: number): string {
  const m = Math.round(ms / 60_000)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return m % 60 >= 5 ? `${h}h ${m % 60}m` : `${h}h`
  const d = Math.floor(h / 24)
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`
}

/** The task's time as a manager reads it: "5h of 6h", "2h", "3h, done". */
export function timeText(t: TaskCost, now: number): string {
  const time = timeFor(t, now)
  if (!time) return ''
  const used = duration(time.elapsedMs)
  if (!time.isOpen) return `${used} worked, done`
  return t.estimateMs ? `${used} of ${duration(t.estimateMs)}` : used
}

/** The sentence above the list when tasks need a look. */
export function lookText(tasks: TaskCost[], now: number): string | null {
  const flagged = tasks.filter(t => timeFor(t, now)?.look)
  if (flagged.length === 0) return null
  const t = flagged[0]!
  const time = timeFor(t, now)!
  const what = time.look === 'over'
    ? `${t.ticket} has gone past its ${duration(t.estimateMs!)}: ${duration(time.elapsedMs)} so far.`
    : `${t.ticket} has used ${duration(time.elapsedMs)} of its ${duration(t.estimateMs!)}.`
  return flagged.length === 1 ? what : `${what} ${flagged.length - 1} more ${flagged.length === 2 ? 'task needs' : 'tasks need'} a look too.`
}

/**
 * The tasks in development now. From Jira: its in-progress statuses. Without Jira: open tasks
 * worked on in the last three days. Those that need a look first, then the longest running.
 */
export function inDevelopment(tasks: TaskCost[], now: number, hasStages: boolean): TaskCost[] {
  const doing = hasStages
    ? tasks.filter(t => t.stage === 'doing')
    : tasks.filter(t => t.ticket !== NO_TICKET && t.doneAt === undefined && now - t.lastAt < 3 * 24 * 3_600_000)
  const rank = (t: TaskCost) => ({ over: 0, near: 1 })[timeFor(t, now)?.look ?? 'none' as never] ?? 2
  return doing.sort((a, b) => rank(a) - rank(b) || (timeFor(b, now)?.elapsedMs ?? 0) - (timeFor(a, now)?.elapsedMs ?? 0))
}

// ── Jira ──────────────────────────────────────────────────────────────

export type JiraIssue = {
  key: string
  fields?: {
    summary?: string
    status?: { statusCategory?: { key?: string } }
    resolutiondate?: string | null
    timeoriginalestimate?: number | null
    /** When the status category last changed: Jira's own field, there when the changelog isn't. */
    statuscategorychangedate?: string | null
    assignee?: { displayName?: string } | null
    /** The Sprint field (customfield_10020 on Jira Cloud). */
    customfield_10020?: { id: number; name: string; state?: string; startDate?: string; endDate?: string; completeDate?: string | null }[] | null
  }
  changelog?: { histories?: { created: string; items?: { field?: string }[] }[] }
}

/** Started: the first time it left its first status. Done: resolved (or its last status change) once in a done status. */
export function sprintIssue(i: JiraIssue): SprintIssue {
  const moves = (i.changelog?.histories ?? [])
    .filter(h => (h.items ?? []).some(it => it.field === 'status'))
    .map(h => Date.parse(h.created))
    .filter(n => !Number.isNaN(n))
    .sort((a, b) => a - b)
  const category = i.fields?.status?.statusCategory?.key
  const isDone = category === 'done'
  const resolved = i.fields?.resolutiondate ? Date.parse(i.fields.resolutiondate) : NaN
  const estimate = i.fields?.timeoriginalestimate
  const categoryAt = i.fields?.statuscategorychangedate ? Date.parse(i.fields.statuscategorychangedate) : NaN
  return {
    key: i.key,
    summary: i.fields?.summary,
    // Without the changelog (the Atlassian connector), a task in progress started when it entered that category.
    startedAt: moves[0] ?? (category === 'indeterminate' && i.fields?.statuscategorychangedate ? Date.parse(i.fields.statuscategorychangedate) : undefined),
    // Resolved, else its last status move, else (through the connector) when it entered the done category.
    doneAt: isDone ? (Number.isNaN(resolved) ? moves[moves.length - 1] ?? (Number.isNaN(categoryAt) ? undefined : categoryAt) : resolved) : undefined,
    estimateMs: typeof estimate === 'number' && estimate > 0 ? estimate * 1000 : undefined,
    stage: isDone ? 'done' : category === 'indeterminate' ? 'doing' : 'todo',
    assignee: i.fields?.assignee?.displayName || undefined,
    // When it last entered development: Jira's category change, else its last status move.
    doingSince: category === 'indeterminate' ? (Number.isNaN(categoryAt) ? moves[moves.length - 1] : categoryAt) : undefined,
  }
}


/** The open sprint, read off the issues' Sprint field. */
export function openSprintFrom(issues: JiraIssue[]): { id: number; name: string; startDate?: string; endDate?: string } | null {
  for (const i of issues) {
    const s = (i.fields?.customfield_10020 ?? []).find(x => x.state === 'active')
    if (s) return { id: s.id, name: s.name, startDate: s.startDate, endDate: s.endDate }
  }
  return null
}

/** KAN-55 → KAN; anything else has no Jira project. */
export function projectFrom(ticket: string): string | undefined {
  return /^([A-Z][A-Z0-9]{1,9})-\d+$/.exec(ticket)?.[1]
}

/** Jira's own way of writing time spent: "5h 10m", "6m". */
export function timeSpentText(seconds: number): string {
  const m = Math.max(1, Math.round(seconds / 60))
  const h = Math.floor(m / 60)
  return h ? (m % 60 ? `${h}h ${m % 60}m` : `${h}h`) : `${m}m`
}

// ── Jira worklog ─────────────────────────────────────────────────────

/** Worked time is logged from this many minutes; less isn't worth a worklog. */
export const MIN_LOG_MS = 5 * 60_000

/**
 * The task the offer to log time is about: the session's own task, or, while it has none (between tasks),
 * the last one it worked on. Starting another task is what moves the offer on.
 */
export function logTarget(ticket: string, lastTicket: string | undefined): string | undefined {
  if (ticket !== NO_TICKET) return ticket
  return lastTicket
}

/** Whether an offer still belongs to the session: its own task, or any while it has none. */
export function keepsOffer(offerTicket: string | undefined, ticket: string): boolean {
  return offerTicket !== undefined && (offerTicket === ticket || ticket === NO_TICKET)
}

/**
 * How much to offer to log, or nothing. Time already logged is left out; after "Not now", the offer
 * comes back only once at least MIN_LOG_MS more was worked on the task than when it was declined.
 */
export function logOfferMs(worked: number, logged: number, declinedAt: number | undefined): number | undefined {
  const ms = worked - logged
  if (ms < MIN_LOG_MS) return undefined
  if (declinedAt !== undefined && worked - declinedAt < MIN_LOG_MS) return undefined
  return ms
}

/** The status a task's time is logged at (`Testing` by default), matched without case; Done counts too. */
export function isLogStatus(name: string, category: string | undefined, logOn: string): boolean {
  return name.trim().toLowerCase() === logOn.trim().toLowerCase() || category === 'done'
}

/** Jira's `started` format: 2026-11-20T10:00:00.000+0000. */
export function jiraStarted(ms: number): string {
  return new Date(ms).toISOString().replace('Z', '+0000')
}

/** Jira takes whole minutes; round to the nearest, at least one. */
export function worklogSeconds(ms: number): number {
  return Math.max(60, Math.round(ms / 60_000) * 60)
}

// ── Sprint summary ───────────────────────────────────────────────────

export function sprintSlug(name: string): string {
  return slug(name) || 'sprint'
}

/** A plain Markdown summary of a sprint: totals, then one row per task. Numbers only. */
export function summaryMarkdown(
  name: string,
  tasks: TaskCost[],
  opts: { startDate?: string; endDate?: string; hasEnded: boolean; writtenAt: number; people?: PersonCost[] | null; own?: Set<string> },
): { text: string; usd: number; prompts: number; activeMs: number } {
  const usdTotal = tasks.reduce((n, t) => n + t.usd, 0)
  const prompts = tasks.reduce((n, t) => n + t.prompts, 0)
  const activeMs = tasks.reduce((n, t) => n + (t.activeMs ?? 0), 0)
  const isOwn = (t: TaskCost) => (opts.own ? opts.own.has(t.ticket) : t.ticket !== NO_TICKET)
  const mine = tasks.filter(isOwn)
  const ownUsd = mine.reduce((n, t) => n + t.usd, 0)
  const day = (iso?: string) => (iso ? iso.slice(0, 10) : '')
  const when = opts.startDate || opts.endDate ? `${day(opts.startDate)} → ${day(opts.endDate)}` : ''
  const rows = [...tasks]
    .sort((a, b) => b.usd - a.usd)
    .map(t => {
      const est = t.estimateMs ? duration(t.estimateMs) : ''
      const state = !isOwn(t) ? (t.ticket === NO_TICKET ? '' : 'not in this sprint') : t.stage === 'done' || t.doneAt !== undefined ? 'done' : t.stage === 'doing' ? 'in development' : 'to do'
      return `| ${t.ticket} | ${(t.summary ?? '').replace(/\|/g, '/')} | ${usd(t.usd)} | ${t.prompts} | ${t.activeMs ? duration(t.activeMs) : ''} | ${est} | ${state} | ${modelsText(t.models)} |`
    })
  const text = [
    `# ${name}${opts.hasEnded ? '' : ' (so far)'}`,
    '',
    when ? `${when}  ` : '',
    `Written by Pigment on ${new Date(opts.writtenAt).toISOString().slice(0, 10)}.`,
    '',
    `- **Cost:** ${usd(usdTotal)} (an estimate at list price)`,
    ...(usdTotal - ownUsd > 0.005 ? [`- **On its tasks:** ${usd(ownUsd)}. **Outside them:** ${usd(usdTotal - ownUsd)}`] : []),
    `- **Prompts:** ${prompts}`,
    `- **Worked time:** ${duration(activeMs)} (time in sessions; pauses over 15 minutes don't count)`,
    `- **Tasks:** ${mine.length}, ${mine.filter(t => t.stage === 'done' || t.doneAt !== undefined).length} done`,
    '',
    '| Task | Summary | Cost | Prompts | Worked | Estimate | State | Models |',
    '|---|---|---|---|---|---|---|---|',
    ...rows,
    '',
    ...peopleSection(opts.people),
  ].filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n')
  return { text, usd: usdTotal, prompts, activeMs }
}

function peopleSection(people: PersonCost[] | null | undefined): string[] {
  if (people === undefined) return []
  if (people === null) return ['## By person', '', "I couldn't get the cost per person from the team server. It may need updating: see Pigment's README.", '']
  if (people.length === 0) return []
  const hasDone = people.some(p => p.done !== undefined)
  const share = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : '')
  return [
    '## By person',
    '',
    'Tokens count everything sent and received. Cache reads are context reused rather than sent again; they cost far less.',
    '',
    `| Person | Cost | Tokens | Cache reads | Prompts | Worked | Tasks |${hasDone ? ' Done |' : ''} Models |`,
    `|---|---|---|---|---|---|---|${hasDone ? '---|' : ''}---|`,
    ...people.map(p => `| ${p.person.replace(/\|/g, '/')} | ${usd(p.usd)} | ${tokens(p.tokens)} | ${share(p.cacheRead, p.tokens)} | ${p.prompts} | ${p.activeMs ? duration(p.activeMs) : ''} | ${p.tasks} |${hasDone ? ` ${p.done ?? 0} |` : ''} ${modelsText(p.models)} |`),
    '',
  ]
}

/** A task in development is worth a word after an hour with no numbers for it (weekends left out). */
export const SILENT_MS = 60 * 60_000

/** Time between two moments, leaving out Saturdays and Sundays (local time). */
export function workingMs(from: number, to: number): number {
  let total = 0
  let t = from
  while (t < to) {
    const day = new Date(t)
    const next = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime()
    const end = Math.min(next, to)
    if (day.getDay() !== 0 && day.getDay() !== 6) total += end - t
    t = end
  }
  return total
}

/**
 * Tasks in development (Jira) with no numbers for an hour, counted from the later of
 * their last prompt and when they entered development. Without either, I can't tell, so it isn't listed.
 */
export function silentTasks(tasks: TaskCost[], now: number): TaskCost[] {
  return tasks
    .filter(t => t.stage === 'doing' && t.ticket !== NO_TICKET)
    .filter(t => {
      const since = Math.max(t.lastAt || 0, t.doingSince ?? 0)
      return since > 0 && workingMs(since, now) >= SILENT_MS
    })
    .sort((a, b) => (a.lastAt || 0) - (b.lastAt || 0))
}

/** "KAN-345 is in development with Ana, and I haven't heard from it in 3h." */
export function silentText(t: TaskCost, now: number): string {
  const who = t.assignee ? ` with ${t.assignee}` : ''
  const heard = t.lastAt > 0 ? `I haven't heard from it in ${duration(now - t.lastAt)}` : "I haven't heard from it yet"
  return `${t.ticket} is in development${who}, and ${heard}.`
}

/**
 * What the team section says about silent tasks. Some heard from and some not: how many, then
 * which. None heard from (night, a meeting, a day off): one line, not a row per task.
 */
export function silentNote(tasks: TaskCost[], now: number): { lead: string | null; rows: string[]; caption: string } | null {
  const silent = silentTasks(tasks, now)
  if (silent.length === 0) return null
  const heard = tasks.filter(t => t.stage === 'doing' && t.ticket !== NO_TICKET && t.lastAt > 0 && workingMs(t.lastAt, now) < SILENT_MS).length
  if (heard === 0 && silent.length > 1) {
    return { lead: `None of the ${silent.length} tasks in development has sent me anything for over an hour.`, rows: [], caption: 'Everyone may be in a meeting, or done for the day.' }
  }
  const caption = 'Pigment may not be running there, or the work is on hold.'
  if (heard === 0) return { lead: null, rows: [silentText(silent[0]!, now)], caption }
  const total = heard + silent.length
  return { lead: `I'm hearing from ${heard} of the ${total} tasks in development. ${silent.length === 1 ? 'One has' : `${silent.length} have`} gone quiet:`, rows: silent.map(t => silentText(t, now)), caption }
}

/** A person working now: every task they have a session open on, latest first, and their latest model. */
export type TeamMember = { person: string; tickets: string[]; model?: string; lastAt: number }

/** Everyone working on the project now, one entry per person, the manager included: the view is the project's, not a session's. */
export function teamNow(live: LiveSession[]): TeamMember[] {
  const byPerson = new Map<string, LiveSession[]>()
  for (const s of live) byPerson.set(s.person, [...(byPerson.get(s.person) ?? []), s])
  return [...byPerson.entries()].map(([person, sessions]) => {
    const latest = [...sessions].sort((a, b) => b.lastAt - a.lastAt)
    const named = [...new Set(latest.map(s => s.ticket))]
    // "No ticket" only says something when it is all they are on.
    const tickets = named.some(t => t !== NO_TICKET) ? named.filter(t => t !== NO_TICKET) : named
    const model = latest.find(s => s.model)?.model
    return { person, tickets, lastAt: latest[0]!.lastAt, ...(model ? { model } : {}) }
  }).sort(byName)
}

/**
 * The key file's name for a server: its whole address, `pigment-brush.<account>.workers.dev`. A project's file says
 * which server to use, so a key must never be found by part of a name: a look-alike server would be sent it.
 * Empty for an address a key can't safely go to: anything but https, except on this computer.
 */
export function keyNameFrom(serverUrl: string): string {
  try {
    const u = new URL(serverUrl)
    const isHere = u.hostname === 'localhost' || u.hostname === '127.0.0.1'
    if (u.protocol !== 'https:' && !(isHere && u.protocol === 'http:')) return ''
    return u.host.toLowerCase().replace(/[^a-z0-9.-]/g, '_')
  } catch {
    return ''
  }
}

/** Where a server's team key is kept on this computer. */
export function keyPath(home: string | undefined, serverUrl: string): string | null {
  const name = keyNameFrom(serverUrl)
  return home && name ? `${home}/.pigment/keys/${name}.txt` : null
}

/**
 * Where versions before 0.24.0 kept it: under the first part of the address only, so the file doesn't say which
 * server it's for. Used once the person says this server is the one.
 */
export function oldKeyPath(home: string | undefined, serverUrl: string): string | null {
  const name = keyNameFrom(serverUrl).split('.')[0]?.replace(/[^a-z0-9-]/g, '')
  return home && name ? `${home}/.pigment/keys/${name}.txt` : null
}

/** A pasted team key: trimmed, no spaces inside, long enough to be one. */
export function cleanKey(text: string): string | null {
  const k = text.trim()
  return k.length >= 16 && !/\s/.test(k) ? k : null
}

/** The row's time in whole hours: "3h", "5h of 6h", "under 1h". */
export function hoursText(t: TaskCost, now: number): string {
  const time = timeFor(t, now)
  if (!time) return ''
  const h = (ms: number) => (ms < 3_600_000 ? 'under 1h' : `${Math.round(ms / 3_600_000)}h`)
  if (!time.isOpen) return `${h(time.elapsedMs)}, done`
  return t.estimateMs ? `${h(time.elapsedMs)} of ${h(t.estimateMs)}` : h(time.elapsedMs)
}

/** What a handoff holds, whichever tool writes it. */
export const HANDOFF_NOTE = `## Working on — the task in progress right now: its ticket, its goal, what "done" means
## Where it stands — what's finished in that task and what's half-done
## Carry on with — the very next action in that task
## Also open in this session — every other open topic, one bullet each: what it is, where it stands, decisions already made, and what it waits on (the person, a review, another task). These are not to be started on their own.
## Decisions and rules to keep — what the person decided or asked for, so it isn't asked again
## Where things are — repositories, branches, pull requests, tickets, links and files, with their state
Leave out: finished topics with nothing left to do, and any key, token or password.`

/** What the conversation is asked for when the person presses Optimize now. */
export function handoffPrompt(word: 'session' | 'chat'): string {
  return `Write a handoff so this ${word} can be resumed in a new one with nothing lost. The new ${word} starts with only this note.
Markdown, up to 700 words, only facts from this conversation, no tools:
${HANDOFF_NOTE}
Answer with the note alone.`
}

/** What the person pastes as the first message of a new session: a pointer to the saved summary, not the summary itself. */
export function resumePrompt(path: string): string {
  return `Let's pick up where we left off. Everything is in ${path}: read it and carry on with the work in progress. The other open topics can wait until I bring them up.`
}
