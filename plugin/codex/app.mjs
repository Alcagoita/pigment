// What Pigment asks of Codex itself, through the app-server it ships: a tool of the Jira connection the person is
// signed in to, a handoff written by a quiet copy of the chat, and the prompts' own words, to show and never keep.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { toTokens } from './events.mjs'

const BUNDLED = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'
/** An app opened from the Dock has a short PATH, without the places Node.js and Codex install to. */
export const ENV = { ...process.env, PATH: `${process.env.PATH ?? '/usr/bin:/bin'}:/opt/homebrew/bin:/usr/local/bin` }
const codex = () => process.env.PIGMENT_CODEX || (existsSync(BUNDLED) ? BUNDLED : 'codex')

/** One connection to Codex. Nothing here can hang: every request gives up in time. */
function connect() {
  const child = spawn(codex(), ['app-server'], { env: ENV, stdio: ['pipe', 'pipe', 'ignore'] })
  const waiting = new Map(), hears = new Set()
  let n = 0, isClosed = false
  const end = () => { isClosed = true; for (const w of waiting.values()) w.no(new Error('Codex closed the connection')); waiting.clear() }
  child.on('error', end); child.on('close', end); child.stdin.on('error', end)
  const say = m => { if (!isClosed) child.stdin.write(JSON.stringify(m) + '\n') }
  createInterface({ input: child.stdout }).on('line', line => {
    let m
    try { m = JSON.parse(line) } catch { return }
    if (m.method && m.id !== undefined) return say({ id: m.id, error: { code: -32601, message: 'Not here' } }) // nobody to ask
    if (m.method) { for (const h of hears) h(m); return }
    const w = waiting.get(m.id)
    waiting.delete(m.id)
    if (w) m.error ? w.no(new Error(String(m.error.message ?? 'Codex refused').slice(0, 200))) : w.ok(m.result)
  })
  const ask = (method, params, ms = 20_000) => new Promise((ok, no) => {
    if (isClosed) return no(new Error('Codex is not there'))
    const id = ++n
    const timer = setTimeout(() => { waiting.delete(id); no(new Error('Codex took too long')) }, ms)
    const done = f => v => { clearTimeout(timer); f(v) }
    waiting.set(id, { ok: done(ok), no: done(no) })
    say({ id, method, params })
  })
  const ready = ask('initialize', { clientInfo: { name: 'pigment', title: 'Pigment', version: '1' }, capabilities: { experimentalApi: true } }).then(() => say({ method: 'initialized' }))
  ready.catch(() => {})
  return { ask: async (...a) => { await ready; return ask(...a) }, on: h => { hears.add(h); return () => hears.delete(h) }, close: () => { isClosed = true; child.kill() }, isOpen: () => !isClosed }
}

let shared, idle
const threads = new Map()
/** The shared connection, closed after a quiet minute. */
function app() {
  if (!shared?.isOpen()) { shared = connect(); threads.clear() }
  clearTimeout(idle)
  idle = setTimeout(closeApp, 60_000)
  idle.unref()
  return shared
}
export function closeApp() { clearTimeout(idle); shared?.close(); shared = undefined; threads.clear() }

/** The person's own servers, by name. A thread of Pigment's starts none of them but the one it needs, and no hooks. */
async function quiet(root, keep) {
  const { config } = await app().ask('config/read', { includeLayers: false, cwd: root })
  const own = Object.keys(config?.mcp_servers ?? {})
  return {
    'features.hooks': false,
    ...(keep === undefined || own.includes(keep) || keep === APPS ? { 'features.plugins': false } : {}),
    ...(keep === APPS ? {} : { 'features.apps': false }),
    ...Object.fromEntries(own.filter(s => s !== keep).map(s => [`mcp_servers.${s}.enabled`, false])),
  }
}

// ── Jira ──────────────────────────────────────────────────────────

/** ChatGPT's own connectors, all behind one server; each tool's name starts with its connector's. */
const APPS = 'codex_apps'
const SEARCH = 'searchJiraIssuesUsingJql'

