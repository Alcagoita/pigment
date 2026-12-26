// Where the Codex client keeps things: ~/.pigment/codex on this computer, and the project's own .pigment folder or
// team server for the numbers. The hook and the panel are separate, short processes, so everything shared is a
// file: a chat's events are only ever added to, and the rest changes under a lock.
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  addPrompt, claimsBranch, cleanKey, CONFIG_FILE, deliver, emptyLedger, isInside, keyNameFrom, keyPath, linesByFile, LOCAL_GITIGNORE, NO_TICKET,
  oldKeyPath, parseConfig, parseLines, personName, prune, slug, statusFor, teamPost, ticketFrom, toLine, withLines,
} from '../core/lib.ts'
import { connectFolder, folderFile, FOLDER_MARK, isSharedFile, parseFolder, sharedPath } from '../core/folder.ts'
import { testingKey } from '../core/jira.ts'
import { emptyChat, fold, taskFor } from './count.mjs'
import { CHATS, DIR, eventsFile, isId, touchBeat } from './events.mjs'
import { askFolder, clipboard, ENV, find, isWindows, stopAll } from './system.mjs'

export const HOME = homedir()
const PROJECTS = join(DIR, 'projects')

const readJson = (file, or) => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return or } }
/** Written beside and moved into place, so a reader never sees half a file. */
export function write(file, text, mode) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, text, mode ? { mode } : {})
  for (let tries = 0; ; tries++) {
    // Windows refuses while someone reads the old one: that takes a moment.
    try { return renameSync(tmp, file) } catch (err) { if (!isWindows || tries === 50) { rmSync(tmp, { force: true }); throw err } }
    sleep(20)
  }
}
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

const isAlive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
/** Whether a lock was left by a process that is gone: Codex stops the hooks still at work when a chat closes. */
function isLeft(lock) {
  const age = Date.now() - statSync(lock).mtimeMs
  let pid = 0
  try { pid = Number(readFileSync(join(lock, 'pid'), 'utf8')) } catch { /* not written yet, or never will be */ }
  return age > 60_000 || (pid ? !isAlive(pid) : age > 1000)
}
/** One process at a time. Gives up after `waitMs`; a lock left by a process that died is taken over. */
function take(name, waitMs) {
  mkdirSync(DIR, { recursive: true })
  const lock = join(DIR, `${name}.lock`), clearing = join(DIR, `${name}.clearing.lock`)
  const make = dir => { try { mkdirSync(dir); return true } catch (err) { if (err.code !== 'EEXIST' && !(isWindows && err.code === 'EPERM')) throw err; return false } } // Windows: one on its way out
  const drop = dir => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  for (const until = Date.now() + waitMs; ;) {
    if (make(lock)) { writeFileSync(join(lock, 'pid'), String(process.pid)); return () => drop(lock) }
    try {
      // One clears it, looking again once it's alone: else a second could remove the lock the first has just made.
      if (isLeft(lock)) {
        if (make(clearing)) { try { if (isLeft(lock)) drop(lock) } finally { drop(clearing) } continue }
        if (Date.now() - statSync(clearing).mtimeMs > 5000) drop(clearing)
      }
    } catch (err) { if (err.code === 'ENOENT') continue; if (!isWindows) throw err }
    if (Date.now() >= until) return null
    sleep(20)
  }
}

// ── The project ───────────────────────────────────────────────────

/** What git says; null when it couldn't. */
export function gitSays(cwd, args) {
  try { return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim() } catch { return null }
}
const git = (cwd, args) => gitSays(cwd, args) ?? ''

/**
 * Where a chat is working. `folder` is its own checkout, whose branch names the task. `root` is the project: for a
 * worktree, the main checkout, so local numbers outlive a worktree the app removes.
 */
