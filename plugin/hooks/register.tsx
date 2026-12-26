import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderSurface } from 'claude-code'

import type { Ledger, LiveSession, PromptCost, Role, SprintSummary, TaskCost, Work } from '../types'
import {
  activeFor, addPrompt, ago, duration, emptyLedger, inDevelopment, isInside, mayMoveBranch, claimsBranch, ticketFor, cleanKey, keyNameFrom, keyPath, oldKeyPath, CONFIG_FILE, LOCAL_GITIGNORE, linesByFile, withLines, teamPost, deliver, handoffPrompt, hoursText, resumePrompt, lookText, NO_TICKET, teamNow, silentNote, parseConfig, parseLines,
  fillPercent, fillText, logTarget, keepsOffer, prune, climbRatio, signalsFor, statusFor, personName, modelName, modelsText, paneTitle, viewFrom, ticketFrom, timeFor, toLine, tokens, usd, modelLines,
} from '../core/lib'
import { connectFolder, folderFile, FOLDER_MARK, isSharedFile, parseFolder, sharedPath } from '../core/folder'
import { appendTo, canAddTo, chosenFrom, inFolder, lastName, openPage, pickFolder } from '../core/system'
import { shareRequest, TEAM_FILES, withPigment } from '../core/team'
import { promptTitle } from './claude'
import { declineLog, JIRA_KEY, jiraServerFrom, logOffer, logWork, testingKey } from '../core/jira'
import { closeEnded, filesToShare, gatherSprint, runReport } from '../core/sprint'
import { reportAsk } from '../core/report'
import { figureCells, figureSvg } from '../core/figures'
import type { BranchOwner, Line, ProjectConfig } from '../core/lib'
import type { Disk, SharedFolder } from '../core/folder'
import type { Desk, Port } from '../core/port'

const PANE = 'pigment'
const REFRESH_MS = 15_000
const HEARTBEAT_MS = 15_000

const EMPTY: Work = {
  isMeasured: false, folder: '', role: 'developer', ticket: NO_TICKET, sessionUsd: 0, taskUsd: 0,
  hasUnknownPrice: false, prompts: [], snoozed: [], isBusy: false,
  storage: 'unchosen', waiting: 0, storageCard: 'ask',
}
// Bump a tag when its type's fields change: older stored values are read as the initial value.
const work = atom({ plugin: 'pigment', key: 'work' } as const, EMPTY, { shape: 'work-5' })
const sprint = atom({ plugin: 'pigment', key: 'sprint' } as const, null, { shape: 'sprint-4' })
// Which lists the person expanded past their first three rows.
const open = atom({ plugin: 'pigment', key: 'open' } as const, {}, { shape: 'open-1' })
const FIRST = 3

type Options = {
  role?: string; projectFolder?: string; person?: string; serverUrl?: string; teamKey?: string
  jiraSite?: string; jiraEmail?: string; jiraToken?: string; jiraProject?: string; logOnStatus?: string
}

type Ctx = Desk & {
  role: Role; folder: string; person: string; o: Options
  sessionId: string; lastBeat: number
  config: ProjectConfig | null
  /** A key on this computer that doesn't say which server it's for: used once the person says it's this one. */
  hasOldKey: boolean
  lastStatusCheck: number
  refreshing?: Promise<void>
  /** The pane's title as last set, so it's set again only when the sprint changes. */
  title: string
  /** This session's task: the branch it started on, or one it moved to itself. */
  ticket: string
  /** The folder the ticket was read in. */
  ticketRoot: string
  teamCheckedAt: number
  /** The token count this session compacts at (Claude Code's setting for its model); undefined when it doesn't. */
  compactAt?: number
  /** The task this session last worked on, for the offer to log its time once the session is between tasks. */
  lastTicket?: string
  /** The sprint refresh timer is running. */
  isRefreshing?: boolean
  /** With no ticket: the one another session in this folder holds. */
  heldTicket?: string
  /** The project's shared folder, as this computer knows it. */
  shared?: SharedFolder
  /** The window to choose it is open. */
  isChoosing?: boolean
}