/** The connection with Jira's search: one of the person's MCP servers, else ChatGPT's Atlassian connector. */
export async function findJiraServer(root) {
  let list
  try { list = JSON.parse(execFileSync(codex(), ['mcp', 'list', '--json'], { cwd: root, env: ENV, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] })) } catch {
    return { why: "I couldn't check Codex's connections for Jira." }
  }
  const named = list.filter(s => s.enabled && /jira|atlassian/i.test(`${s.name} ${s.transport?.url ?? ''} ${(s.transport?.args ?? []).join(' ')}`))
  for (const name of [...named.map(s => s.name), APPS]) {
    const r = await app().ask('mcpServerStatus/list', { serverName: name, detail: 'toolsAndAuthOnly' }).catch(() => null)
    const tool = r?.data?.flatMap(s => Object.keys(s.tools ?? {})).find(t => t.endsWith(SEARCH))
    if (tool) return { server: JSON.stringify([name, tool.slice(0, -SEARCH.length)]) }
  }
  const out = named.find(s => s.auth_status === 'not_logged_in')
  return { why: out ? `Codex knows a Jira connection (${out.name}), but you aren't signed in to it. Sign in in Settings, under MCP servers.` : "I don't see a Jira connection in Codex. Add Atlassian in Settings, under MCP servers or Plugins, and sign in." }
}

export async function callJira(root, server, tool, args = {}) {
  const [name, prefix] = JSON.parse(server)
  const key = `${name} ${root}`
  const a = app()
  if (!threads.has(key)) {
    threads.set(key, quiet(root, name).then(config => a.ask('thread/start', { ephemeral: true, cwd: root, config })).then(r => r.thread.id))
    threads.get(key).catch(() => threads.delete(key))
  }
  return a.ask('mcpServer/tool/call', { threadId: await threads.get(key), server: name, tool: prefix + tool, arguments: args }, 45_000)
}

// ── The chat itself ───────────────────────────────────────────────

/**
 * Asks a copy of the chat something, and lets the copy go: the chat itself doesn't change, nothing runs and nothing
 * is written. The answer, and the tokens it took.
 */
export async function askCopy(session, root, text) {
  const a = connect()
  try {
    // Its own connection: closing it is what lets the copy go.
    const { config } = await a.ask('config/read', { includeLayers: false, cwd: root })
    const off = Object.fromEntries(Object.keys(config?.mcp_servers ?? {}).map(s => [`mcp_servers.${s}.enabled`, false]))
    const f = await a.ask('thread/fork', { threadId: session, ephemeral: true, excludeTurns: true, sandbox: 'read-only', approvalPolicy: 'never', config: { ...off, 'features.hooks': false, 'features.plugins': false, 'features.apps': false } }, 60_000)
    let said = ''
    const used = []
    const over = new Promise((ok, no) => {
      const timer = setTimeout(() => no(new Error('The summary took too long')), 4 * 60_000)
      a.on(m => {
        if (m.params?.threadId !== f.thread.id) return
        if (m.method === 'item/completed' && m.params.item?.type === 'agentMessage') said = m.params.item.text ?? said
        if (m.method === 'thread/tokenUsage/updated' && m.params.tokenUsage?.last) {
          const u = m.params.tokenUsage.last
          used.push(toTokens({ input_tokens: u.inputTokens, cached_input_tokens: u.cachedInputTokens, cache_write_input_tokens: u.cacheWriteInputTokens, output_tokens: u.outputTokens }))
        }
        if (m.method === 'turn/completed') { clearTimeout(timer); m.params.turn?.status === 'completed' ? ok() : no(new Error('The summary stopped')) }
      })
    })
    over.catch(() => {})
    await a.ask('turn/start', { threadId: f.thread.id, environments: [], input: [{ type: 'text', text, text_elements: [] }] }, 60_000)
    try { await over } catch (err) { throw Object.assign(err, { model: f.model, used }) }
    return { text: said.trim(), model: f.model, used }
  } finally { a.close() }
}

/** The latest prompts' first words, by turn, from Codex's own history. For the screen: they are never written down. */
export async function promptTitles(session) {
  const r = await app().ask('thread/turns/list', { threadId: session, limit: 50, itemsView: 'summary' })
  return new Map((r.data ?? []).map(t => {
    const words = (t.items ?? []).filter(i => i.type === 'userMessage').flatMap(i => i.content ?? []).map(c => c.text ?? '').join(' ')
    return [t.id, words.replace(/\s+/g, ' ').trim().slice(0, 60) || '(no text)']
  }))
}

/** How many tokens a chat on this model holds, as Codex has it; undefined when it doesn't say. */
export function windowOf(model) {
  try {
    const list = JSON.parse(readFileSync(join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'models_cache.json'), 'utf8')).models
    const m = list.find(x => x.slug === model)
    return m?.context_window ? Math.round(m.context_window * (m.effective_context_window_percent ?? 100) / 100) : undefined
  } catch { return undefined }
}