export function placeOf(cwd) {
  const [folder, common] = git(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']).split('\n')
  if (!folder) return { folder: cwd, root: cwd }
  return { folder, root: common && basename(common) === '.git' ? dirname(common) : folder }
}
export const branchTicket = folder => ticketFrom(git(folder, ['branch', '--show-current']))

const keyFor = root => `${slug(basename(root))}-${createHash('sha256').update(root).digest('hex').slice(0, 10)}`
const projectFile = root => join(PROJECTS, `${keyFor(root)}.json`)
export const loadProject = root => readJson(projectFile(root), { root, waiting: [], ledger: emptyLedger(), folders: {}, owners: {} })

// ── Settings, and small values kept per project ──────────────────

const SETTINGS = join(DIR, 'settings.json')
/** The same settings Claude Code has in /config, kept on this computer. Never a key or a token. */
export const FIELDS = ['role', 'person', 'projectFolder', 'logOnStatus', 'serverUrl', 'jiraSite', 'jiraProject', 'jiraEmail']
export const settings = () => readJson(SETTINGS, {})
export function saveSettings(asked) {
  const next = { ...settings() }
  for (const k of FIELDS) if (typeof asked?.[k] === 'string') next[k] = asked[k].trim().slice(0, 200)
  if (next.role !== 'manager') next.role = 'developer'
  write(SETTINGS, JSON.stringify(next, null, 2) + '\n')
}
/** Whether a chat in this project is one to count. */
export const isCounted = root => isInside(root, settings().projectFolder ?? '')

const valuesFile = root => join(PROJECTS, `${keyFor(root)}.values.json`)
export const values = root => readJson(valuesFile(root), {})
/** `value` may be a function of the one before; undefined forgets it. */
export function setValue(root, key, value) {
  const release = take(`values-${keyFor(root)}`, 3000)
  if (!release) return
  try {
    const { [key]: had, ...rest } = values(root)
    const next = typeof value === 'function' ? value(had) : value
    write(valuesFile(root), JSON.stringify(next === undefined ? rest : { ...rest, [key]: next }))
  } finally { release() }
}
/** What a chat remembers of the panel: its view, a warning put away, its last summary. The latest hundred chats. */
export const chatPrefs = (root, session) => values(root).chats?.[session] ?? {}
export function setPrefs(root, session, more) {
  setValue(root, 'chats', all => {
    const { [session]: had, ...rest } = all ?? {}
    return Object.fromEntries([...Object.entries(rest).slice(-99), [session, { ...had, ...more }]])
  })
}

// ── Keys ──────────────────────────────────────────────────────────

const secret = file => { try { return file ? readFileSync(file, 'utf8').trim() : '' } catch { return '' } }
function keepSecret(file, text) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, text, { mode: 0o600 })
}
const JIRA_TOKEN = join(HOME, '.pigment', 'keys', 'jira-login.txt')
export const jiraToken = () => secret(JIRA_TOKEN)

/**
 * The project's choice and this computer's key for its server. The key is only ever put in a request's header, and
 * only for the very address it was kept for: the project's file names the server, so a name alike isn't enough.
 */
export function connection(place) {
  const read = dir => { try { return parseConfig(readFileSync(join(dir, CONFIG_FILE), 'utf8')) } catch { return null } }
  const config = read(place.root) ?? read(place.folder)
  const own = (settings().serverUrl ?? '').replace(/\/+$/, '')
  const server = config?.serverUrl || own
  const teamKey = secret(keyPath(HOME, server))
  // The shared folder's own place on this computer; its drive may be off, or its app not running.
  const shared = config?.folder ? parseFolder(secret(folderFile(HOME, config.folder))) : null
  const hasFolder = !!shared && existsSync(join(shared.path, FOLDER_MARK))
  return { config, server, teamKey, shared, status: statusFor(config, { serverUrl: own, teamKey, hasFolder }), hasOldKey: !teamKey && secret(oldKeyPath(HOME, server)) !== '' }
}

async function post(to, path, body, ms = 4000) {
  try { return (await fetch(to.server + path, { ...teamPost(to.teamKey, body), signal: AbortSignal.timeout(ms) })).ok } catch { return false }
}
export async function getTeam(to, path, ms = 4000) {
  const r = await fetch(to.server + path, { headers: { accept: 'application/json', authorization: `Bearer ${to.teamKey}` }, signal: AbortSignal.timeout(ms) })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return r.json()
}