/** The person's own folder. Windows has it under a name of its own; a HOME set there is some other program's. */
async function homeOf($: EngineInterface): Promise<string | undefined> {
  return (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
}
async function onWindows($: EngineInterface): Promise<boolean> {
  return (await $.env.get('OS')) === 'Windows_NT'
}

/**
 * Keeps a file with a key or names in it, readable only by the person. On Windows their own folder is already private;
 * elsewhere the file is made so, and what goes in it is never on a command line.
 */
async function keepPrivate($: EngineInterface, path: string, text: string): Promise<boolean> {
  if (await onWindows($)) return $.fs.write(path, text).then(() => true, () => false)
  const r = await $.process.run(['sh', '-c', 'umask 077; mkdir -p "$(dirname "$1")" && cat > "$1"', 'sh', path], { stdin: text }).catch(() => null)
  return !!r && r.exitCode === 0
}

/** What the core's shared work needs from this engine (core/port.ts). */
function port($: EngineInterface, c: Ctx): Port {
  const file = (path: string) => `${c.root}/${path}`
  return {
    now: () => $.clock.now(),
    get: key => $.store.get(key),
    set: (key, value) => $.store.set(key, value as never),
    read: async path => ((await $.fs.exists(file(path))) ? $.fs.read(file(path)) : null),
    write: (path, text) => $.fs.write(file(path), text),
    page: name => $.fs.read(`${$.plugin.root}/report/${name}`),
    saveHome: async (name, html) => {
      const home = await homeOf($)
      const path = `${home}/.pigment/reports/${name}`
      return home && (await keepPrivate($, path, html)) ? path : null
    },
    open: path => openInBrowser($, path),
    json: (url, headers) => getJson($, url, headers),
    post: (url, headers, body) => $.http.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', ...headers }, body }),
    git: async args => {
      const r = await $.process.run(['git', ...args], { cwd: c.root }).catch(() => null)
      return r && r.exitCode === 0 ? r.stdout : null
    },
    jiraServer: async () => {
      const usage = await $.session.usage({ breakdown: 'summary' }).catch(() => null)
      const tools = usage?.context.breakdown?.mcpTools
      const server = jiraServerFrom(tools ?? [])
      return server ? { server } : { why: tools ? "I don't see a Jira connection in this session." : "I couldn't check this session's connections for Jira." }
    },
    jira: (server, tool, args) => $.mcp.call(server, tool, args),
    lines: () => localLines($, c),
    ledger: () => loadLedger($, c),
    serverIsOld: isAsked => serverIsOld($, c, isAsked),
  }
}

/** What the panel shows of a task: its cost, models, prompts and the Testing part. */
function taskFields(t: TaskCost | undefined): Pick<Work, 'taskUsd' | 'taskModels' | 'taskPrompts' | 'taskTestingUsd' | 'taskTestingPrompts'> {
  return { taskUsd: t?.usd ?? 0, taskModels: t?.models, taskPrompts: t?.prompts ?? 0, taskTestingUsd: t?.testingUsd ?? 0, taskTestingPrompts: t?.testingPrompts ?? 0 }
}

/** Every line in this project's .pigment folder or its shared one (every person's files), plus the ones still waiting to be sent. */
async function localLines($: EngineInterface, c: Ctx): Promise<Line[]> {
  const isShared = c.config?.storage === 'folder'
  const dir = isShared ? (c.status === 'folder' ? c.shared!.path : '') : `${c.root}/.pigment`
  const files = dir && (await $.fs.exists(dir)) ? (await $.fs.list(dir)).filter(f => f.kind === 'file' && (isShared ? isSharedFile(f.name) : f.name.endsWith('.jsonl'))) : []
  const lines = (await Promise.all(files.map(f => $.fs.read(`${dir}/${f.name}`)))).flatMap(parseLines)
  return [...lines, ...(await loadQueue($, c))]
}

/** Writes the handoff, saves and copies it, and puts the continuation message in the prompt box. */
async function startFresh($: EngineInterface, c: Ctx, surface: RenderSurface) {
  try {
    const r = await $.model.fork({ prompt: handoffPrompt('session') })
    if (!r.isAnswered) throw new Error(r.reason)
    const stamp = new Date(await $.clock.now()).toISOString().slice(0, 16).replace(/[:T]/g, '-')
    const rel = `.claude/handoffs/${stamp}.md`
    await $.fs.write(`${c.root}/${rel}`, r.text)
    // Nothing goes into this session's box: sending it here would make this session start the new one.
    const copied = await $.ui.copy({ text: resumePrompt(`${c.root}/${rel}`), surface })
    await update($, work, x => ({ ...x, isBusy: false, handoffPath: rel }))
    $.ui.toast(copied.isCopied
      ? 'Ready. Open a new session and paste: it carries on from here.'
      : `Ready. I couldn't copy, so in a new session ask Claude to read ${rel}.`)
  } catch {
    await update($, work, x => ({ ...x, isBusy: false }))
    $.ui.toast("I couldn't write the summary this time. Nothing changed; try again in a moment.")
  }
}

/** Reads `.pigment/config.json` (shared with the project) and settles where the numbers go. */
async function loadConfig($: EngineInterface, c: Ctx) {
  const path = `${c.root}/${CONFIG_FILE}`
  const text = (await $.fs.exists(path)) ? await $.fs.read(path) : null
  c.config = parseConfig(text)
  const settingsServer = (c.o.serverUrl ?? '').trim().replace(/\/+$/, '')
  c.server = c.config?.serverUrl || settingsServer
  // The key: the file kept for this very server, else Pigment's own setting when it was given for this server too.
  // The project's file names the server, so a key whose server isn't known waits for the person's word.
  const home = await homeOf($)
  c.teamKey = await keyIn($, keyPath(home, c.server))
  const setting = (c.o.teamKey ?? '').trim()
  if (!c.teamKey && setting && keyNameFrom(settingsServer) !== '' && keyNameFrom(settingsServer) === keyNameFrom(c.server)) c.teamKey = setting
  c.hasOldKey = !c.teamKey && keyNameFrom(c.server) !== '' && (setting !== '' || (await keyIn($, oldKeyPath(home, c.server))) !== '')
  await lookForFolder($, c)
  c.hasServer = c.status === 'cloud'
  c.jiraSite = c.config?.jira?.site || (c.o.jiraSite ?? '')
  c.jiraProject = c.config?.jira?.project || (c.o.jiraProject ?? '')
}

/** Whether the project's shared folder is known here and there right now: its drive may be off, or its app not running. */
async function lookForFolder($: EngineInterface, c: Ctx) {
  const id = c.config?.folder
  c.shared = id ? parseFolder(await keyIn($, folderFile(await homeOf($), id))) ?? undefined : undefined
  const hasFolder = !!c.shared && (await $.fs.exists(`${c.shared.path}/${FOLDER_MARK}`).catch(() => false))
  c.status = statusFor(c.config, { serverUrl: (c.o.serverUrl ?? '').trim(), teamKey: c.teamKey, hasFolder })
}

/** What a file only this computer has says; nothing when it isn't there. */
async function keyIn($: EngineInterface, file: string | null): Promise<string> {
  if (!file || !(await $.fs.exists(file).catch(() => false))) return ''
  return (await $.fs.read(file).catch(() => '')).trim()
}

/** "Yes, connect": the person says this is their team's server, so the key from an earlier version is kept for it. */
async function useOldKey($: EngineInterface, c: Ctx) {
  await saveKey($, c, (c.o.teamKey ?? '').trim() || (await keyIn($, oldKeyPath(await homeOf($), c.server))))
}

/** A pasted key: checked with the server, then kept on this computer only (a file only you can read). */
async function saveKey($: EngineInterface, c: Ctx, text: string) {
  const key = cleanKey(text)
  if (!key) { $.ui.toast("That doesn't look like a team key. It's one long line of letters and numbers."); return }
  if (!keyNameFrom(c.server)) { $.ui.toast("The team server's address has to start with https. Nothing was sent or saved."); return }
  const check = await $.http.fetch(`${c.server}/v1/live`, { headers: { authorization: `Bearer ${key}` } }).catch(() => null)
  if (!check) { $.ui.toast("I couldn't reach the team server just now. Nothing was saved; try again in a moment."); return }
  if (check.status === 401) { $.ui.toast("The team server didn't accept that key. Check it with whoever set up the project."); return }
  const file = keyPath(await homeOf($), c.server)
  if (!file || !(await keepPrivate($, file, key))) { $.ui.toast("I couldn't save the key on this computer. Nothing changed."); return }
  await loadConfig($, c)
  const left = await flush($, c)
  await update($, work, (x): Work => ({ ...x, storage: c.status, waiting: left, storageCard: 'hidden' }))
  if (c.role === 'manager') await refreshSprint($, c)
  $.ui.toast(left === 0 ? "Connected. Everything waiting has been sent." : `Connected. ${left} still waiting; I'll keep trying.`)
}

function queueKey(c: Ctx) { return `queue:${c.root}` }

async function loadQueue($: EngineInterface, c: Ctx): Promise<Line[]> {
  return ((await $.store.get(queueKey(c))) as Line[] | undefined) ?? []
}

async function send($: EngineInterface, c: Ctx, path: string, body: unknown): Promise<boolean> {
  if (!c.hasServer) return false
  try {
    return (await $.http.fetch(`${c.server}${path}`, teamPost(c.teamKey, body))).ok
  } catch {
    return false
  }
}

/** Adds lines to this person's local file for the month (read, add, write: there is no append). */
async function appendLocal($: EngineInterface, c: Ctx, lines: Line[]) {
  for (const [rel, ls] of linesByFile(c.person, lines)) {
    const path = `${c.root}/${rel}`
    await $.fs.write(path, withLines((await $.fs.exists(path)) ? await $.fs.read(path) : '', ls))
  }
}

/** Adds lines to this computer's own file in the shared folder. Throws when it couldn't, and they keep waiting. */
async function appendShared($: EngineInterface, c: Ctx, lines: Line[]) {
  const folder = c.shared!
  const argv = appendTo(sharedPath(folder, lines), inFolder(folder.path, FOLDER_MARK), await onWindows($))
  const r = await $.process.run(argv, { stdin: withLines('', lines) })
  if (r.exitCode !== 0) throw new Error("the shared folder didn't take it")
}

/** Writes what is waiting to the chosen place; whatever can't go yet keeps waiting. Returns how many still wait. */
async function flush($: EngineInterface, c: Ctx, extra: Line[] = []): Promise<number> {
  const waiting = [...(await loadQueue($, c)), ...extra]
  if (waiting.length === 0) return 0
  if (c.config?.storage === 'folder') await lookForFolder($, c)
  const left = await deliver(waiting, c.status, {
    append: lines => (c.status === 'folder' ? appendShared($, c, lines) : appendLocal($, c, lines)),
    post: line => send($, c, '/v1/prompt', line),
  })
  await $.store.set(queueKey(c), left)
  return left.length
}

/** The first time this version runs in a project, what the hidden ledger held becomes waiting lines. */
async function migrate($: EngineInterface, c: Ctx) {
  const flag = `migrated:${c.root}`
  if (await $.store.get(flag)) return
  const l = await loadLedger($, c)
  const now = await $.clock.now()
  const lines: Line[] = Object.values(l.tasks).filter(t => t.usd > 0).map(t => ({
    at: t.lastAt || now, session: 'earlier', person: c.person, ticket: t.ticket, usd: t.usd,
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, activeMs: t.activeMs ?? 0,
  }))
  await $.store.set(queueKey(c), [...(await loadQueue($, c)), ...lines])
  await $.store.set(flag, true)
}

/** "Just on this computer": a shared config saying so, and a .gitignore that keeps the numbers out of git. */
/** "Set it up": the team server on the person's own Cloudflare account, with the script Pigment ships. They only log in. */
/**
 * Runs the server setup Pigment ships: it creates the team server, or, when the project has one, finds its
 * database and team key, keeps both, and deploys the newer server. Says why it stopped, or nothing when it worked.
 */
async function runSetup($: EngineInterface, c: Ctx, button: string, busy: () => Promise<unknown>): Promise<string | null> {
  const node = await $.process.run(['node', '--version']).catch(() => null)
  if (!node || node.exitCode !== 0) return `Node.js is needed first, from nodejs.org. Install it, then press ${button} again.`
  await busy()
  const r = await $.process.run(['node', `${$.plugin.root}/server/setup.mjs`, '--project', c.root], { timeoutMs: 10 * 60_000 }).catch(() => null)
  if (!r) return `It took longer than ten minutes, so I stopped. Press ${button} to carry on from where it got to.`
  if (r.exitCode !== 0) {
    const why = (r.stderr || r.stdout).trim().split('\n').filter(Boolean).pop() ?? ''
    return why.slice(0, 200) || 'The setup stopped without saying why.'
  }
  return null
}

async function setupCloud($: EngineInterface, c: Ctx) {
  const why = await runSetup($, c, 'Set it up', () => update($, work, (x): Work => ({ ...x, storageCard: 'cloud-busy', setupError: undefined })))
  if (why !== null) return update($, work, (x): Work => ({ ...x, storageCard: 'cloud-failed', setupError: why }))
  await loadConfig($, c)
  const left = await flush($, c)
  await update($, work, (x): Work => ({ ...x, storage: c.status, waiting: left, storageCard: c.status === 'cloud' ? 'cloud-done' : 'ask', setupError: undefined, serverUrl: c.server || undefined }))
  void checkTeam($, c, true).catch(quietly)
  if (c.role === 'manager') void refreshSprint($, c).catch(quietly)
}

/** A card put away stays away until what it is about changes. */
const cardKey = (c: Ctx) => `cardHidden:${c.root}:${c.status}${c.status === 'folder-needs-path' && c.shared ? ':away' : ''}`

const serverLaterKey = (c: Ctx) => `serverLater:${c.root}`

/**
 * The team server answered that it doesn't know a newer request: offer the update in the panel. A report
 * asking shows it even after "Not now"; the sprint view's own refresh doesn't bring it back.
 */
async function serverIsOld($: EngineInterface, c: Ctx, isAsked: boolean) {
  if (!isAsked && (await $.store.get(serverLaterKey(c)))) return
  await update($, work, (x): Work => (x.serverCard === 'busy' ? x : { ...x, serverCard: 'old', serverError: undefined }))
}

/** "Update the server": the same setup, which keeps the database and the team key and deploys the newer server. */
async function updateServer($: EngineInterface, c: Ctx) {
  const why = await runSetup($, c, 'Try again', () => update($, work, (x): Work => ({ ...x, serverCard: 'busy', serverError: undefined })))
  if (why !== null) return update($, work, (x): Work => ({ ...x, serverCard: 'failed', serverError: why }))
  await $.store.set(serverLaterKey(c), false)
  await update($, work, (x): Work => ({ ...x, serverCard: 'done', serverError: undefined }))
  if (c.role === 'manager') void refreshSprint($, c).catch(quietly)
}

async function serverLater($: EngineInterface, c: Ctx) {
  await $.store.set(serverLaterKey(c), true)
  await update($, work, (x): Work => ({ ...x, serverCard: undefined, serverError: undefined }))
}

/** Puts Pigment in the project's shared `.claude/settings.json` (the install offer and the reminder), when it isn't there yet. */
async function writeProjectSettings($: EngineInterface, c: Ctx) {
  const path = `${c.root}/.claude/settings.json`
  const text = (await $.fs.exists(path)) ? await $.fs.read(path) : null
  const next = withPigment(text)
  if (next !== text) await $.fs.write(path, next)
}

/**
 * Whether the team can see Pigment: each team file must be on a branch others can pull, as it is here.
 * Only in a git project that has chosen where its numbers go; the answer shows in the manager view.
 */
async function checkTeam($: EngineInterface, c: Ctx, force = false) {
  const now = await $.clock.now()
  if (!force && now - c.teamCheckedAt < 5 * 60_000) return
  c.teamCheckedAt = now
  if (c.status === 'unchosen') return
  const p = port($, c)
  if ((await p.git(['rev-parse', '--is-inside-work-tree'])) === null) return
  await writeProjectSettings($, c)
  const missing = await filesToShare(p, TEAM_FILES)
  if (!missing) return
  const closedFor = (await $.store.get(teamClosedKey(c))) as string | undefined
  await update($, work, (x): Work => ({ ...x, teamMissing: missing, teamCardClosed: closedFor === missing.join('\n') }))
}

function teamClosedKey(c: Ctx) { return `teamCardClosed:${c.root}` }

/** Either button closes the team files card, until the list of files changes. */
async function closeTeamCard($: EngineInterface, c: Ctx, missing: string[]) {
  await $.store.set(teamClosedKey(c), missing.join('\n'))
  await update($, work, (x): Work => ({ ...x, teamCardClosed: true }))
}

async function chooseLocal($: EngineInterface, c: Ctx) {
  const config: ProjectConfig = { version: 1, storage: 'local' }
  await $.fs.write(`${c.root}/${CONFIG_FILE}`, JSON.stringify(config, null, 2) + '\n')
  await $.fs.write(`${c.root}/.pigment/.gitignore`, LOCAL_GITIGNORE)
  await loadConfig($, c)
  const left = await flush($, c)
  await update($, work, (x): Work => ({ ...x, storage: c.status, waiting: left, storageCard: 'hidden' }))
  await writeProjectSettings($, c)
  void checkTeam($, c, true).catch(quietly)
  $.ui.toast('Done. I\'ll keep the numbers in .pigment/ in this project, out of git.')
}

/** This computer's files, for the core. */
async function diskOf($: EngineInterface): Promise<Disk> {
  const isWindows = await onWindows($)
  return {
    home: (await homeOf($)) ?? '',
    isFolder: path => $.fs.stat(path).then(s => s.kind === 'dir', () => false),
    read: async path => ((await $.fs.exists(path).catch(() => false)) ? $.fs.read(path).catch(() => null) : null),
    write: (path, text) => $.fs.write(path, text),
    canAddTo: async folder => (await $.process.run(canAddTo(folder, isWindows)).catch(() => null))?.exitCode === 0,
  }
}

/**
 * "Choose the folder": a new project's folder is made inside the one chosen, and the project's shared file names it;
 * where a teammate already did that, theirs is found. `typed`: a path given instead of the window.
 */
async function chooseFolder($: EngineInterface, c: Ctx, typed = '') {
  if (c.isChoosing) return
  c.isChoosing = true
  try {
    let chosen = typed.trim()
    if (!chosen) {
      const isWindows = await onWindows($)
      const r = await $.process.run(pickFolder(isWindows), { timeoutMs: 10 * 60_000 }).catch(() => null)
      if (!r || r.exitCode !== 0) { $.ui.toast("I couldn't open a window to choose it. Paste the folder's path in the panel instead."); return }
      chosen = chosenFrom(r.stdout, isWindows)
      if (!chosen) return
    }
    const id = c.config?.folder
    if (chosen.startsWith('\\\\')) { $.ui.toast("Claude Code can't read a network address like that. Give it a drive letter in Explorer (Map network drive), then choose it there."); return }
    const found = await connectFolder(await diskOf($), chosen, lastName(c.root), id)
    if (found.why !== undefined) { $.ui.toast(found.why); return }
    if (!id) {
      const config: ProjectConfig = { version: 1, storage: 'folder', folder: found.id }
      await $.fs.write(`${c.root}/${CONFIG_FILE}`, JSON.stringify(config, null, 2) + '\n')
    }
    await loadConfig($, c)
    const left = await flush($, c)
    await update($, work, (x): Work => ({ ...x, storage: c.status, sharedPath: c.shared?.path, waiting: left, storageCard: 'hidden' }))
    if (!id) void checkTeam($, c, true).catch(quietly)
    if (c.role === 'manager') void refreshSprint($, c).catch(quietly)
    $.ui.toast(`Done. I'll keep this project's numbers in ${found.path}.`)
  } finally { c.isChoosing = false }
}

/** The window stays open for as long as the person looks, longer than a press may hold: the press only starts it. */
function startFolder($: EngineInterface, c: Ctx, typed = '') {
  $.clock.after(0, () => void chooseFolder($, c, typed).catch(quietly))
}

/** `/pigment folder`, with or without a path: the way back to the choice once its card is put away. */
function folderCommand($: EngineInterface, c: Ctx, typed: string): string {
  if (c.status === 'local') return 'This project keeps its numbers on this computer, so there is no shared folder to choose.'
  if (c.config?.storage === 'cloud' || c.status === 'cloud') return 'This project keeps its numbers on its team server, so there is no shared folder to choose.'
  startFolder($, c, typed)
  return typed ? 'Looking at that folder. The panel says when it is connected.' : 'Choose the folder in the window that opened.'
}

function ledgerKey(c: Ctx) { return `ledger:${c.root}` }

async function loadLedger($: EngineInterface, c: Ctx): Promise<Ledger> {
  return ((await $.store.get(ledgerKey(c))) as Ledger | undefined) ?? emptyLedger()
}

async function branchName($: EngineInterface, root: string): Promise<string> {
  const r = await $.process.run(['git', 'branch', '--show-current'], { cwd: root }).catch(() => null)
  return r && r.exitCode === 0 ? r.stdout.trim() : ''
}

async function branchTicket($: EngineInterface, c: Ctx, root = c.root): Promise<string> {
  return ticketFrom(await branchName($, root))
}

function ownerKey(root: string) { return `branchOwner:${root}` }

/** This session moved (or claimed) the folder's branch: its task now, and the folder remembers whose it is. */
async function takeBranch($: EngineInterface, c: Ctx, root: string, ticket: string) {
  if (c.ticket !== NO_TICKET) c.lastTicket = c.ticket
  c.ticket = ticket
  c.heldTicket = undefined
  c.ticketRoot = root
  if (ticket !== NO_TICKET) await $.store.set(ownerKey(root), { ticket, session: c.sessionId, at: await $.clock.now() } satisfies BranchOwner)
}

/**
 * The session moved the branch in the middle of a turn: the view follows at once, and since the turn's prompt
 * hasn't been counted yet, the turn that started the task is counted on it.
 */
async function showMovedTask($: EngineInterface, c: Ctx) {
  const l = await loadLedger($, c)
  await update($, work, (x): Work => ({
    ...x, ticket: c.ticket, heldTicket: undefined, ...taskFields(l.tasks[c.ticket]),
    logOffer: keepsOffer(x.logOffer?.ticket, c.ticket) ? x.logOffer : undefined,
  }))
}

/** The task this session takes from its folder: at its start, when Pigment reloads, or in a new folder (a worktree). */
async function settleTicket($: EngineInterface, c: Ctx, root = c.root): Promise<string> {
  const branch = await branchTicket($, c, root)
  const owner = (await $.store.get(ownerKey(root))) as BranchOwner | undefined
  const sessions = Object.values(((await $.store.get(`ledger:${root}`)) as Ledger | undefined)?.sessions ?? {})
  const r = ticketFor(branch, c.sessionId, owner, sessions, await $.clock.now())
  if (r.heldBy) {
    c.ticket = NO_TICKET
    c.heldTicket = r.heldBy
    c.ticketRoot = root
  } else await takeBranch($, c, root, r.ticket)
  return c.ticket
}


async function getJson($: EngineInterface, url: string, headers: Record<string, string>): Promise<unknown> {
  const r = await $.http.fetch(url, { headers: { accept: 'application/json', ...headers } })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return JSON.parse(r.text) as unknown
}

/** Background work that outlives its session has nowhere left to write: let it go. */
function quietly() { /* nothing to tell anyone */ }

/** One refresh at a time: a caller arriving mid-refresh waits for it, then refreshes again. */
async function refreshSprint($: EngineInterface, c: Ctx): Promise<void> {
  if (c.refreshing) await c.refreshing.catch(() => undefined)
  c.refreshing = doRefresh($, c)
  try { await c.refreshing } finally { c.refreshing = undefined }
}

async function doRefresh($: EngineInterface, c: Ctx) {
  void checkTeam($, c).catch(quietly)
  const p = port($, c)
  const got = await gatherSprint(p, c)
  await update($, sprint, x => ({ ...got.sprint, summary: x?.summary }))

  // "Pigment · Brush · Sprint 22" while a sprint is open; "Pigment · Brush · The sprint" otherwise.
  const title = paneTitle('manager', c.root, got.sprint.name)
  if (title !== c.title) {
    c.title = title
    void $.ui.open({ id: PANE, title })
  }

  const ended = await closeEnded(p, c, got)
  if (ended) {
    await showSummary($, ended.summary)
    $.ui.toast(ended.said)
  }
}

async function showSummary($: EngineInterface, summary: SprintSummary | undefined) {
  if (summary) await update($, sprint, x => (x ? { ...x, summary } : x))
}

/** A report asked for by command or button: built, saved and opened; says how it went. */
async function report($: EngineInterface, c: Ctx, args: string): Promise<string> {
  const { said, summary } = await runReport(port($, c), c, reportAsk(args)!)
  await showSummary($, summary)
  return said
}

/** Opens a page in the person's browser; false where there is none to open (a remote machine, say). */
async function openInBrowser($: EngineInterface, path: string): Promise<boolean> {
  const r = await $.process.run(openPage(path, await onWindows($))).catch(() => null)
  return !!r && r.exitCode === 0
}

/** When this person's task reaches the logging status (Testing), offer to log their unlogged worked time. */
async function checkLogOffer($: EngineInterface, c: Ctx, force = false) {
  const w = await read($, work)
  // For the task this session is on, or, between tasks, the last one it worked on: another task moves it on.
  if (w.logOffer && !keepsOffer(w.logOffer.ticket, w.ticket)) await update($, work, x => ({ ...x, logOffer: undefined }))
  const ticket = logTarget(w.ticket, c.lastTicket ?? w.logOffer?.ticket)
  if (!w.isMeasured || !ticket || !JIRA_KEY.test(ticket)) return
  const now = await $.clock.now()
  if (!force && now - c.lastStatusCheck < 5 * 60_000) return
  c.lastStatusCheck = now
  const offer = await logOffer(port($, c), c, ticket)
  if (offer !== null) await update($, work, x => ({ ...x, logOffer: offer && keepsOffer(ticket, x.ticket) ? offer : undefined }))
}

async function pressLog($: EngineInterface, c: Ctx, offer: { ticket: string; ms: number }) {
  await update($, work, x => ({ ...x, logOffer: x.logOffer && { ...x.logOffer, isBusy: true } }))
  const { isLogged, said } = await logWork(port($, c), c, offer)
  await update($, work, x => ({ ...x, logOffer: isLogged ? undefined : x.logOffer && { ...x.logOffer, isBusy: false } }))
  $.ui.toast(said)
}

async function pressNotNow($: EngineInterface, c: Ctx, ticket: string) {
  await declineLog(port($, c), c, ticket)
  await update($, work, x => ({ ...x, logOffer: undefined }))
}

async function beat($: EngineInterface, c: Ctx, w: Work) {
  const now = await $.clock.now()
  if (now - c.lastBeat < HEARTBEAT_MS) return
  c.lastBeat = now
  const l = await loadLedger($, c)
  const model = w.prompts[w.prompts.length - 1]?.model
  const s: LiveSession = { session: c.sessionId, person: c.person, ticket: w.ticket, usd: w.sessionUsd, lastAt: now, ...(model ? { model } : {}) }
  await $.store.set(ledgerKey(c), prune({ ...l, sessions: { ...l.sessions, [c.sessionId]: s } }, now))
  void send($, c, '/v1/heartbeat', s)
}

/** Where this session compacts, as Claude Code has it now: read again each turn, so /autocompact changes are followed. */
async function readCompactAt($: EngineInterface, c: Ctx) {
  const u = await $.session.usage({ breakdown: 'summary' }).catch(() => null)
  const b = u?.context.breakdown
  if (b) c.compactAt = b.isAutoCompactEnabled && b.autoCompactThreshold ? b.autoCompactThreshold : undefined
}

/** This session's own view, kept through a reload: set by /pigment manager or /pigment developer. */
function viewKey(c: Ctx) { return `view:${c.sessionId}` }

/** The sprint view's work: the team check and a refresh now, then every REFRESH_MS while the view is the sprint. */
function startManager($: EngineInterface, c: Ctx, isMeasured: boolean) {
  if (isMeasured) void checkTeam($, c, true).catch(quietly)
  void refreshSprint($, c).catch(quietly)
  if (c.isRefreshing) return
  c.isRefreshing = true
  $.clock.every(REFRESH_MS, () => { if (c.role === 'manager') void refreshSprint($, c).catch(quietly) })
}

export const register: Register = (on, options) => {
  const o = (options ?? {}) as Options
  const server = (o.serverUrl ?? '').trim().replace(/\/+$/, '')
  const teamKey = o.teamKey ?? ''
  const c: Ctx = {
    o,
    role: o.role === 'manager' ? 'manager' : 'developer',
    folder: String(o.projectFolder ?? ''),
    person: (o.person ?? '').trim() || 'me',
    server,
    teamKey,
    hasServer: false,
    root: '',
    sessionId: '',
    lastBeat: 0,
    config: null,
    status: 'unchosen',
    jiraSite: '',
    jiraProject: '',
    jira: null,
    jiraLookedAt: -Infinity,
    jiraWhy: '',
    lastStatusCheck: 0,
    hasOldKey: false,
    command: '/pigment',
    ticketNow: async () => NO_TICKET,
    ticket: NO_TICKET,
    ticketRoot: '',
    teamCheckedAt: -Infinity,
    title: '',
  }

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    c.root = await $.session.root()
    c.sessionId = await $.session.id()
    c.ticketNow = async () => (await read($, work)).ticket
    const own = await $.store.get(viewKey(c))
    if (own === 'manager' || own === 'developer') c.role = own
    if (!(c.o.person ?? '').trim()) {
      const g = await $.process.run(['git', 'config', 'user.name'], { cwd: c.root }).catch(() => null)
      c.person = personName(c.o.person, g && g.exitCode === 0 ? g.stdout : '')
    }
    const isMeasured = isInside(c.root, c.folder)
    const ticket = isMeasured ? await settleTicket($, c) : NO_TICKET
    const l = isMeasured ? await loadLedger($, c) : emptyLedger()
    let waiting = 0
    let hidden = false
    const startUsage = isMeasured ? await $.session.usage().catch(() => null) : null
    if (isMeasured) await readCompactAt($, c)
    if (isMeasured) {
      await loadConfig($, c)
      await migrate($, c)
      waiting = await flush($, c)
      hidden = (await $.store.get(cardKey(c))) === true
    }
    // A reload (the mod changed, or the engine replaced its copy) is the same session: keep its numbers.
    await update($, work, (prev): Work => ({
      ...EMPTY,
      ...(prev.sessionId === c.sessionId ? {
        prompts: prev.prompts, sessionUsd: prev.sessionUsd, hasUnknownPrice: prev.hasUnknownPrice,
        contextPercent: prev.contextPercent, snoozed: prev.snoozedAt === undefined ? [] : prev.snoozed, snoozedAt: prev.snoozedAt, handoffPath: prev.handoffPath,
        lastEndAt: prev.lastEndAt, logOffer: keepsOffer(prev.logOffer?.ticket, ticket) ? prev.logOffer : undefined,
      } : {}),
      sessionId: c.sessionId,
      sessionUsd: prev.sessionId === c.sessionId ? prev.sessionUsd : startUsage?.cost?.usd ?? 0,
      contextPercent: prev.sessionId === c.sessionId ? prev.contextPercent : (startUsage ? fillPercent(startUsage.context, c.compactAt) : undefined),
      isMeasured, folder: c.folder, role: c.role, ticket, heldTicket: c.heldTicket, ...taskFields(l.tasks[ticket]),
      storage: c.status, sharedPath: c.shared?.path, serverUrl: c.server || undefined, waiting,
      storageCard: (c.status === 'unchosen' || c.status === 'cloud-needs-key' || c.status === 'folder-needs-path') && (!hidden || c.hasOldKey) ? 'ask' : 'hidden',
    }))

    await $.command.register({ name: 'pigment', description: "Show what your work, your task and the sprint cost; manager or developer switches this session's view; sprint 23 opens any sprint's report; evolution compares the last sprints; folder chooses the shared folder again", argumentHint: 'manager | developer | folder | sprint 23 | sprint 23 people | month | evolution | evolution people' })
    if (isMeasured || c.role === 'manager') void $.ui.open({ id: PANE, title: c.title || paneTitle(c.role, c.root) })
    void checkLogOffer($, c, true).catch(quietly)
    if (c.role === 'manager') startManager($, c, isMeasured)
    return result
  })

  on('command.run', { command: 'pigment' }, async ($, e) => {
    const args = (e as { args?: string }).args ?? ''
    if (reportAsk(args)) return { text: await report($, c, args) }
    const folder = /^\s*folder(?:\s+(.*))?$/i.exec(args)
    if (folder) return { text: (await read($, work)).isMeasured ? folderCommand($, c, (folder[1] ?? '').trim()) : "I'm not counting in this folder, so there is nothing to keep." }
    // "/pigment manager" or "/pigment developer": this session's view only. Other sessions, and the View
    // setting in /config (the default for new sessions), stay as they are.
    const asked = viewFrom((e as { args?: string }).args ?? '')
    if (asked && asked !== c.role) {
      c.role = asked
      c.title = ''
      await $.store.set(viewKey(c), asked)
      const w = await read($, work)
      await update($, work, (x): Work => ({ ...x, role: asked }))
      await $.ui.open({ id: PANE, title: paneTitle(asked, c.root) })
      if (asked === 'manager') startManager($, c, w.isMeasured)
      return { text: asked === 'manager' ? 'The sprint view is open, in this session only.' : 'Your work view is open, in this session only.' }
    }
    if ((e as { args?: string }).args?.trim() && !asked) return { text: 'I know two views, /pigment manager and /pigment developer, and the reports: /pigment sprint 23, /pigment sprint 23 people, /pigment month, /pigment evolution, /pigment evolution people. /pigment folder chooses the shared folder.' }
    await $.ui.open({ id: PANE, title: c.title || paneTitle(c.role, c.root) })
    if (c.role === 'manager') {
      if ((await read($, work)).isMeasured) await checkTeam($, c, true)
      await refreshSprint($, c)
    }
    return { text: c.role === 'manager' ? 'The sprint view is open.' : 'Your work view is open.' }
  })

  // The branch before and after this session's own command: if it moved, this session moved it.
  // A command in another folder, or by another session meanwhile, leaves this one's task alone.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const command = (e as { command?: unknown }).command
    const root = c.ticketRoot || c.root
    if (typeof command !== 'string' || !root || !mayMoveBranch(command)) return next(e)
    const before = await branchName($, root)
    const result = await next(e)
    const after = await branchName($, root)
    const moved = after !== before || (!!c.heldTicket && claimsBranch(command, after))
    if (moved) {
      await takeBranch($, c, root, ticketFrom(after))
      if ((await read($, work)).isMeasured) await showMovedTask($, c)
    }
    return result
  })

  on('prompt.submit', async ($, e, next) => {
    const w = await read($, work)
    if (w.isMeasured) {
      const now = await $.session.usage()
      // Another session in the same checkout may have switched the branch: that isn't this session's task.
      const root = await $.session.root().catch(() => c.root)
      const ticket = root !== c.ticketRoot ? await settleTicket($, c, root) : c.ticket
      const label = promptTitle(e.text, e.origin, e.isMeta)
      const at = await $.clock.now()
      const l = ticket === w.ticket ? null : await loadLedger($, c)
      await update($, work, x => ({
        ...x, ticket, heldTicket: c.heldTicket, logOffer: keepsOffer(x.logOffer?.ticket, ticket) ? x.logOffer : undefined, ...(l ? taskFields(l.tasks[ticket]) : {}),
        // Sent while a turn is running: that turn keeps its start, or what it has spent so far would be lost.
        ...(e.turnId && x.pendingLabel !== undefined
          ? { queued: [...(x.queued ?? []), label] }
          : { pendingUsd: now.cost?.usd ?? x.sessionUsd, pendingLabel: label, pendingAt: at, queued: undefined }),
      }))
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId) return result // a subagent's turn belongs to its parent's prompt
    const w = await read($, work)
    if (!w.isMeasured || w.pendingLabel === undefined) return result

    await readCompactAt($, c)
    const now = await $.session.usage()
    const total = now.cost?.usd ?? w.sessionUsd
    const u = e.usage
    const endAt = await $.clock.now()
    const row: PromptCost = {
      at: endAt,
      activeMs: activeFor(w.pendingAt ?? endAt, endAt, w.lastEndAt),
      label: w.pendingLabel,
      ticket: w.ticket,
      usd: Math.max(0, total - (w.pendingUsd ?? total)),
      input: u?.input_tokens ?? 0,
      output: u?.output_tokens ?? 0,
      cacheRead: u?.cache_read_input_tokens ?? 0,
      cacheWrite: u?.cache_creation_input_tokens ?? 0,
      contextPercent: fillPercent(now.context, c.compactAt),
      ...(u?.model ? { model: u.model } : {}),
      ...((await $.store.get(testingKey(c, w.ticket))) !== undefined && w.ticket !== NO_TICKET ? { testing: true as const } : {}),
    }
    const l = addPrompt(await loadLedger($, c), row, c.sessionId, c.person, total)
    await $.store.set(ledgerKey(c), prune(l, row.at))
    c.lastBeat = row.at
    const left = await flush($, c, [toLine(row, c.sessionId, c.person, 'claude-code')])

    const before = signalsFor(w)
    await update($, work, x => {
      const updated: Work = {
        ...x, sessionUsd: total, ...taskFields(l.tasks[row.ticket]),
        hasUnknownPrice: now.cost?.hasUnknownPrice === true, contextPercent: fillPercent(now.context, c.compactAt),
        prompts: [...x.prompts, row].slice(-200), lastEndAt: endAt,
        // A queued prompt may run next as a turn of its own, with no new submit. If it was read inside this turn, the next prompt replaces it.
        ...(x.queued?.length
          ? { pendingUsd: total, pendingLabel: x.queued[0], pendingAt: endAt, queued: x.queued.slice(1) }
          : { pendingUsd: undefined, pendingLabel: undefined, pendingAt: undefined, queued: undefined }),
        waiting: left, storage: c.status,
      }
      const isNew = signalsFor(updated).some(s => !before.includes(s))
      return isNew ? { ...updated, snoozed: [] } : updated
    })
    const after = signalsFor(await read($, work))
    $.ui.status(`${usd(total)} this session`)
    if (after.some(s => !before.includes(s))) {
      $.ui.toast("I've got a suggestion in Pigment, whenever you're ready.")
    }
    if (c.role === 'manager') void refreshSprint($, c).catch(quietly)
    void checkLogOffer($, c).catch(quietly)
    return result
  })

  on('session.measure', async ($, e, next) => {
    const w = await read($, work)
    if (w.isMeasured && (e.changed.includes('cost') || e.changed.includes('context'))) {
      await update($, work, x => ({
        ...x,
        sessionUsd: e.cost?.usd ?? x.sessionUsd,
        hasUnknownPrice: e.cost?.hasUnknownPrice === true,
        contextPercent: fillPercent(e.context, c.compactAt) ?? x.contextPercent,
      }))
      await beat($, c, await read($, work))
    }
    return next(e)
  })

  // A session that closes says so, so the manager view never mistakes it for a quiet one.
  on('session.end', async ($, e, next) => {
    const w = await read($, work)
    if (w.isMeasured && c.sessionId) {
      const now = await $.clock.now()
      const l = await loadLedger($, c)
      const s = l.sessions[c.sessionId]
      if (s) await $.store.set(ledgerKey(c), { ...l, sessions: { ...l.sessions, [c.sessionId]: { ...s, endedAt: now } } })
      void send($, c, '/v1/heartbeat', { session: c.sessionId, person: c.person, ticket: w.ticket, usd: w.sessionUsd, ended: true })
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Progress } = $.ui.resolve(e)
    const rows = e.viewport?.rows ?? 30
    const expanded = await read($, open)
    /** Rows one per item; past the first three, a toggle shows the rest. */
    const fold = (key: string, rows: JSX.Element[]) => {
      const isOpen = expanded[key] === true
      return (
        <Box flexDirection="column" gap={1}>
          {isOpen ? rows : rows.slice(0, FIRST)}
          {rows.length > FIRST && (
            <Button key={`fold-${key}`} plain label={isOpen ? 'Show fewer ▴' : `Show ${rows.length - FIRST} more ▾`}
              onPress={() => update($, open, x => ({ ...x, [key]: !isOpen }))} />
          )}
        </Box>
      )
    }

    const stored = await read($, work)
    // The session's own figures, read live: what this conversation has cost and how full it is right now,
    // and how many prompts it has had — not only what this copy of the mod happened to count.
    const live = stored.isMeasured ? await $.session.usage().catch(() => null) : null
    const turns = stored.isMeasured ? await $.session.turns().catch(() => 0) : 0
    const w0: Work = {
      ...stored,
      sessionUsd: live?.cost?.usd ?? stored.sessionUsd,
      contextPercent: (live ? fillPercent(live.context, c.compactAt) : undefined) ?? stored.contextPercent,
      hasUnknownPrice: live?.cost?.hasUnknownPrice === true || stored.hasUnknownPrice,
    }
    const promptCount = Math.max(turns, stored.prompts.length)
    const { Raster, Svg } = $.ui.resolve(e) as unknown as {
      Raster?: (p: { key: string; columns: number; rows: number; cells: string }) => JSX.Element
      Svg?: (p: { source: string; alt: string; height?: number; width?: number }) => JSX.Element
    }
    const art = e.surface === 'terminal'
      ? (Raster ? <Raster key="figure" {...figureCells(c.role)} /> : null)
      : (Svg ? <Svg source={figureSvg(c.role, 3)} alt={c.role === 'manager' ? 'A little orange block figure in a black hat, holding a magnifying glass' : 'A little orange block figure behind a laptop'} /> : null)
    // ── Building blocks: cards, a label with its figure on the right, a quiet note ──
    const AMBER = '#e8a86a'
    /** The drawing's border: amber at 55% over the pane. */
    const AMBER_SOFT = '#8c6946'
    const card = (children: JSX.Element | (JSX.Element | null | false | undefined)[], color: string = 'subtle') => (
      <Box flexDirection="column" borderStyle="round" borderColor={color} paddingX={2} paddingY={1} gap={1}>{children}</Box>
    )
    /** A section of the one surface: no border, the sections split by a thin line, as the drawing has it. */
    const section = (children: (JSX.Element | null | false | undefined)[]) => (
      <Box flexDirection="column" gap={1}>{children}</Box>
    )
    const divider = e.surface === 'terminal' || !Svg
      ? <Text dimColor>{'─'.repeat(Math.max(10, Math.min(60, (e.viewport?.columns ?? 40) - 4)))}</Text>
      : <Svg source={'<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="1" viewBox="0 0 2000 1" preserveAspectRatio="none"><rect width="2000" height="1" fill="#8a857c" fill-opacity=".6"/></svg>'} alt="A dividing line" height={1} />
    const stack = (parts: (JSX.Element | null | false | undefined)[]) => {
      const shown = parts.filter(Boolean) as JSX.Element[]
      return <Box flexDirection="column" gap={2}>{shown.flatMap((x, i) => (i === 0 ? [x] : [divider, x]))}</Box>
    }
    const figure = (label: string, value: string, note?: string | null) => (
      <Box flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between" alignItems="flex-end" gap={1}>
          <Text dimColor>{label}</Text>
          <Text size="heading" weight="semibold" tabular>{value}</Text>
        </Box>
        {note && note.split('\n').map((n, i) => <Text key={String(i)} dimColor size="footnote">{n}</Text>)}
      </Box>
    )
    const item = (left: string, right: string, opts: { note?: string; isMono?: boolean; strong?: boolean; bar?: JSX.Element | null } = {}) => (
      <Box flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap={3}>
          <Box flexShrink={opts.bar ? 0 : 1}><Text mono={opts.isMono} size="footnote" weight={opts.strong ? 'semibold' : 'medium'} wrap="end">{left}</Text></Box>
          {opts.bar && <Box flexGrow={1} flexShrink={1} minWidth={0}>{opts.bar}</Box>}
          <Box flexShrink={0}><Text dimColor={!opts.strong} size="footnote" weight="medium" tabular>{right}</Text></Box>
        </Box>
        {opts.note && <Text dimColor size="caption" wrap="end">{opts.note}</Text>}
      </Box>
    )
    /** The drawing's bar: a grey track and a fill, stretched to the room it's given, its round ends kept. */
    const bar = (share: number, fill: string | null, alt: string, thick = 6) => {
      const f = Math.max(0, Math.min(1, share))
      if (e.surface === 'terminal' || !Svg) {
        const cells = 16, n = Math.round(f * cells)
        return <Text color={fill ?? undefined} dimColor={!fill}>{'━'.repeat(n)}<Text dimColor>{'─'.repeat(cells - n)}</Text></Text>
      }
      const W = 2000, x0 = 20, x1 = W - 20, y = thick / 2
      const line = (to: number, color: string, opacity: number) =>
        `<line x1="${x0}" y1="${y}" x2="${to}" y2="${y}" stroke="${color}" stroke-opacity="${opacity}" stroke-width="${thick}" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`
      const src = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${thick}" viewBox="0 0 ${W} ${thick}" preserveAspectRatio="none">`
        + line(x1, '#8a857c', 0.22)
        + (f > 0 ? line(x0 + Math.max(f * (x1 - x0), 1), fill ?? '#8a857c', fill ? 1 : 0.75) : '')
        + '</svg>'
      return <Svg source={src} alt={alt} height={thick} />
    }
    const heading = (text: string) => <Text dimColor weight="medium">{text}</Text>
    /** As drawn: the figure, then one line, the view's own title. */
    const headerFor = (title: string) => (
      <Box flexDirection="row" gap={2} alignItems="center">
        {art}
        <Text size="heading" weight="semibold">{title}</Text>
      </Box>
    )
    const header = headerFor('Your work')
    const host = (w0.serverUrl ?? '').replace(/^https?:\/\//, '')
    const setCard = async (storageCard: Work['storageCard']) => {
      // "Not now" holds until something changes (the key arrives, or the storage choice changes).
      if (storageCard === 'hidden') await $.store.set(cardKey(c), true)
      await update($, work, x => ({ ...x, storageCard }))
    }
    const { Input } = $.ui.resolve(e) as unknown as { Input?: (p: { key: string; label?: string; placeholder?: string; submitLabel?: string; onSubmit: (v: string) => void }) => JSX.Element }
    const keyBox = Input
      ? <Input key="team-key" label="Team key" placeholder="Paste the team key here" submitLabel="Connect" onSubmit={v => saveKey($, c, v)} />
      : <Text dimColor>Add it in /config, under Pigment (Team key).</Text>
    const pathBox = Input
      ? <Input key="folder-path" label="Or paste its path" placeholder="/Users/ana/OneDrive/Team" submitLabel="Use it" onSubmit={v => startFolder($, c, v)} />
      : <Text dimColor>Or write /pigment folder and its path.</Text>
    let storageCard = null
    const cloudCard = (lines: (JSX.Element | null)[]) => (
      <Box flexDirection="column" borderStyle="round" paddingX={1} gap={1}>{lines}</Box>
    )
    if (w0.isMeasured && w0.storageCard === 'cloud-done') {
      storageCard = cloudCard([
        <Text bold>Your team server is ready</Text>,
        <Text dimColor>Next, the project's Pigment files go into the repository, so everyone who opens it is offered Pigment and finds this server. The sprint view will remind you until they're there.</Text>,
        <Text dimColor>The team key is saved on this computer, in ~/.pigment/keys/, and nobody else has it. Give it to each developer privately, in a password manager or a direct message.</Text>,
        <Box gap={1}><Button key="storage-done" label="Got it" onPress={() => update($, work, (x): Work => ({ ...x, storageCard: 'hidden' }))} /></Box>,
      ])
    } else if (w0.isMeasured && w0.storageCard !== 'hidden' && w0.storage === 'unchosen') {
      storageCard = w0.storageCard === 'cloud-busy' ? cloudCard([
        <Text bold>Setting up your team server…</Text>,
        <Text dimColor>If a browser window opened, log in to Cloudflare there, or create a free account. I'll carry on by myself; it takes a minute or two.</Text>,
      ]) : w0.storageCard === 'cloud-failed' ? cloudCard([
        <Text bold>I couldn't finish setting up the server</Text>,
        w0.setupError ? <Text dimColor>{w0.setupError}</Text> : null,
        <Text dimColor>Nothing is lost: I keep counting here. Trying again carries on from where it stopped.</Text>,
        <Box gap={1}>
          <Button key="storage-setup" variant="primary" label="Set it up" onPress={() => setupCloud($, c)} />
          <Button key="storage-back" label="Back" onPress={() => setCard('ask')} />
        </Box>,
      ]) : w0.storageCard === 'folder-help' ? cloudCard([
        <Text bold>Keep the numbers in a shared folder?</Text>,
        <Text dimColor>Choose a folder your team already shares: OneDrive, Google Drive, Dropbox or a network drive. I'll make one for this project inside it. No server, no account, no key.</Text>,
        <Text dimColor>Whoever can open the folder can read the numbers, with each person's name.</Text>,
        <Box gap={1} flexWrap="wrap">
          <Button key="folder-choose" variant="primary" label="Choose the folder" onPress={() => startFolder($, c)} />
          <Button key="storage-back" label="Back" onPress={() => setCard('ask')} />
        </Box>,
        pathBox,
      ]) : w0.storageCard === 'cloud-help' ? cloudCard([
        <Text bold>Keep the numbers in your cloud?</Text>,
        <Text dimColor>I'll set up a free team server on your Cloudflare account. A browser window opens: log in, or create a free account. That's all you do.</Text>,
        <Text dimColor>Until then I keep counting here. Nothing is lost.</Text>,
        <Box gap={1}>
          <Button key="storage-setup" variant="primary" label="Set it up" onPress={() => setupCloud($, c)} />
          <Button key="storage-back" label="Back" onPress={() => setCard('ask')} />
        </Box>,
      ]) : (
        <Box flexDirection="column" borderStyle="round" paddingX={1} gap={1}>
          <Text bold>Where should I keep the numbers?</Text>
          <Text dimColor>On this computer, they stay in a file in this project and nothing leaves your machine. In a shared folder or in your cloud, they're safe if this computer goes, and a team sees the sprint together.</Text>
          <Box gap={1} flexWrap="wrap">
            <Button key="storage-local" label="Just on this computer" onPress={() => chooseLocal($, c)} />
            <Button key="storage-folder" label="In a shared folder" onPress={() => setCard('folder-help')} />
            <Button key="storage-cloud" variant="primary" label="In my cloud" onPress={() => setCard('cloud-help')} />
            <Button key="storage-later" label="Not now" onPress={() => setCard('hidden')} />
          </Box>
        </Box>
      )
    } else if (w0.isMeasured && w0.storageCard !== 'hidden' && w0.storage === 'folder-needs-path') {
      storageCard = cloudCard([
        <Text bold>{w0.sharedPath ? "I can't find the shared folder" : "Where is your team's shared folder?"}</Text>,
        <Text dimColor>{w0.sharedPath
          ? `It was in ${w0.sharedPath}. If that's OneDrive, Google Drive, Dropbox or a network drive, check that it's running and signed in.`
          : `This project keeps its numbers in a folder the team shares. Choose it on this computer: it has ${c.config?.folder} inside.`}</Text>,
        <Text dimColor>I'm counting here meanwhile{w0.waiting > 0 ? ` (${w0.waiting} waiting)` : ''} and will add it all once {w0.sharedPath ? "it's back" : "you've chosen it"}.</Text>,
        <Box gap={1} flexWrap="wrap">
          <Button key="folder-choose" variant="primary" label={w0.sharedPath ? 'Choose it again' : 'Choose the folder'} onPress={() => startFolder($, c)} />
          <Button key="storage-later" label="Not now" onPress={() => setCard('hidden')} />
        </Box>,
        pathBox,
      ])
    } else if (w0.isMeasured && w0.storageCard !== 'hidden' && w0.storage === 'cloud-needs-key' && c.hasOldKey) {
      storageCard = cloudCard([
        <Text bold>Is this your team's server?</Text>,
        <Text dimColor>This project sends its numbers to {host}. I have a team key on this computer, but it was saved before I noted which server a key is for, and I only send it where you say.</Text>,
        <Text dimColor>If you don't know that address, press Not now and ask whoever set up the project. I keep counting here meanwhile.</Text>,
        <Box gap={1}>
          <Button key="key-trust" variant="primary" label="Yes, connect" onPress={() => useOldKey($, c)} />
          <Button key="storage-later" label="Not now" onPress={() => setCard('hidden')} />
        </Box>,
      ])
    } else if (w0.isMeasured && w0.storageCard !== 'hidden' && w0.storage === 'cloud-needs-key' && c.role === 'manager') {
      storageCard = (
        <Box flexDirection="column" borderStyle="round" paddingX={1} gap={1}>
          <Text bold>Connect to the team server</Text>
          <Text dimColor>The team key is the password your team's numbers are kept under on {host || 'the team server'}. The sprint view needs it to show everyone's work.</Text>
          <Text dimColor>I looked for it on this computer and didn't find it, so the server was probably set up somewhere else. Paste the key from there:</Text>
          {keyBox}
          <Text dimColor>It stays on this computer. Until then I show this computer's numbers{w0.waiting > 0 ? `, and ${w0.waiting} of yours are waiting to be sent` : ''}.</Text>
          <Box gap={1}><Button key="storage-later" label="Not now" onPress={() => setCard('hidden')} /></Box>
        </Box>
      )
    } else if (w0.isMeasured && w0.storageCard !== 'hidden' && w0.storage === 'cloud-needs-key') {
      storageCard = (
        <Box flexDirection="column" borderStyle="round" paddingX={1} gap={1}>
          <Text bold>Developer setup</Text>
          <Text dimColor>This project keeps its numbers on the team server{host ? ` (${host})` : ''}. To join, paste the team key whoever set up the project gave you:</Text>
          {keyBox}
          <Text dimColor>It stays on this computer. I'm counting here meanwhile{w0.waiting > 0 ? ` (${w0.waiting} waiting)` : ''} and will send it all once you're connected.</Text>
          <Box gap={1}><Button key="storage-later" label="Not now" onPress={() => setCard('hidden')} /></Box>
        </Box>
      )
    }

    // The team server is older than this version: the update is one press, like the setup.
    const serverCard = !w0.serverCard ? null
      : w0.serverCard === 'busy' ? cloudCard([
        <Text bold>Updating your team server…</Text>,
        <Text dimColor>If a browser window opened, log in to Cloudflare there. I'll carry on by myself.</Text>,
      ]) : w0.serverCard === 'done' ? cloudCard([
        <Text bold>Your team server is up to date</Text>,
        <Text dimColor>The reports work again. Nothing was lost.</Text>,
        <Box gap={1}><Button key="server-done" label="Got it" onPress={() => update($, work, (x): Work => ({ ...x, serverCard: undefined }))} /></Box>,
      ]) : w0.serverCard === 'failed' ? cloudCard([
        <Text bold>I couldn't update the server</Text>,
        w0.serverError ? <Text dimColor>{w0.serverError}</Text> : null,
        <Text dimColor>Nothing is lost: counting carries on. Trying again carries on from where it stopped.</Text>,
        <Box gap={1}>
          <Button key="server-update" variant="primary" label="Try again" onPress={() => updateServer($, c)} />
          <Button key="server-later" label="Not now" onPress={() => serverLater($, c)} />
        </Box>,
      ]) : cloudCard([
        <Text bold>Your team server needs an update</Text>,
        <Text dimColor>The reports need the newer server. Updating takes a minute or two and keeps every number and the team key. A browser window may open: log in to the Cloudflare account the server is on.</Text>,
        <Text dimColor>Only someone with that account can update it. If that isn't you, press Not now and ask them.</Text>,
        <Box gap={1}>
          <Button key="server-update" variant="primary" label="Update the server" onPress={() => updateServer($, c)} />
          <Button key="server-later" label="Not now" onPress={() => serverLater($, c)} />
        </Box>,
      ])

    const signals = signalsFor(w0)
    const grewSince = w0.snoozedAt !== undefined && (w0.contextPercent ?? 0) >= w0.snoozedAt + 10
    // The summary takes longer than a press may hold, so the press only starts it.
    const optimize = () => {
      if (w0.isBusy) return
      void update($, work, x => ({ ...x, isBusy: true }))
      $.ui.toast('Writing a short summary of where we are…')
      $.clock.after(0, () => void startFresh($, c, e.surface))
    }
    const label = w0.isBusy ? 'Writing…' : 'Optimize now'
    // When I think it's time: why, with Optimize now and Not now.
    // A warning only at the critical point: the conversation has grown long. Not now holds until it grows ten points more.
    const isCritical = signals.includes('long') && (grewSince || !w0.snoozed.includes('long'))
    const snooze = () => update($, work, x => ({ ...x, snoozed: signalsFor({ ...x, contextPercent: w0.contextPercent }), snoozedAt: w0.contextPercent ?? 0 }))
    const climbTimes = signals.includes('climbing') ? Math.round(climbRatio(w0.prompts)) : 0
    const sessionSection = (promptsNote: string) => w0.isMeasured ? section([
      figure('This session', usd(w0.sessionUsd)),
      w0.contextPercent !== undefined ? bar(w0.contextPercent / 100, AMBER, fillText(w0.contextPercent, c.compactAt), 8) : null,
      <Text dimColor size="footnote">{[w0.contextPercent !== undefined ? fillText(w0.contextPercent, c.compactAt) : '', promptsNote].filter(Boolean).join(' · ')}</Text>,
      // Measured, not guessed: the last three prompts against the first three.
      climbTimes >= 2 ? <Text>Each prompt now costs about {climbTimes} times what it did at the start.</Text> : null,
      isCritical ? (
        <Box flexDirection="column" gap={1}>
          <Text color={AMBER} weight="semibold">This conversation has grown long. From here, answers can get less sharp.</Text>
          <Box flexDirection="row"><Button key="snooze" plain dimColor label="Not now" onPress={snooze} /></Box>
        </Box>
      ) : null,
      <Box flexDirection="column" alignItems="stretch" gap={1}>
        <Button key={isCritical ? 'optimize' : 'optimize-anyway'} variant="primary" label={label} onPress={w0.isBusy ? () => undefined : optimize} />
        <Box flexDirection="row" justifyContent="center">
          <Text dimColor size="caption">A short summary to carry on in a fresh session{w0.handoffPath ? ` · last one: ${w0.handoffPath}` : ''}</Text>
        </Box>
      </Box>,
    ]) : null
    const conversation = w0.contextPercent !== undefined ? fillText(w0.contextPercent, c.compactAt).replace(/^C/, 'c') : ''
    const footnotes = (lines: string[]) => (
      <Box flexDirection="column" gap={1}>{lines.map(l => <Text dimColor size="caption">{l}</Text>)}</Box>
    )
    /** "10 prompts · $5.80" */
    const partText = (n: number, v: number) => `${n} ${n === 1 ? 'prompt' : 'prompts'} · ${usd(Math.max(0, v))}`
    const ESTIMATE = "An estimate at list price. On a plan, it's what it would cost, not what you pay."

    // The offer to log worked time in Jira: for anyone doing a task, the manager included.
    const logOfferCard = w0.logOffer && card([
          <Text weight="semibold">{w0.logOffer.ticket} is in {w0.logOffer.status}</Text>,
          <Text>Log the {duration(w0.logOffer.ms)} you worked on it in Jira?</Text>,
          <Text dimColor size="footnote">Worked time is time in sessions; pauses over 15 minutes are left out.</Text>,
          <Box flexDirection="row" gap={1}>
            <Button key="log-it" variant="primary" label={w0.logOffer.isBusy ? 'Logging…' : 'Log it in Jira'}
              onPress={() => { const o = w0.logOffer; return o && !o.isBusy ? pressLog($, c, o) : undefined }} />
            <Button key="log-later" label="Not now" onPress={() => { const o = w0.logOffer; return o ? pressNotNow($, c, o.ticket) : undefined }} />
          </Box>,
        ], AMBER_SOFT)
    // ── Manager: The sprint ──────────────────────────────────────────
    if (c.role === 'manager') {
      const s = await read($, sprint)
      const isMe = (p: string) => p === 'me' || p === c.person
      // A report takes a few seconds of Jira, longer than a press may hold: the press only starts it.
      const askReport = (args: string) => {
        $.ui.toast('Putting the report together…')
        $.clock.after(0, () => void report($, c, args).then(t => $.ui.toast(t)))
      }
      const hasJira = s?.source === 'jira' || !!c.jira || !!(c.o.jiraSite && c.o.jiraEmail && c.o.jiraToken)
      const missing = w0.isMeasured && w0.storageCard !== 'cloud-done' ? (w0.teamMissing ?? []) : []
      const teamFilesCard = missing.length > 0 && !w0.teamCardClosed ? (
        <Box flexDirection="column" borderStyle="round" paddingX={1} gap={1}>
          <Text bold>Your team can't use Pigment yet</Text>
          <Text dimColor>{missing.length === 1 ? `${missing[0]} isn't` : `${missing.join(', ')} aren't`} in the repository as they are here. Until {missing.length === 1 ? 'it is' : 'they are'}, nobody else who opens this project is offered Pigment or finds where the numbers are kept.</Text>
          <Text dimColor>Claude can commit {missing.length === 1 ? 'it' : 'them'} the way this project does things. Copy the request and paste it here.</Text>
          <Box gap={1}>
            <Button key="team-copy" variant="primary" label="Copy the request" onPress={async () => {
              const r = await $.ui.copy({ text: shareRequest(missing), surface: e.surface })
              await closeTeamCard($, c, missing)
              $.ui.toast(r.isCopied ? 'Copied. Paste it to Claude in this project.' : `I couldn't copy. Ask Claude to commit ${missing.join(', ')}.`)
            }} />
            <Button key="team-later" label="Not now" onPress={() => closeTeamCard($, c, missing)} />
          </Box>
        </Box>
      ) : null
      if (!s) return <Text dimColor>Gathering the sprint…</Text>
      const now = await $.clock.now()
      const title = s.name ? `${s.name} so far` : 'The last two weeks'
      const doing = inDevelopment(s.tasks, now, s.source === 'jira')
      const look = lookText(s.tasks, now)
      // A small developer figure for each person working on the project right now; they leave when they stop.
      const team = teamNow(s.live)
      // Tasks in development I've heard nothing about: assigned work with no numbers.
      const silent = s.source === 'jira' ? silentNote(s.tasks, now) : null
      const teamCard = section([
        heading('The team now'),
        team.length === 0
          ? <Text dimColor>Nobody is working right now.</Text>
          : (
            <Box flexDirection="row" flexWrap="wrap" gap={2}>
              {team.map((d, i) => (
                <Box flexDirection="row" gap={1} alignItems="center">
                  {e.surface === 'terminal'
                    ? (Raster ? <Raster key={`dev-${i}`} {...figureCells('developer')} /> : null)
                    : (Svg ? <Svg source={figureSvg('developer', 2)} alt={`${d.person}, working on ${d.tickets.join(' and ')}`} /> : null)}
                  <Box flexDirection="column">
                    <Text weight="semibold">{isMe(d.person) ? 'You' : d.person}</Text>
                    <Text dimColor mono size="caption">{d.tickets.join(' · ')}</Text>
                    {d.model ? <Text dimColor size="caption">{modelName(d.model)}</Text> : null}
                  </Box>
                </Box>
              ))}
            </Box>
          ),
        silent ? (
          <Box flexDirection="column" gap={1}>
            {silent.lead ? <Text>{silent.lead}</Text> : null}
            {silent.rows.length > 0 ? fold('silent', silent.rows.map(r => <Text>{r}</Text>)) : null}
            <Text dimColor size="caption">{silent.caption}</Text>
          </Box>
        ) : null,
      ])
      const quiet = (s.quiet ?? []).map(q => `${isMe(q.person) ? 'Your' : `${q.person}'s`} session on ${q.ticket} has been quiet for ${duration(now - q.lastAt)}.`)
      return (
        <Box flexDirection="column" gap={2}>
          {headerFor(s.name ?? 'The sprint')}
          {divider}
          {storageCard}
          {serverCard}
          {teamFilesCard}
          {logOfferCard}
          {stack([
            teamCard,
            <Box flexDirection="column" gap={1}>
            {figure(title, usd(s.total), modelLines(s.tasks).join('\n') || null)}
            {s.summary ? card([
              <Text weight="semibold">{s.summary.hasEnded ? `${s.summary.name} has ended` : `${s.summary.name} so far`}</Text>,
              <Text tabular>{usd(s.summary.usd)} · {s.summary.prompts} prompts · {duration(s.summary.activeMs)} worked</Text>,
              <Text dimColor size="footnote">Saved to {s.summary.path}</Text>,
              <Box flexDirection="row" gap={1}>
                {s.summary.page ? <Button key="summary-open" variant="primary" label="Open the report" onPress={async () => { if (!(await openInBrowser($, `${c.root}/${s.summary?.page}`))) $.ui.toast(`It's in ${s.summary?.page}.`) }} /> : null}
                <Button key="summary-copy" label="Copy the summary" onPress={async () => {
                  const r = await $.ui.copy({ text: s.summary?.text ?? '', surface: e.surface })
                  $.ui.toast(r.isCopied ? 'Copied.' : `It's in ${s.summary?.path}.`)
                }} />
                <Button key="summary-close" label="Close" onPress={() => update($, sprint, x => (x ? { ...x, summary: undefined } : x))} />
              </Box>,
            ]) : null}
            {(look || quiet.length > 0) ? card([
              <Text color={AMBER} size="footnote" weight="semibold">Worth a look</Text>,
              look ? <Text>{look}</Text> : null,
              quiet.length > 0 ? fold('quiet', quiet.map(q => <Text>{q}</Text>)) : null,
              quiet.length > 0 ? <Text dimColor size="caption">A quiet session can mean someone is stuck, waiting on an answer, or simply away.</Text> : null,
            ], AMBER_SOFT) : null}
            {section([
              heading('In development'),
              doing.length === 0 ? <Text dimColor>Nothing in development right now.</Text> : null,
              doing.length > 0 ? fold('doing', (() => {
                // With an estimate, the bar is the time against it; without, against the longest task here.
                const longest = Math.max(1, ...doing.map(t => timeFor(t, now)?.elapsedMs ?? 0))
                return doing.map(t => {
                  const time = timeFor(t, now)
                  const share = time ? time.elapsedMs / (t.estimateMs || longest) : 0
                  const text = hoursText(t, now) || 'not started'
                  return item(t.ticket, text, { note: t.summary, isMono: true, strong: !!time?.look, bar: bar(share, time?.look ? AMBER : null, `${t.ticket}: ${text}`) })
                })
              })()) : null,
            ])}
            </Box>,
            s.tasks.length > 0 ? section([
              heading('By task'),
              fold('tasks', s.tasks.map(t => {
                return item(t.ticket, usd(t.usd), { isMono: true, note: modelsText(t.models) || undefined })
              })),
            ]) : null,
            s.live.length > 0 ? section([
              heading(`${s.live.length} ${s.live.length === 1 ? 'session' : 'sessions'} working now`),
              fold('live', s.live.map(l => item(l.ticket, usd(l.usd), {
                note: [isMe(l.person) ? 'You' : l.person, l.model ? modelName(l.model) : '', ago(now - l.lastAt)].filter(Boolean).join(' · '), isMono: true,
              }))),
            ]) : null,
          ])}
          {divider}
          {sessionSection(`${promptCount} ${promptCount === 1 ? 'prompt' : 'prompts'} in this session`)}
          {divider}
          {section([
            heading('Reports'),
            <Box flexDirection="row" flexWrap="wrap" gap={1}>
              {s.name ? <Button key="report-now" label={s.name} onPress={() => askReport('sprint')} /> : null}
              {hasJira ? <Button key="report-last" label="Last sprint" onPress={() => askReport('sprint last')} /> : null}
              <Button key="report-month" label="This month" onPress={() => askReport('month')} />
              <Button key="report-people" label="By person" onPress={() => askReport(s.name ? 'sprint people' : 'month people')} />
              {hasJira ? <Button key="report-evolution" label="Evolution" onPress={() => askReport('evolution')} /> : null}
              {hasJira ? <Button key="report-evolution-people" label="Evolution by developer" onPress={() => askReport('evolution people')} /> : null}
            </Box>,
            <Text dimColor size="caption">Any sprint, any time: /pigment sprint 23, or /pigment sprint 23 people.</Text>,
          ])}
          {(c.hasServer && c.teamKey) && (
            <Box flexDirection="row" gap={1}>
              {c.hasServer && c.teamKey ? <Button key="key-copy" label="Copy the team key" onPress={async () => {
                // Copied, never shown: for a password manager or a direct message.
                const r = await $.ui.copy({ text: c.teamKey, surface: e.surface })
                $.ui.toast(r.isCopied ? 'Copied the team key. Send it to each developer privately: a password manager or a direct message.' : "I couldn't copy it. It's saved on this computer in ~/.pigment/keys/.")
              }} /> : null}
            </Box>
          )}
          {footnotes([
            `${s.tasks.length} ${s.tasks.length === 1 ? 'task' : 'tasks'}, counted ${s.where}.${s.note ? ` ${s.note}` : ''}`,
            "Time is worked time: each prompt, plus reading and thinking between prompts. Pauses over 15 minutes don't count.",
            ESTIMATE,
          ])}
        </Box>
      )
    }

    // ── Developer: Your work ─────────────────────────────────────────
    const w = w0
    if (!w.isMeasured) {
      return <Text dimColor>This session is outside {w.folder}, so I'm not counting it.</Text>
    }
    const last = w.prompts[w.prompts.length - 1]
    const recent = [...w.prompts].reverse().slice(0, 50)
    const sessionNote = [`${promptCount} ${promptCount === 1 ? 'prompt' : 'prompts'}`, w.hasUnknownPrice ? 'one model priced as another' : '']
      .filter(Boolean).join(', ')
    return (
      <Box flexDirection="column" gap={2}>
        {header}
        {divider}
        {storageCard}
        {serverCard}
        {logOfferCard}
        {stack([
          figure('This prompt', last ? usd(last.usd) : '—', last ? [last.model ? modelName(last.model) : '', `${tokens(last.output)} written · ${tokens(last.cacheRead)} read from memory`].filter(Boolean).join(' · ') : null),
          figure(`This task · ${w.ticket}`, usd(w.taskUsd), w.ticket === NO_TICKET
            ? (w.heldTicket
              ? `Another session is open in this folder, so I can't tell whose ${w.heldTicket} is and I'm keeping this one apart. If it's yours, run git switch with its branch in this session.`
              : "This branch isn't named after a ticket, so I'm keeping it apart.")
            : [modelsText(w.taskModels), w.taskPrompts ? `${w.taskPrompts} ${w.taskPrompts === 1 ? 'prompt' : 'prompts'}` : ''].filter(Boolean).join(' · ') || null),
          // The task in two parts, once it has reached Testing: the first try, and the work after it.
          w.ticket !== NO_TICKET && w.taskTestingPrompts ? section([
            item('To build it', partText((w.taskPrompts ?? 0) - w.taskTestingPrompts, w.taskUsd - (w.taskTestingUsd ?? 0))),
            item('In Testing', partText(w.taskTestingPrompts, w.taskTestingUsd ?? 0)),
          ]) : null,
          sessionSection(sessionNote),
        ])}
        {(w.storage === 'folder' || (w.storage === 'folder-needs-path' && w.storageCard === 'hidden')) && w.waiting > 0 && <Text dimColor size="caption">{w.waiting} waiting to reach the shared folder. I'll keep trying.</Text>}
        {w.storage === 'cloud' && w.waiting > 0 && <Text dimColor size="caption">{w.waiting} waiting to reach the team server. I'll keep trying.</Text>}
        {recent.length > 0 && divider}
        {recent.length > 0 && section([heading('Earlier prompts'), fold('prompts', recent.map(p => item(p.label, usd(p.usd))))])}
        {footnotes([ESTIMATE])}
      </Box>
    )
  })
}
