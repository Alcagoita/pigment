// Where the Codex client keeps things: ~/.pigment/codex on this computer, and the project's own .pigment folder or
// team server for the numbers. The hook and the panel are separate, short processes, so everything shared is a
// file: a chat's events are only ever added to, and the rest changes under a lock.
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  addPrompt, cleanKey, CONFIG_FILE, deliver, emptyLedger, keyPath, linesByFile, LOCAL_GITIGNORE, NO_TICKET, parseConfig, parseLines,
  personName, prune, slug, statusFor, teamPost, ticketFrom, toLine, withLines,
} from '../core/lib.ts'
import { emptyChat, fold, taskFor } from './count.mjs'
import { CHATS, DIR, eventsFile, isId, touchBeat } from './events.mjs'

const HOME = homedir()
const PROJECTS = join(DIR, 'projects')

const readJson = (file, or) => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return or } }
/** Written beside and moved into place, so a reader never sees half a file. */
function write(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, file)
}
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/** One process at a time. Gives up after `waitMs`; a lock left by a process that died is taken over. */
function take(name, waitMs) {
  mkdirSync(DIR, { recursive: true })
  const lock = join(DIR, `${name}.lock`)
  for (const until = Date.now() + waitMs; ;) {
    try { mkdirSync(lock); return () => rmSync(lock, { recursive: true, force: true }) } catch (err) { if (err.code !== 'EEXIST') throw err }
    try { if (Date.now() - statSync(lock).mtimeMs > 60_000) { rmSync(lock, { recursive: true, force: true }); continue } } catch { continue }
    if (Date.now() >= until) return null
    sleep(20)
  }
}

// ── The project ───────────────────────────────────────────────────

function git(cwd, args) {
  try { return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return '' }
}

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

/** The project's choice and this computer's key for it. The key is only ever put in a request's header. */
export function connection(place) {
  const read = dir => { try { return parseConfig(readFileSync(join(dir, CONFIG_FILE), 'utf8')) } catch { return null } }
  const config = read(place.root) ?? read(place.folder)
  const server = config?.serverUrl ?? ''
  const file = keyPath(HOME, server)
  let teamKey = ''
  if (file) { try { teamKey = readFileSync(file, 'utf8').trim() } catch { /* not on this computer */ } }
  return { server, teamKey, status: statusFor(config, { serverUrl: '', teamKey }) }
}

async function post(to, path, body, ms = 4000) {
  try { return (await fetch(to.server + path, { ...teamPost(to.teamKey, body), signal: AbortSignal.timeout(ms) })).ok } catch { return false }
}
export async function getTeam(to, path, ms = 4000) {
  const r = await fetch(to.server + path, { headers: { accept: 'application/json', authorization: `Bearer ${to.teamKey}` }, signal: AbortSignal.timeout(ms) })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return r.json()
}