/** Every line in the project's own files or its shared folder, whichever tool and person wrote them. */
export function localLines(root, to) {
  if (to.config?.storage === 'folder') {
    if (to.status !== 'folder') return []
    // Not caught: a folder that can't be read is said, never shown as nobody's work.
    return readdirSync(to.shared.path).filter(isSharedFile).flatMap(f => parseLines(readFileSync(join(to.shared.path, f), 'utf8')))
  }
  const dir = join(root, '.pigment')
  try { return readdirSync(dir).filter(f => f.endsWith('.jsonl')).flatMap(f => parseLines(readFileSync(join(dir, f), 'utf8'))) } catch { return [] }
}

// ── A chat ────────────────────────────────────────────────────────

const chatFile = id => join(CHATS, `${id}.json`)

/** The whole lines after `cursor`; one still being written waits for the next read. */
function eventsAfter(session, cursor) {
  let fd
  try { fd = openSync(eventsFile(session), 'r') } catch { return { events: [], cursor } }
  try {
    const size = statSync(eventsFile(session)).size
    const buf = Buffer.alloc(Math.max(0, size - cursor))
    const got = buf.subarray(0, readSync(fd, buf, 0, buf.length, cursor))
    const end = got.lastIndexOf(10) + 1
    const events = got.subarray(0, end).toString('utf8').split('\n').filter(Boolean).flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } })
    return { events, cursor: cursor + end }
  } finally { closeSync(fd) }
}

/** The chat as it is this second, the running prompt included. Changes nothing. */
export function readChat(session) {
  if (!isId(session)) return null
  const saved = readJson(chatFile(session), null)
  const { events } = eventsAfter(session, saved?.cursor ?? 0)
  if (!saved && events.length === 0) return null
  // Closing turns is the hook's to do; what it hasn't counted yet shows as the running prompt.
  const { chat, rows } = fold(saved ?? emptyChat(session), events)
  return { ...chat, prompts: [...chat.prompts, ...rows.map(r => ({ ...r, ticket: chat.ticket }))], fresh: rows }
}

/**
 * Brings a chat up to date under the project's lock: its task, and every prompt that finished, into this computer's
 * totals and the lines waiting to go to the project's place. `when`: a start settles what came before on the task it
 * had, then looks at the branch; anything else looks first, so the turn that started a task counts on it.
 */
export function settle(session, place, { now, when, claim, command, waitMs = 5000 }) {
  if (!isId(session)) return null
  if (!isCounted(place.root)) {
    // What was counted here before stays; what happens from now on isn't written down.
    write(chatFile(session), JSON.stringify({ ...(readJson(chatFile(session), null) ?? emptyChat(session)), ...place, cursor: 0, turns: {}, current: undefined, carry: undefined }))
    rmSync(eventsFile(session), { force: true })
    return null
  }
  const release = take(keyFor(place.root), waitMs)
  if (!release) return null // the events are safe in their file: the next settle counts them
  try {
    const p = loadProject(place.root)
    let chat = { ...(readJson(chatFile(session), null) ?? emptyChat(session)), ...place }
    const person = personName(settings().person, git(place.folder, ['config', 'user.name']))
    const kept = values(place.root)
    const look = () => {
      const name = git(place.folder, ['branch', '--show-current'])
      const branch = ticketFrom(name)
      // The chat's own command put the folder on this branch, or says it works on it too.
      if (command && (claimsBranch(command, name) || (branch !== chat.branch && /\b(gh\s+pr\s+checkout|git\s+(checkout|switch))\b/.test(command)))) claim = true
      const others = Object.values(p.ledger.sessions).filter(s => s.session !== session && p.folders[s.session] === place.folder)
      const r = claim ? { ticket: branch, held: undefined } : taskFor(chat, branch, p.owners[place.folder], others, now)
      // For the offer to log its time, once the chat is between tasks.
      if (chat.ticket !== NO_TICKET && r.ticket !== chat.ticket) chat.lastTicket = chat.ticket
      chat = { ...chat, ...r, branch, lookedAt: now }
    }
    const count = () => {
      const { events, cursor } = eventsAfter(session, chat.cursor)
      const f = fold(chat, events, when === 'over')
      chat = { ...f.chat, cursor }
      for (const r of f.rows) {
        const isTesting = chat.ticket !== NO_TICKET && kept[testingKey({ root: place.root }, chat.ticket)] !== undefined
        const row = { ...r, ticket: chat.ticket, ...(isTesting ? { testing: true } : {}) }
        chat.prompts = [...chat.prompts, row].slice(-200)
        p.ledger = addPrompt(p.ledger, row, session, person, chat.usd)
        p.waiting.push(toLine(row, session, person, 'codex'))
      }
    }
    if (when === 'start') { count(); look() } else { look(); count() }
    chat.person = person
    // Codex opens short chats of its own, to name one of the person's: no request comes from them, so they are nobody
    // at work and hold no branch.
    if (!chat.model) {
      if (when === 'over') for (const f of [chatFile(session), eventsFile(session)]) rmSync(f, { force: true })
      else write(chatFile(session), JSON.stringify(chat))
      return { chat, person }
    }
    const owner = p.owners[place.folder]
    if (chat.ticket !== NO_TICKET && chat.ticket === chat.branch && (claim || owner?.ticket !== chat.ticket)) p.owners[place.folder] = { ticket: chat.ticket, session, at: now }
    p.ledger.sessions[session] = {
      session, person, ticket: chat.ticket, usd: chat.usd, lastAt: Math.max(chat.lastAt, p.ledger.sessions[session]?.lastAt ?? 0),
      ...(chat.model ? { model: chat.model } : {}), ...(when === 'over' ? { endedAt: now } : {}),
    }
    p.folders[session] = place.folder
    p.ledger = prune(p.ledger, now)
    p.folders = Object.fromEntries(Object.entries(p.folders).filter(([id]) => p.ledger.sessions[id]))
    // The lines first: a stop between the two writes repeats a prompt rather than losing one.
    write(projectFile(place.root), JSON.stringify(p))
    write(chatFile(session), JSON.stringify(chat))
    return { chat, person }
  } finally { release() }
}

/** Puts the waiting lines in the project's place, a few at a time so a stop halfway repeats little. One sender per project. */
export async function send(place, budgetMs = 10_000) {
  const to = connection(place)
  if (!['local', 'folder', 'cloud'].includes(to.status)) return
  const done = take(`send-${keyFor(place.root)}`, 0)
  if (!done) return
  try {
    for (const until = Date.now() + budgetMs; Date.now() < until;) {
      const some = loadProject(place.root).waiting.slice(0, to.status === 'cloud' ? 5 : undefined)
      if (some.length === 0) return
      const left = await deliver(some, to.status, { append: async lines => (to.status === 'folder' ? appendShared(to.shared, lines) : appendLocal(place.root, lines)), post: line => post(to, '/v1/prompt', line) })
      const release = take(keyFor(place.root), 5000)
      if (!release) return
      try {
        // Others only add at the end, so what was taken is still at the front.
        const p = loadProject(place.root)
        p.waiting = p.waiting.slice(some.length - left.length)
        write(projectFile(place.root), JSON.stringify(p))
      } finally { release() }
      if (left.length) return
    }
  } finally { done() }
}

/** Adds to this computer's own file in the shared folder. Throws when the folder isn't there, as when its drive is off, and they keep waiting. */
function appendShared(folder, lines) {
  readFileSync(join(folder.path, FOLDER_MARK))
  const file = sharedPath(folder, lines), last = lastLetter(file)
  // Only added to, in one write, so two chats of this computer can't lose each other's.
  appendFileSync(file, withLines(last, lines).slice(last.length))
}
/** A file's last letter, enough to know whether its last row was closed. */
function lastLetter(file) {
  if (!existsSync(file)) return ''
  const fd = openSync(file, 'r')
  try {
    const { size } = statSync(file), b = Buffer.alloc(1)
    return size && readSync(fd, b, 0, 1, size - 1) ? b.toString('latin1') : ''
  } finally { closeSync(fd) }
}