/** Every line in the project's own files, whichever tool and person wrote them. */
export function localLines(root) {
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
export function settle(session, place, { now, when, claim, waitMs = 5000 }) {
  if (!isId(session)) return null
  const release = take(keyFor(place.root), waitMs)
  if (!release) return null // the events are safe in their file: the next settle counts them
  try {
    const p = loadProject(place.root)
    let chat = { ...(readJson(chatFile(session), null) ?? emptyChat(session)), ...place }
    const person = personName(undefined, git(place.folder, ['config', 'user.name']))
    const look = () => {
      const branch = branchTicket(place.folder)
      const others = Object.values(p.ledger.sessions).filter(s => s.session !== session && p.folders[s.session] === place.folder)
      const r = claim && branch !== NO_TICKET ? { ticket: branch, held: undefined } : taskFor(chat, branch, p.owners[place.folder], others, now)
      chat = { ...chat, ...r, branch, lookedAt: now }
    }
    const count = () => {
      const { events, cursor } = eventsAfter(session, chat.cursor)
      const f = fold(chat, events, when === 'over')
      chat = { ...f.chat, cursor }
      for (const r of f.rows) {
        const row = { ...r, ticket: chat.ticket }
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
  if (to.status !== 'local' && to.status !== 'cloud') return
  const done = take(`send-${keyFor(place.root)}`, 0)
  if (!done) return
  try {
    for (const until = Date.now() + budgetMs; Date.now() < until;) {
      const some = loadProject(place.root).waiting.slice(0, to.status === 'local' ? undefined : 5)
      if (some.length === 0) return
      const left = await deliver(some, to.status, { append: async lines => appendLocal(place.root, lines), post: line => post(to, '/v1/prompt', line) })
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

const setupFile = root => join(DIR, `setup-${keyFor(root)}.json`)
const setupLog = root => join(DIR, `setup-${keyFor(root)}.log`)
const isAlive = pid => { try { process.kill(pid, 0); return true } catch { return false } }

/**
 * "Set it up": the team server on the person's own Cloudflare account, with the script Pigment ships; they only log in.
 * It runs on its own, so closing the panel doesn't stop it. Says why it couldn't start, or nothing.
 */
export function startSetup(root) {
  if (setupState(root)?.is === 'busy') return ''
  // An app opened from the Dock has a short PATH, without the places Node.js installs to.
  const env = { ...process.env, PATH: `${process.env.PATH ?? '/usr/bin:/bin'}:/opt/homebrew/bin:/usr/local/bin` }
  try { execFileSync('sh', ['-c', 'command -v npx && command -v node'], { env, stdio: 'ignore' }) } catch { return 'Node.js is needed first, from nodejs.org. Install it, then press Set it up again.' }
  mkdirSync(DIR, { recursive: true })
  const log = openSync(setupLog(root), 'w', 0o600)
  const p = spawn('bash', [fileURLToPath(new URL('../server/setup.sh', import.meta.url)), '--project', root], { env, cwd: root, detached: true, stdio: ['ignore', log, log] })
  closeSync(log)
  p.on('error', () => { /* no process: it shows as stopped */ })
  p.unref()
  write(setupFile(root), JSON.stringify({ pid: p.pid ?? 0, at: Date.now() }))
  return ''
}

/** How the setup is going: busy, done, or failed with the reason in a line. Nothing when none was started, or it was put away. */
export function setupState(root) {
  const s = readJson(setupFile(root), null)
  if (!s) return null
  if (s.pid && isAlive(s.pid)) {
    if (Date.now() - s.at < 10 * 60_000) return { is: 'busy' }
    try { process.kill(-s.pid) } catch { /* it just finished */ }
    return { is: 'failed', why: 'It took longer than ten minutes, so I stopped.' }
  }
  const { status } = connection({ root, folder: root })
  if (status === 'cloud') return { is: 'done' }
  let last = ''
  try { last = readFileSync(setupLog(root), 'utf8').trim().split('\n').filter(Boolean).pop() ?? '' } catch { /* it never got to say */ }
  return { is: 'failed', why: last.trim().slice(0, 200) || 'The setup stopped without saying why.' }
}
export function closeSetup(root) {
  if (setupState(root)?.is !== 'busy') for (const f of [setupFile(root), setupLog(root)]) rmSync(f, { force: true })
}

const CLIPBOARD = [['pbpaste', []], ['wl-paste', ['-n']], ['xclip', ['-selection', 'clipboard', '-o']]]

/**
 * The team key the person copied, read from the clipboard here so it never passes through the chat or the panel.
 * Checked with the server, then kept in a file only they can read. Answers with a sentence, never the key.
 */
export async function useCopiedKey(place) {
  const { server } = connection(place)
  const file = keyPath(HOME, server)
  if (!file) return "This project doesn't name a team server."
  let text = ''
  for (const [cmd, args] of CLIPBOARD) {
    try { text = execFileSync(cmd, args, { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }); break } catch { /* the next one */ }
  }
  const key = cleanKey(text)
  if (!key) return "What you copied doesn't look like a team key. It's one long line of letters and numbers."
  const r = await fetch(`${server}/v1/live`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000) }).catch(() => null)
  if (!r) return "I couldn't reach the team server just now. Nothing was saved; try again in a moment."
  if (!r.ok) return "The team server didn't accept that key. Check it with whoever set up the project."
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, key, { mode: 0o600 })
  return ''
}