function appendLocal(root, lines) {
  for (const [rel, ls] of linesByFile(lines[0].person, lines)) {
    const file = join(root, rel)
    write(file, withLines(existsSync(file) ? readFileSync(file, 'utf8') : '', ls))
  }
}

/** Tells the team server this chat is at work, or has closed, for the manager's "working now". */
export async function beat(chat, person, place, ended = false) {
  if (!chat.model) return
  touchBeat(chat.session)
  const to = connection(place)
  if (to.status !== 'cloud') return
  await post(to, '/v1/heartbeat', { session: chat.session, person, ticket: chat.ticket, usd: totalOf(chat), ...(chat.model ? { model: chat.model } : {}), ...(ended ? { ended: true } : {}) })
}
/** The chat's whole cost, the running prompt included. */
export const totalOf = chat => chat.usd + (chat.carry?.usd ?? 0) + Object.values(chat.turns).reduce((n, t) => n + t.usd, 0)

/** Chats nobody has touched for a month: their prompts are in the totals already. */
export function tidy(now) {
  try {
    for (const f of readdirSync(CHATS)) if (now - statSync(join(CHATS, f)).mtimeMs > 30 * 86_400_000) rmSync(join(CHATS, f), { force: true })
  } catch { /* nothing kept yet */ }
}

// ── What the panel's buttons do ───────────────────────────────────

/** "Just on this computer": the same two files the Claude Code side writes. */
export function chooseLocal(root) {
  const file = join(root, CONFIG_FILE)
  if (existsSync(file)) return
  write(file, JSON.stringify({ version: 1, storage: 'local' }, null, 2) + '\n')
  write(join(root, '.pigment', '.gitignore'), LOCAL_GITIGNORE)
}

const disk = {
  home: HOME,
  isFolder: async path => { try { return statSync(path).isDirectory() } catch { return false } },
  read: async path => { try { return readFileSync(path, 'utf8') } catch { return null } },
  write: async (path, text) => write(path, text),
  canAddTo: async folder => {
    const file = join(folder, `.pigment-${process.pid}.tmp`)
    try { writeFileSync(file, ''); rmSync(file); return true } catch { return false }
  },
}
/**
 * "Choose the folder": a new project's folder is made inside the one chosen, and the project's shared file names it;
 * where a teammate already did that, theirs is found. `typed`: a path given instead of the window. What came of it, in a sentence.
 */
export async function chooseFolder(place, typed = '') {
  const chosen = typed.trim() || await askFolder()
  if (chosen === null) return { said: "I couldn't open a window to choose it. Paste the folder's path in the panel instead." }
  if (!chosen) return { said: '' }
  const id = connection(place).config?.folder
  const found = await connectFolder(disk, chosen, basename(place.root), id)
  if (found.why !== undefined) return { said: found.why }
  if (!id) write(join(place.root, CONFIG_FILE), JSON.stringify({ version: 1, storage: 'folder', folder: found.id }, null, 2) + '\n')
  return { said: `Done. I'll keep this project's numbers in ${found.path}.`, isDone: true }
}

const setupFile = root => join(DIR, `setup-${keyFor(root)}.json`)
const setupLog = root => join(DIR, `setup-${keyFor(root)}.log`)
const setupExit = root => join(DIR, `setup-${keyFor(root)}.exit`)

/**
 * "Set it up" and "Update the server": the script Pigment ships, on the person's own Cloudflare account; they only log
 * in. It finds a server the project already has, and keeps its database and key. It runs on its own, so closing the
 * panel doesn't stop it. Says why it couldn't start, or nothing.
 */
export function startSetup(root, kind = 'setup') {
  if (setupState(root)?.is === 'busy') return ''
  if (!find('npx') || !find('node')) return 'Node.js is needed first, from nodejs.org. Install it, then press the button again.'
  mkdirSync(DIR, { recursive: true })
  rmSync(setupExit(root), { force: true })
  const log = openSync(setupLog(root), 'w', 0o600)
  const script = fileURLToPath(new URL('../server/setup.mjs', import.meta.url))
  const p = spawn(process.execPath, [script, '--project', root, '--done', setupExit(root)], { env: ENV, cwd: root, detached: true, stdio: ['ignore', log, log], windowsHide: true })
  closeSync(log)
  p.on('error', () => { /* no process: it shows as stopped */ })
  p.unref()
  write(setupFile(root), JSON.stringify({ pid: p.pid ?? 0, at: Date.now(), kind }))
  return ''
}

/** How the setup is going: busy, done, or failed with the reason in a line. Nothing when none was started, or it was put away. */
export function setupState(root) {
  const s = readJson(setupFile(root), null)
  if (!s) return null
  const kind = s.kind ?? 'setup'
  const exit = secret(setupExit(root))
  if (!exit && s.pid && isAlive(s.pid)) {
    if (Date.now() - s.at < 10 * 60_000) return { kind, is: 'busy' }
    stopAll(s.pid)
    return { kind, is: 'failed', why: 'It took longer than ten minutes, so I stopped.' }
  }
  if (exit === '0') return { kind, is: 'done' }
  let last = ''
  try { last = readFileSync(setupLog(root), 'utf8').trim().split('\n').filter(Boolean).pop() ?? '' } catch { /* it never got to say */ }
  return { kind, is: 'failed', why: last.trim().slice(0, 200) || 'The setup stopped without saying why.' }
}
export function closeSetup(root) {
  if (setupState(root)?.is !== 'busy') for (const f of [setupFile(root), setupLog(root), setupExit(root)]) rmSync(f, { force: true })
}

/** Checks a key with the project's server and keeps it for that address, in a file only the person can read. Says what went wrong, never the key. */
async function keepKey(place, key) {
  const { server } = connection(place)
  if (!server) return "This project doesn't name a team server."
  if (!keyNameFrom(server)) return "The team server's address has to start with https. Nothing was sent or saved."
  const r = await fetch(`${server}/v1/live`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000) }).catch(() => null)
  if (!r) return "I couldn't reach the team server just now. Nothing was saved; try again in a moment."
  if (!r.ok) return "The team server didn't accept that key. Check it with whoever set up the project."
  keepSecret(keyPath(HOME, server), key)
  return ''
}
const NO_CLIPBOARD = "I can't read what you copied: this computer needs wl-clipboard or xclip for that. Install one (on Ubuntu, sudo apt install wl-clipboard), then press the button again."
/** The team key the person copied, read from the clipboard here so it never passes through the chat or the panel. */
export async function useCopiedKey(place) {
  const text = clipboard()
  if (text === null) return NO_CLIPBOARD
  const key = cleanKey(text)
  return key ? keepKey(place, key) : "What you copied doesn't look like a team key. It's one long line of letters and numbers."
}
/** "Yes, connect": the person says this is their team's server, so the key an earlier version saved is kept for it. */
export async function useOldKey(place) {
  const key = cleanKey(secret(oldKeyPath(HOME, connection(place).server)))
  return key ? keepKey(place, key) : "I can't find that key any more. Copy it from whoever set up the project."
}
/** The Jira API token the person copied, for someone with no Jira connection in Codex. */
export function useCopiedToken() {
  const text = clipboard()
  if (text === null) return NO_CLIPBOARD
  const token = cleanKey(text)
  if (!token) return "What you copied doesn't look like an API token. It's one long line of letters and numbers."
  keepSecret(JIRA_TOKEN, token)
  return ''
}
export const forgetToken = () => rmSync(JIRA_TOKEN, { force: true })
