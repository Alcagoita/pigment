// Run: node plugin/codex/test.mjs — the Codex client as Codex runs it: the real hook and panel, a throwaway home and
// project, and the team server's own code over an in-memory database. Nothing leaves this computer.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, delimiter, join as joined } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { handle } from '../server/src/index.js'
import { d1 } from '../server/test-d1.mjs'
import { costOf, emptyChat, fold, taskFor } from './count.mjs'
import { toTokens } from './events.mjs'

const isWindows = process.platform === 'win32'
/** Windows takes either slash; here everything is written with one, so paths can be compared. */
const slashed = p => (isWindows ? p.replaceAll('\\', '/') : p)
const join = (...a) => slashed(joined(...a))
const here = slashed(fileURLToPath(new URL('.', import.meta.url)))
const near = (a, b, why) => assert.ok(Math.abs(a - b) < 1e-9, `${why ?? ''} ${a} is not ${b}`)
const json = f => JSON.parse(readFileSync(f, 'utf8'))

// Each part has a home and projects of its own, so they run at the same time: "node test.mjs oneChat" runs one.
const parts = { onThisComputer, oneChat, inMyCloud, inASharedFolder, aLookAlike, withSettings, withATeamServer }
const only = process.argv[2]
if (!only) {
  const codes = await Promise.all(Object.keys(parts).map(n => new Promise(ok => spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url), n], { stdio: 'inherit' }).on('close', ok))))
  if (codes.some(Boolean)) process.exit(1)
  console.log('codex tests passed')
  process.exit()
}

// ── The package ───────────────────────────────────────────────────
const manifest = json(join(here, '../.codex-plugin/plugin.json'))
assert.equal(manifest.version, json(join(here, '../.claude-plugin/plugin.json')).version, 'one release, one version')
for (const f of [manifest.hooks, manifest.mcpServers, manifest.skills]) assert.ok(existsSync(join(here, '..', f)), f)

// ── Cost ──────────────────────────────────────────────────────────
const M = 'gpt-6.3-astra'
const use = (input, cached, output, written = 0) => ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: written, output_tokens: output })
const cost = (...a) => costOf(M, toTokens(use(...a)))
assert.deepEqual(toTokens(use(100, 60, 5, 10)), { input: 30, output: 5, cacheRead: 60, cacheWrite: 10 }, 'the parts add up to the input, once')
near(cost(1_000_000 / 10, 0, 0), 0.8)
near(cost(272_000, 0, 1000), 2.216, 'the last request at the short rate')
near(cost(272_001, 0, 1000), 4.412016, 'one token more and the whole request costs the long rate')
assert.equal(costOf('gpt-99', toTokens(use(1, 0, 0))), undefined)
near(costOf('gpt-6.3-astra-2026-12-01', toTokens(use(100_000, 0, 0))), 0.8, 'a dated id is the same model')
near(costOf('gpt-5.5-pro', toTokens(use(100_000, 100_000, 0))), 3, 'no cache price of its own: the input price, never free')

// ── Prompts out of events ─────────────────────────────────────────
const MIN = 60_000
const start = (turn, at) => ({ t: 'start', turn, at })
const end = (turn, at) => ({ t: 'end', turn, at })
const request = (turn, at, more = {}) => ({ t: 'request', turn, at, model: M, kind: 'sampling', ...toTokens(use(100_000, 0, 0)), ...more }) // $0.80
const run = (events, chat = emptyChat('s'), isOver) => fold(chat, events, isOver)
{
  const a = run([start('a', 0), request('a', 1000), request('a', 2000), end('a', 2 * MIN)])
  assert.equal(a.rows.length, 1, 'two requests, one prompt')
  near(a.rows[0].usd, 1.6)
  assert.deepEqual([a.rows[0].input, a.rows[0].activeMs, a.rows[0].model], [200_000, 2 * MIN, M])
  const b = run([start('b', 7 * MIN), request('b', 7.5 * MIN), end('b', 8 * MIN)], a.chat)
  assert.equal(b.rows[0].activeMs, 6 * MIN, 'five minutes of reading before it count as work')
  assert.equal(run([start('b', 30 * MIN), request('b', 30.5 * MIN), end('b', 31 * MIN)], a.chat).rows[0].activeMs, MIN, 'a long pause does not')

  // A request that arrives once its prompt was counted goes into the next prompt, not into one of its own.
  const late = run([request('a', 3 * MIN)], a.chat)
  assert.equal(late.rows.length, 0)
  near(run([start('c', 4 * MIN), request('c', 4 * MIN), end('c', 5 * MIN)], late.chat).rows[0].usd, 1.6)
  // The chat closing counts what was left.
  near(run([], late.chat, true).rows[0].usd, 0.8)
}
{
  // The end seen before the only request: still one prompt, with its cost.
  const early = run([start('a', 0), end('a', MIN)])
  assert.equal(early.rows.length, 0)
  near(run([request('a', MIN + 5)], early.chat).rows[0].usd, 0.8)
  // A helper agent has a turn id of its own; its cost is the running prompt's, and the model stays the chat's.
  const helped = run([start('a', 0), request('a', 1), request('zz', 2, { agent: true, model: 'gpt-6-luna' }), end('a', 3)])
  assert.equal(helped.rows.length, 1)
  near(helped.rows[0].usd, 0.81)
  assert.equal(helped.rows[0].model, M)
  assert.equal(helped.chat.size, 100_000, "the size is the chat's, not the helper's")
  // Shortening a long chat between prompts: no prompt of its own.
  const compact = run([request('x', 5, { kind: 'background_compaction' })], helped.chat)
  assert.equal(compact.rows.length, 0)
  near(compact.chat.carry.usd, 0.8)
  // Codex quit mid-prompt: the next prompt closes it, up to its last request.
  const quit = run([start('a', 0), request('a', MIN), start('b', 60 * MIN), request('b', 61 * MIN)])
  assert.deepEqual(quit.rows.map(r => [r.at, r.activeMs]), [[MIN, MIN]])
  // A prompt stopped before anything was asked of a model isn't one.
  assert.equal(run([start('a', 0), end('a', 1), start('b', 2)]).rows.length, 0)
  // The hook approved mid-prompt: counted from the first request seen.
  assert.equal(run([request('a', 1), end('a', 2)]).rows.length, 1)
  // Read in pieces or at once, the money is the same.
  const all = [start('a', 0), request('a', 1), request('h', 2, { agent: true }), end('a', 3), request('a', 4), start('b', 5), request('b', 6), end('b', 7)]
  const whole = run(all, undefined, true)
  let chat = emptyChat('s'), n = 0
  for (const e of all) { const r = run([e], chat); chat = r.chat; n += r.rows.length }
  const rest = run([], chat, true)
  near(rest.chat.usd, whole.chat.usd); near(rest.chat.usd, 3.2)
  assert.equal(n + rest.rows.length, 2)
  assert.deepEqual(run([request('a', 1, { model: 'gpt-99' })]).chat.unknown, ['gpt-99'])
}

// ── Whose branch it is ────────────────────────────────────────────
{
  const me = { ...emptyChat('me'), branch: 'KAN-1', ticket: 'KAN-1', lookedAt: 100 }
  const other = lastAt => [{ session: 'other', person: 'A', ticket: 'KAN-1', usd: 0, lastAt }]
  assert.deepEqual(taskFor(emptyChat('me'), 'KAN-1', undefined, [], 200), { ticket: 'KAN-1', held: undefined })
  assert.deepEqual(taskFor(emptyChat('me'), 'KAN-1', { ticket: 'KAN-1', session: 'other', at: 150 }, other(150), 200), { ticket: 'No ticket', held: 'KAN-1' })
  assert.equal(taskFor(me, 'KAN-2', undefined, other(50), 200).ticket, 'KAN-2', 'nobody else was at work, so the move is mine')
  assert.deepEqual(taskFor(me, 'KAN-2', undefined, other(150), 200), { ticket: 'KAN-1', held: 'KAN-2' }, 'someone else was: I keep mine')
  assert.equal(taskFor(me, 'No ticket', undefined, [], 200).ticket, 'No ticket')
}

// ── As Codex runs it ──────────────────────────────────────────────
const tmp = slashed(realpathSync.native(mkdtempSync(join(tmpdir(), 'pigment codex '))))
const home = join(tmp, 'home'), bin = join(tmp, 'bin')
mkdirSync(home); mkdirSync(bin)
const same = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'))
const env = { ...same, HOME: home, USERPROFILE: home, PATH: bin + delimiter + process.env.PATH, PIGMENT_CODEX: join(bin, 'codex.cjs'), PIGMENT_POWERSHELL: join(bin, 'powershell.mjs'), CODEX_HOME: join(home, '.codex'), GIT_CONFIG_GLOBAL: join(home, 'none'), GIT_CONFIG_SYSTEM: join(home, 'none') }
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim()
function project(name, branch) {
  const dir = join(tmp, name)
  mkdirSync(dir)
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.name', 'Ana Lima'); git(dir, 'config', 'user.email', 'ana@example.test')
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'first')
  if (branch) git(dir, 'switch', '-q', '-c', branch)
  return dir
}
/** A program of the test's own, for whichever system: `js` is what it does. */
function program(name, js) {
  writeFileSync(join(bin, `${name}.mjs`), js)
  if (isWindows) writeFileSync(join(bin, `${name}.cmd`), `@"${process.execPath}" "${join(bin, `${name}.mjs`)}" %*\r\n`)
  else writeFileSync(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, `${name}.mjs`)}" "$@"\n`, { mode: 0o755 })
}
// Started as Codex starts them: the hook's own line for this system, from a shell, and the panel's launcher.
const line = json(join(here, 'hooks.json')).hooks.Stop[0].hooks[0][isWindows ? 'commandWindows' : 'command'].replaceAll('${PLUGIN_ROOT}', joined(here, '..').replace(/[\\/]$/, ''))
const launch = (args, more) => (args[0] === 'hook'
  ? spawn([line, ...args.slice(1)].join(' '), { env: { ...env, ...more }, cwd: tmp, shell: true })
  : isWindows ? spawn('cmd', ['/d', '/c', 'call', joined(here, 'run.cmd'), ...args], { env: { ...env, ...more }, cwd: tmp }) : spawn(join(here, 'run'), args, { env: { ...env, ...more }, cwd: tmp }))
const exec = (args, input, more) => new Promise((ok, no) => {
  const p = launch(args, more)
  let out = '', err = ''
  p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { err += d })
  p.on('close', code => (code ? no(new Error(err || `exit ${code}`)) : ok(out)))
  p.stdin.end(input)
})
const SECRET = 'the-words-of-the-prompt'
async function hook(event, session, cwd, more = {}) {
  const out = await exec(['hook'], JSON.stringify({ hook_event_name: event, session_id: session, thread_id: session, cwd, transcript_path: `/x/${SECRET}`, model: M, ...more }))
  assert.equal(out, '', 'nothing said: Codex would hand it to the model')
}
async function prompt(session, cwd, turn, usage = [use(100_000, 0, 0)]) {
  await hook('UserPromptSubmit', session, cwd, { turn_id: turn, prompt: SECRET })
  for (const token_usage of usage) await hook('PostModelRequest', session, cwd, { turn_id: turn, kind: 'sampling', status: 'completed', token_usage })
  await hook('Stop', session, cwd, { turn_id: turn, last_assistant_message: SECRET })
}
async function panel(session, name = 'pigment', args = {}, more = {}) {
  const lines = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, { method: 'notifications/initialized' },
    { id: 2, method: 'tools/call', params: { name, arguments: args, _meta: { threadId: session } } }, { id: 3, method: 'nope' },
  ]
  const out = (await exec(['panel'], lines.map(l => JSON.stringify({ jsonrpc: '2.0', ...l })).join('\n') + '\n', more)).trim().split('\n').map(l => JSON.parse(l))
  assert.equal(out.length, 3)
  assert.equal(out.find(m => m.id === 3).error.code, -32601)
  return out.find(m => m.id === 2).result.structuredContent
}
/** The panel left open, as in the app: `see(tool, args)`, once for each look. */
function openPanel(session, more = {}) {
  const p = launch(['panel'], more)
  p.stderr.pipe(process.stderr)
  const waiting = new Map()
  let id = 0
  createInterface({ input: p.stdout }).on('line', l => { const m = JSON.parse(l); waiting.get(m.id)(m.result); waiting.delete(m.id) })
  const ask = (name, args = {}) => new Promise(ok => { waiting.set(++id, ok); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, _meta: { threadId: session } } }) + '\n') })
  const see = async (name = 'pigment', args) => (await ask(name, args)).structuredContent
  const until = async (what, is) => { for (let i = 0; i < 100; i++) { const v = await see(); if (is(v)) return v; await new Promise(ok => setTimeout(ok, 50)) } assert.fail(`never ${what}`) }
  return { see, ask, until, press: (button, value) => see('pigment_press', { button, ...(value ? { value } : {}) }), close: () => new Promise(ok => { p.on('close', ok); p.stdin.end() }) }
}
const card = (v, id) => v.cards.find(c => c.id === id)
// Helpers may still be at work as the test looks: a file that has just gone isn't there.
const listed = dir => { try { return readdirSync(dir, { withFileTypes: true }) } catch (err) { if (err.code === 'ENOENT') return []; throw err } }
const textOf = f => { try { return readFileSync(f, 'utf8') } catch (err) { if (err.code === 'ENOENT') return ''; throw err } }
const isRunning = pid => { try { process.kill(pid, 0); return true } catch { return false } }
const files = dir => listed(dir).flatMap(f => (f.name === '.git' ? [] : f.isDirectory() ? files(join(dir, f.name)) : [join(dir, f.name)]))
const isPrivate = f => isWindows || (statSync(f).mode & 0o777) === 0o600 // on Windows the person's own folder is
const linesIn = dir => files(join(dir, '.pigment')).filter(f => f.endsWith('.jsonl')).flatMap(f => readFileSync(f, 'utf8').trim().split('\n').map(l => ({ file: basename(f), ...JSON.parse(l) })))

// A stand-in for Codex itself, with the person's Jira behind it: what it was asked is kept, one line each.
mkdirSync(join(home, '.codex'))
writeFileSync(join(home, '.codex', 'models_cache.json'), JSON.stringify({ models: [{ slug: M, context_window: 272_000, effective_context_window_percent: 95 }] }))
const NOW = Date.now(), iso = ms => new Date(ms).toISOString()
const DAY = 24 * 60 * MIN
writeFileSync(join(tmp, 'jira.json'), JSON.stringify({ status: 'In Progress' }))
writeFileSync(join(bin, 'codex.cjs'), `const { appendFileSync, readFileSync } = require('node:fs')
if (process.argv[2] === 'mcp') { console.log(JSON.stringify([{ name: 'files', enabled: true, transport: {} }, { name: 'work', enabled: true, transport: { url: 'https://mcp.atlassian.com/v1/mcp' } }])); process.exit() }
const say = m => console.log(JSON.stringify(m))
const sprint = (id, name, state, from, to) => ({ id, name, state, startDate: new Date(from).toISOString(), endDate: new Date(to).toISOString(), ...(state === 'closed' ? { completeDate: new Date(to).toISOString() } : {}) })
const NOW = ${NOW}, DAY = ${DAY}
const s23 = sprint(23, 'Sprint 23', 'active', NOW - 2 * DAY, NOW + 5 * DAY), s22 = sprint(22, 'Sprint 22', 'closed', NOW - 9 * DAY, NOW - 2 * DAY)
const issue = (key, summary, status, category, sprints, more) => ({ key, fields: { summary, status: { name: status, statusCategory: { key: category } }, statuscategorychangedate: new Date(NOW - DAY).toISOString(), customfield_10020: sprints, ...more } })
const issues = () => [
  issue('KAN-90', '<b>Invite</b> a friend', JSON.parse(readFileSync('${join(tmp, 'jira.json')}')).status, 'indeterminate', [s23], { timeoriginalestimate: 3600 }),
  issue('KAN-91', 'Settle up', 'In Progress', 'indeterminate', [s23], { assignee: { displayName: 'Rui' } }),
  issue('KAN-80', 'Sign in', 'Done', 'done', [s22], { resolutiondate: new Date(NOW - 3 * DAY).toISOString() }),
]
const search = jql => { const k = /^key = (\\S+)$/.exec(jql); return issues().filter(i => k ? i.key === k[1] : /openSprints/.test(jql) ? i.fields.customfield_10020[0].id === 23 : /sprint = (\\d+)/.test(jql) ? String(i.fields.customfield_10020[0].id) === /sprint = (\\d+)/.exec(jql)[1] : true) }
const tools = {
  getAccessibleAtlassianResources: () => [{ id: 'site', url: 'https://team.atlassian.net' }],
  searchJiraIssuesUsingJql: a => ({ issues: search(a.jql) }),
  addWorklogToJiraIssue: () => ({ id: '1' }),
}
const answers = {
  initialize: () => ({}),
  'config/read': () => ({ config: { mcp_servers: { files: {}, work: {} } } }),
  'mcpServerStatus/list': p => ({ data: p.serverName === 'work' ? [{ name: 'work', tools: Object.fromEntries(Object.keys(tools).map(t => [t, {}])) }] : [] }),
  'thread/start': () => ({ thread: { id: 'quiet' } }),
  'mcpServer/tool/call': p => ({ content: [{ type: 'text', text: JSON.stringify(tools[p.tool](p.arguments)) }] }),
  'thread/turns/list': () => ({ data: ['t1', 't2', 't3', 't4'].map(id => ({ id, items: [{ type: 'userMessage', content: [{ type: 'text', text: 'the words\\n of ' + id }] }] })) }),
  'thread/fork': () => ({ thread: { id: 'copy' }, model: '${M}' }),
  'turn/start': () => { setTimeout(() => {
    say({ method: 'thread/tokenUsage/updated', params: { threadId: 'copy', tokenUsage: { last: { inputTokens: 100000, cachedInputTokens: 0, outputTokens: 500 } } } })
    say({ method: 'item/completed', params: { threadId: 'copy', item: { type: 'agentMessage', text: 'The note.' } } })
    say({ method: 'turn/completed', params: { threadId: 'copy', turn: { status: 'completed' } } }) }, 200); return {} },
}
require('node:readline').createInterface({ input: process.stdin }).on('line', l => {
  const m = JSON.parse(l); if (m.id === undefined) return
  appendFileSync('${join(tmp, 'asked.txt')}', m.method + ' ' + JSON.stringify(m.params) + '\\n')
  say(answers[m.method] ? { id: m.id, result: answers[m.method](m.params) } : { id: m.id, error: { message: 'no ' + m.method } })
}).on('close', () => process.exit())
`)
const asked = () => readFileSync(join(tmp, 'asked.txt'), 'utf8').trim().split('\n')
// The clipboard, the browser and the window to choose a folder: files the test writes and reads.
const board = join(tmp, 'clipboard.txt'), pages = join(tmp, 'opened.txt'), picks = join(tmp, 'picks.txt')
const fs = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'\n`
const PASTES = `process.stdout.write(existsSync('${board}') ? readFileSync('${board}', 'utf8') : '')`
const COPIES = `writeFileSync('${board}', readFileSync(0))`
if (isWindows) {
  // What Windows' own scripting is asked, told by the script; the real thing is tried in try.mjs.
  writeFileSync(join(bin, 'powershell.mjs'), `${fs}const script = process.argv.at(-1), say = t => process.stdout.write(encodeURIComponent(t) + '\\r\\n')
if (script.includes('Get-Clipboard')) say(existsSync('${board}') ? readFileSync('${board}', 'utf8') : '')
else if (script.includes('Set-Clipboard')) ${COPIES}
else if (script.includes('Invoke-Item')) appendFileSync('${pages}', decodeURIComponent(/'(\\S+)'\\)/.exec(script)[1]).replaceAll('\\\\', '/') + '\\n')
else if (script.includes('FolderBrowserDialog')) existsSync('${picks}') ? say(readFileSync('${picks}', 'utf8')) : process.exit(1)
else process.exit(1)`)
} else {
  program('pbcopy', fs + COPIES); program('pbpaste', fs + PASTES)
  for (const cmd of ['open', 'xdg-open']) program(cmd, `${fs}appendFileSync('${pages}', process.argv[2] + '\\n')`)
  program('osascript', `${fs}existsSync('${picks}') ? console.log(readFileSync('${picks}', 'utf8')) : process.exit(1)`)
}
const copied = () => readFileSync(board, 'utf8')
const putOnClipboard = text => writeFileSync(board, text)
const opened = () => readFileSync(pages, 'utf8').trim().split('\n')

async function onThisComputer() {
  const app = project('app', 'KAN-55-invite')
  assert.deepEqual(await panel('c1'), { isCounted: false, settings: { role: 'developer', person: '', projectFolder: '', logOnStatus: '', serverUrl: '', jiraSite: '', jiraProject: '', jiraEmail: '', hasToken: false }, busy: [] }, 'a chat with nothing yet')

  // Before the project has a place for them, the numbers wait.
  await prompt('c1', app, 't1', [use(100_000, 0, 0), { ...use(100_000, 0, 0) }])
  let v = await panel('c1')
  assert.deepEqual([v.storage, v.waiting, v.prompt.usd, v.task.label, v.task.usd, v.chat.usd, v.chat.prompts], ['unchosen', 1, '$1.60', 'This task · KAN-55', '$1.60', '$1.60', '1 prompt'])
  assert.equal(v.prompt.note, 'GPT-6.3 Astra · 0 written · 0 read from memory')
  assert.ok(!existsSync(join(app, '.pigment')), 'nothing written in the project before the choice')

  // "Just on this computer": they go into the project's own files, and later ones follow.
  v = await panel('c1', 'pigment_press', { button: 'local' })
  assert.deepEqual([v.storage, v.waiting, v.task.usd], ['local', 0, '$1.60'])
  await prompt('c1', app, 't2')
  let lines = linesIn(app)
  assert.deepEqual(lines.map(l => [l.tool, l.person, l.ticket, l.usd, l.model, l.session]), [['codex', 'Ana Lima', 'KAN-55', 1.6, M, 'c1'], ['codex', 'Ana Lima', 'KAN-55', 0.8, M, 'c1']])
  assert.match(lines[0].file, /^ana-lima-\d{4}-\d{2}\.codex\.jsonl$/)
  assert.equal(git(app, 'status', '--porcelain', '--untracked-files=all').includes('.jsonl'), false, 'out of git')

  // Claude Code's work on the same task is on the same total.
  writeFileSync(join(app, '.pigment', 'rui-2026-12.jsonl'), JSON.stringify({ at: 1, session: 'cl', person: 'Rui', ticket: 'KAN-55', usd: 5, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, activeMs: 0, model: 'claude-opus-5-5' }) + '\n')
  v = await panel('c1')
  assert.deepEqual([v.task.usd, v.task.note, v.chat.usd], ['$7.40', 'Opus 5.5 68% · GPT-6.3 Astra 32% · 3 prompts', '$2.40'])

  // The running prompt shows as it goes, and looking doesn't count it.
  await hook('UserPromptSubmit', 'c1', app, { turn_id: 't3', prompt: SECRET })
  await hook('PostModelRequest', 'c1', app, { turn_id: 't3', kind: 'sampling', token_usage: use(200_000, 100_000, 1000) })
  await hook('PostModelRequest', 'c1', app, { turn_id: 't3', kind: 'sampling', status: 'failed', token_usage: null })
  v = await panel('c1')
  assert.deepEqual([v.prompt.isRunning, v.prompt.usd, v.chat.usd, v.chat.prompts, v.task.usd, v.chat.fill], [true, '$0.88', '$3.28', '3 prompts', '$8.28', 'Conversation 77% full'])
  assert.equal(linesIn(app).length, 3)
  await hook('Interrupt', 'c1', app, { turn_id: 't3' })
  v = await panel('c1')
  assert.deepEqual([v.prompt.isRunning, v.waiting, v.task.usd, v.earlier.length], [false, 1, '$8.28', 3], 'a stopped prompt is counted, and sent with the next')

  // Codex opens a chat of its own to name this one. No request comes from it: nobody is at work there.
  const projectFile = () => json(files(join(home, '.pigment', 'codex', 'projects')).find(f => f.includes('/app-')))
  await hook('UserPromptSubmit', 'title', app, { turn_id: 'x', prompt: SECRET })
  await hook('Stop', 'title', app, { turn_id: 'x' })
  assert.deepEqual(Object.keys(projectFile().ledger.sessions), ['c1'])
  await hook('SessionEnd', 'title', app, { reason: 'other' })
  assert.ok(!files(join(home, '.pigment', 'codex', 'chats')).some(f => f.includes('title')))

  // A second chat in the folder leaves the branch's task alone until the person says it's theirs.
  await prompt('c2', app, 'u1')
  v = await panel('c2')
  assert.deepEqual([v.task.label, v.held], ['This task · No ticket', { ticket: 'KAN-55', isKeeping: false }])
  v = await panel('c2', 'pigment_press', { button: 'claim' })
  assert.deepEqual([v.task.label, v.held], ['This task · KAN-55', null])

  // A worktree has its own branch, and its numbers go to the main checkout, so they outlive it.
  const wt = join(tmp, 'wt')
  git(app, 'worktree', 'add', '-q', '-b', 'KAN-77-other', wt)
  await prompt('c3', wt, 'w1')
  assert.ok(linesIn(app).some(l => l.ticket === 'KAN-77' && l.session === 'c3'))
  assert.ok(!existsSync(join(wt, '.pigment', 'ana-lima.jsonl')) && !files(wt).some(f => f.endsWith('.jsonl')))

  // Twelve chats finishing at once: every prompt once, none lost.
  const before = linesIn(app).length
  await Promise.all(Array.from({ length: 12 }, (_, i) => prompt(`many-${i}`, app, 'm')))
  await prompt('c1', app, 't4') // whoever found the sender busy left its line for the next
  lines = linesIn(app)
  assert.equal(lines.length, before + 13)
  assert.equal(new Set(lines.filter(l => l.session.startsWith('many-')).map(l => l.session)).size, 12)

  // Codex stops the hooks still at work when a chat closes. What one leaves behind holds nobody up: the closing hook
  // has three seconds, and the chat's last prompt counts on the task it moved to. In a project of its own, with the
  // team just told of each chat: else a chat's first request starts a helper that takes the same lock for a moment.
  // Nobody else is at work here, so a lock still there is one the closing hook left.
  const closing = project('closing', 'KAN-1-first')
  mkdirSync(join(closing, '.pigment'))
  writeFileSync(join(closing, '.pigment', 'config.json'), JSON.stringify({ version: 1, storage: 'local' }))
  const codexDir = join(home, '.pigment', 'codex')
  const lockOf = () => join(codexDir, `${basename(files(join(codexDir, 'projects')).find(f => f.includes('/closing-')), '.json')}.lock`)
  for (const [session, left] of [['cut-0'], ['cut-1', spawnSync(process.execPath, ['-e', '']).pid], ['cut-2', 'no pid yet']]) {
    await hook('UserPromptSubmit', session, closing, { turn_id: 'z', prompt: SECRET })
    writeFileSync(join(codexDir, 'chats', `${session}.beat`), '')
    await hook('PostModelRequest', session, closing, { turn_id: 'z', kind: 'sampling', token_usage: use(100_000, 0, 0) })
    git(closing, 'switch', '-q', '-c', `KAN-${session.at(-1)}0-${session}`)
    if (left) mkdirSync(lockOf())
    if (typeof left === 'number') writeFileSync(join(lockOf(), 'pid'), String(left))
    await hook('SessionEnd', session, closing, { reason: 'other' })
    assert.ok(linesIn(closing).some(l => l.session === session && l.usd === 0.8), `${session} is counted`)
    assert.ok(!existsSync(lockOf()), `${session}: the closing hook leaves no lock`)
  }

  // A folder that isn't in git is a project too, with no ticket.
  const plain = join(tmp, 'plain'); mkdirSync(plain)
  await prompt('c5', plain, 'p1')
  assert.deepEqual([(await panel('c5')).task.label, (await panel('c5')).task.usd], ['This task · No ticket', '$0.80'])

}

/** What the panel does for one chat: its words, the warning when it grows long, Optimize now, and the task it moves to. */
async function oneChat() {
  const app = project('app', 'KAN-55-invite')
  await prompt('c1', app, 't1')
  // The prompts' own words are Codex's, asked for while the panel is open and never written down.
  const p = openPanel('c1')
  let v = await p.see()
  assert.deepEqual([v.earlier[0].words, v.earlier[0].n], ['the words of t1', 1])

  // Long: a warning, until "Not now", and again ten points later.
  assert.deepEqual(v.chat.warnings, [])
  await hook('UserPromptSubmit', 'c1', app, { turn_id: 't5' })
  const size = async n => { await hook('PostModelRequest', 'c1', app, { turn_id: 't5', kind: 'sampling', token_usage: use(n, n, 0) }); return p.see() }
  v = await size(180_000)
  assert.deepEqual([v.chat.fill, v.chat.warnings.length, v.chat.canSnooze], ['Conversation 70% full', 1, true])
  assert.deepEqual((await p.press('snooze')).chat.warnings, [])
  assert.deepEqual((await size(200_000)).chat.warnings, [])
  assert.equal((await size(210_000)).chat.warnings.length, 1)

  // "Optimize now": a copy of the chat writes the note, its cost is this chat's, and git never sees it.
  const spent = Number(v.chat.usd.slice(1))
  v = await p.press('optimize')
  assert.deepEqual([v.said, v.busy], ['Writing a short summary of where we are…', ['optimize']])
  v = await p.until('written', x => x.busy.length === 0 && x.chat.handoff)
  const note = join(app, v.chat.handoff)
  assert.equal(readFileSync(note, 'utf8'), 'The note.\n')
  assert.ok(copied().replaceAll("\\", "/").includes(note))
  assert.equal(git(app, 'status', '--porcelain', '--untracked-files=all').includes('handoffs'), false)
  assert.ok(Number(v.chat.usd.slice(1)) > spent)
  assert.ok(asked().some(l => l.startsWith('thread/fork ') && l.includes('"ephemeral":true') && l.includes('"features.hooks":false') && l.includes('read-only')))
  await p.close()

  // The chat's own command moves its task, even with another chat at work in the folder.
  await prompt('c2', app, 'u2')
  await panel('c2', 'pigment_press', { button: 'claim' })
  git(app, 'switch', '-q', '-c', 'KAN-88-next')
  await exec(['hook', 'git'], JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 'c1', cwd: app, tool_input: { command: 'git switch -c KAN-88-next' } }))
  assert.equal((await panel('c1')).task.label, 'This task · KAN-88')
  assert.equal((await panel('c2')).task.label, 'This task · KAN-55', "the other keeps its own")
}

/** "In my cloud", with Pigment's own setup script and a stand-in for Cloudflare's tool. */
async function inMyCloud() {
  const own = project('cloudy', 'KAN-7-x')
  const url = 'https://pigment-cloudy.example.workers.dev'
  // Any request to that address stays in the process that made it.
  const stub = join(tmp, 'stub.mjs')
  writeFileSync(stub, `import { appendFileSync } from 'node:fs'
const real = fetch
globalThis.fetch = async (u, o) => { if (!String(u).startsWith('${url}')) return real(u, o)
  if (o?.method === 'POST') appendFileSync('${join(tmp, 'posted.txt')}', String(u).slice(${url.length}) + ' ' + o.body + '\\n')
  return Response.json([]) }`)
  const hasKey = join(tmp, 'has-key')
  const tool = step => program('npx', `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const said = process.argv.slice(4).join(' ')
if (said === 'whoami') console.log('You are logged in')
if (said === 'd1 list --json') console.log('[]')
if (said.startsWith('d1 create')) console.log('id 01234567-89ab-cdef-0123-456789abcdef')
if (said.startsWith('d1 execute')) { ${step} }
if (said === 'secret list') console.log(existsSync('${hasKey}') ? '[{"name":"TEAM_KEY"}]' : '[]')
if (said.startsWith('secret put')) writeFileSync('${hasKey}', readFileSync(0))
if (said === 'deploy') setTimeout(() => console.log('at ${url}'), 1000)
`)
  const more = { NODE_OPTIONS: `--import ${pathToFileURL(stub)}` }
  const see = (name, args) => panel('e1', name, args, more)
  const until = async is => { for (let i = 0; i < 200; i++) { const v = await see(); if (v.setup?.is === is) return v; await new Promise(ok => setTimeout(ok, 100)) } assert.fail(`never ${is}`) }

  await prompt('e1', own, 'a')
  tool("console.error('Could not reach Cloudflare.'); process.exitCode = 1")
  await see('pigment_press', { button: 'cloud' })
  let v = await until('failed')
  assert.deepEqual([v.setup.why, v.storage, v.waiting], ['Could not reach Cloudflare.', 'unchosen', 1], 'stopped: says why, and keeps the numbers')
  tool('')
  assert.equal(card(v, 'cloud-failed').lines[0], 'Could not reach Cloudflare.')
  v = await see('pigment_press', { button: 'cloud' })
  assert.equal(v.setup.is, 'busy')
  v = await until('done')
  assert.deepEqual([v.storage, v.waiting], ['cloud', 0], 'connected, and what waited has gone')
  const posted = readFileSync(join(tmp, 'posted.txt'), 'utf8').trim().split('\n')
  assert.equal(posted.filter(l => l.startsWith('/v1/prompt ')).length, 1)
  assert.equal(json(join(own, '.pigment', 'config.json')).serverUrl, url)
  const key = readFileSync(join(home, '.pigment', 'keys', 'pigment-cloudy.example.workers.dev.txt'), 'utf8')
  assert.ok(key.length > 30 && !JSON.stringify(v).includes(key))
  assert.ok(card(v, 'cloud-done'))
  v = await see('pigment_press', { button: 'cloud-close' })
  assert.deepEqual([v.setup, v.cards], [null, []])
  // A server older than this Pigment: updated from the panel by the same script, and the key stays.
  const kept = files(join(home, '.pigment', 'codex', 'projects')).find(f => f.endsWith('.values.json'))
  writeFileSync(kept, JSON.stringify({ ...json(kept), serverCard: 'old' }))
  assert.equal(card(await see(), 'server-old').title, 'Your team server needs an update')
  assert.ok(card(await see('pigment_press', { button: 'server-update' }), 'server-busy'))
  v = await until('done')
  assert.deepEqual([card(v, 'server-done').title, card(v, 'cloud-done')], ['Your team server is up to date', undefined])
  assert.deepEqual((await see('pigment_press', { button: 'server-done' })).cards, [])
  assert.equal(readFileSync(join(home, '.pigment', 'keys', 'pigment-cloudy.example.workers.dev.txt'), 'utf8'), key)
  assert.equal(readFileSync(join(tmp, 'has-key'), 'utf8'), key)
  // The offer of Pigment is in the project, for both tools.
  assert.equal(json(join(own, '.claude', 'settings.json')).enabledPlugins['pigment@pigment'], true)
  assert.equal(json(join(own, '.agents', 'plugins', 'marketplace.json')).plugins[0].name, 'pigment')
}

/** A project naming a server I have a key for only by a name alike: nothing is sent until the person says it's theirs. */
async function inASharedFolder() {
  const app = project('app', 'KAN-55-invite')
  const team = join(tmp, 'One Drive'); mkdirSync(team)
  // The window to choose a folder, answering with whatever the test says.
  const answer = said => writeFileSync(picks, said)
  const said = v => v.said && !v.said.includes('window that opened')
  // The choice is made by the panel that was pressed, and what it says comes with its next look.
  const choose = async (value, is) => {
    const p = openPanel('f1')
    try {
      const v = await p.press('folder', value)
      return is(v) ? v : await p.until('an answer about the folder', is)
    } finally { await p.close() }
  }

  await prompt('f1', app, 'a')
  let v = await panel('f1')
  assert.deepEqual(card(v, 'ask-local').buttons.map(b => b.label), ['Just on this computer', 'In a shared folder', 'In my cloud', 'Not now'])
  assert.equal(card(v, 'ask-folder').isBehind, true)
  assert.match((await choose('', said)).said, /Paste the folder's path/)
  assert.match((await choose(join(tmp, 'nowhere'), said)).said, /can't find that folder/)
  assert.ok(!existsSync(join(app, '.pigment')), 'nothing written in the project before the choice')

  answer(`${team}/`)
  v = await choose('', v => v.storage === 'folder')
  const conf = json(join(app, '.pigment', 'config.json'))
  const dir = join(team, conf.folder)
  assert.deepEqual([conf.storage, v.folder, v.waiting, v.task.usd, v.cards], ['folder', dir, 0, '$0.80', []])
  assert.ok(!JSON.stringify(conf).includes(tmp), "one computer's path is never in the project's file")
  assert.equal(readdirSync(dir).filter(f => /^ana-lima-\d{4}-\d{2}\.[0-9a-f]{6}\.codex\.jsonl$/.test(f)).length, 1)
  assert.equal(json(join(app, '.claude', 'settings.json')).enabledPlugins['pigment@pigment'], true)

  // Rui works in Claude Code on another computer: one total, and the sprint says where it comes from.
  const rui = { at: Date.now(), session: 'cl', person: 'Rui', ticket: 'KAN-55', usd: 5, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, activeMs: 0, model: 'claude-opus-5-5' }
  writeFileSync(join(dir, `rui-${new Date().toISOString().slice(0, 7)}.abcdef.jsonl`), JSON.stringify(rui) + '\n')
  v = await panel('f1')
  assert.deepEqual([v.task.usd, v.task.note.endsWith('2 prompts · everyone on it')], ['$5.80', true])
  await openPanelAndSet('f1', 'manager')
  v = await panel('f1')
  assert.match(v.sprint.foot, /counted in the shared folder\./)
  assert.ok(v.sprint.live.some(l => l.note.startsWith('Rui')))
  await openPanelAndSet('f1', 'developer')

  // The drive is off: numbers wait here, nothing is made in its place, and it all goes in once it's back.
  renameSync(team, `${team} off`)
  await prompt('f1', app, 'b')
  v = await panel('f1')
  assert.deepEqual([v.storage, v.waiting, v.task.usd, card(v, 'find-folder').title], ['folder-needs-path', 1, '$1.60', "I can't find the shared folder"])
  assert.ok(!existsSync(team))
  renameSync(`${team} off`, team)
  await prompt('f1', app, 'c')
  v = await panel('f1')
  assert.deepEqual([v.storage, v.waiting, v.task.usd, v.cards], ['folder', 0, '$7.40', []])

  // A teammate who never chose it here is asked where it is; a folder that isn't it is told apart.
  for (const f of files(join(home, '.pigment', 'folders'))) rmSync(f)
  v = await panel('f1')
  assert.deepEqual([card(v, 'find-folder').title, card(v, 'find-folder').lines[0].includes(conf.folder)], ["Where is your team's shared folder?", true])
  assert.match((await choose(tmp, said)).said, /I don't see pigment-app-/)
  v = await choose(team, v => v.storage === 'folder')
  assert.equal(v.task.usd, '$7.40')
}
async function aLookAlike() {
  const seen = []
  const server = createServer((req, res) => { seen.push([req.url, req.headers.authorization]); res.end('[]') })
  await new Promise(ok => server.listen(0, '127.0.0.1', ok))
  const url = `http://127.0.0.1:${server.address().port}`
  try {
    const dir = project('alike', 'KAN-3-x')
    mkdirSync(join(dir, '.pigment')); mkdirSync(join(home, '.pigment', 'keys'), { recursive: true })
    writeFileSync(join(dir, '.pigment', 'config.json'), JSON.stringify({ version: 1, storage: 'cloud', serverUrl: url, jira: { site: 'elsewhere.example' } }))
    writeFileSync(join(home, '.pigment', 'keys', '127.txt'), 'a-key-from-before\n')
    await prompt('l1', dir, 'a')
    let v = await panel('l1')
    assert.deepEqual([v.storage, card(v, 'old-key').title, seen], ['cloud-needs-key', "Is this your team's server?", []])
    v = await panel('l1', 'pigment_press', { button: 'card-later' })
    assert.deepEqual([v.cards, seen], [[], []])
    v = await panel('l1', 'pigment_press', { button: 'key-trust' })
    assert.equal(v.storage, 'cloud')
    assert.equal(seen[0][1], 'Bearer a-key-from-before')
  } finally { server.close() }
}

const openPanelAndSet = async (session, view) => { const p = openPanel(session); await p.ask('pigment_view', { view }); await p.close() }
async function withSettings() {
  const dir = project('mine', 'KAN-4-x')
  await prompt('s1', dir, 'a')
  const set = settings => panel('s1', 'pigment_press', { button: 'settings', settings })
  let v = await set({ role: 'manager', person: 'Ana L.', projectFolder: '', somethingElse: 'x' })
  assert.deepEqual([v.role, v.settings.person, v.settings.somethingElse], ['manager', 'Ana L.', undefined])
  await openPanelAndSet('s1', 'developer')
  assert.equal((await panel('s1')).role, 'developer')
  assert.equal((await set({ role: 'manager' })).role, 'manager', 'the setting wins over what this chat had')
  await prompt('s1', dir, 'b')
  await panel('s1', 'pigment_press', { button: 'local' })
  assert.deepEqual(linesIn(dir).map(l => l.person).sort(), ['Ana L.', 'Ana Lima'])
  // Out of the folder that counts: not shown, and nothing more is written about it.
  v = await set({ projectFolder: join(tmp, 'app') })
  assert.deepEqual([v.isCounted, v.outside], [false, join(tmp, 'app')])
  await prompt('s1', dir, 'c')
  assert.equal(linesIn(dir).length, 2)
  v = await set({ projectFolder: '' })
  assert.deepEqual([v.isCounted, v.chat.usd], [true, '$1.60'], 'back, with what was counted before')
  // The Jira token: from the clipboard to a private file, never in an answer, and forgotten when asked.
  putOnClipboard('a-jira-token-of-no-value')
  v = await panel('s1', 'pigment_press', { button: 'jira-token' })
  assert.ok(v.settings.hasToken && !JSON.stringify(v).includes('a-jira-token'))
  assert.ok(isPrivate(join(home, '.pigment', 'keys', 'jira-login.txt')))
  assert.equal((await panel('s1', 'pigment_press', { button: 'jira-token-forget' })).settings.hasToken, false)
}

async function withATeamServer() {
  let v
  const db = new DatabaseSync(':memory:')
  db.exec(readFileSync(join(here, '../server/schema.sql'), 'utf8'))
  const KEY = 'a-test-key-of-no-value'
  let isDown = false
  const server = createServer(async (req, res) => {
    if (isDown) { res.statusCode = 503; return res.end() }
    let body = ''
    for await (const part of req) body += part
    const r = await handle(new Request(`http://pigment.test${req.url}`, { method: req.method, headers: req.headers, ...(body ? { body } : {}) }), { DB: d1(db), TEAM_KEY: KEY })
    res.statusCode = r.status
    res.end(await r.text())
  })
  await new Promise(ok => server.listen(0, '127.0.0.1', ok))
  try {
    const team = project('team', 'KAN-90-x')
    mkdirSync(join(team, '.pigment'))
    writeFileSync(join(team, '.pigment', 'config.json'), JSON.stringify({ version: 1, storage: 'cloud', serverUrl: `http://127.0.0.1:${server.address().port}` }))
    await prompt('d1', team, 'a')
    assert.deepEqual([(await panel('d1')).storage, (await panel('d1')).waiting], ['cloud-needs-key', 1])

    // The key comes from the clipboard, is checked, and lands in a private file. It is never in an answer.
    putOnClipboard('two words')
    assert.match((await panel('d1', 'pigment_press', { button: 'key' })).said, /doesn't look like a team key/)
    putOnClipboard('a-key-the-server-has-never-seen')
    assert.match((await panel('d1', 'pigment_press', { button: 'key' })).said, /didn't accept/)
    putOnClipboard(KEY)
    v = await panel('d1', 'pigment_press', { button: 'key' })
    assert.deepEqual([v.said, v.storage, v.waiting], ['Connected. Everything waiting is on its way.', 'cloud', 0])
    assert.ok(!JSON.stringify(v).includes(KEY))
    const kept = files(join(home, '.pigment', 'keys')).filter(f => f.includes(`_${server.address().port}`))
    assert.deepEqual(kept.map(isPrivate), [true])

    const sent = () => db.prepare('SELECT tool, person, ticket, usd, model, session FROM prompts ORDER BY id').all().map(r => ({ ...r }))
    assert.deepEqual(sent(), [{ tool: 'codex', person: 'Ana Lima', ticket: 'KAN-90', usd: 0.8, model: M, session: 'd1' }])

    // The server away: the numbers wait, and go once each when it's back.
    isDown = true
    await prompt('d1', team, 'b'); await prompt('d1', team, 'c')
    v = await panel('d1')
    assert.deepEqual([v.waiting, v.task.usd], [2, '$2.40'], "still this computer's own total")
    isDown = false
    await prompt('d1', team, 'd')
    assert.equal(sent().length, 4)

    // The task is everyone's, from both tools; the manager's list has this chat working, until it closes.
    const claude = { session: 'cl', person: 'Rui', ticket: 'KAN-90', usd: 6.8, model: 'claude-opus-5-5', tool: 'claude-code' }
    await fetch(`http://127.0.0.1:${server.address().port}/v1/prompt`, { method: 'POST', headers: { authorization: `Bearer ${KEY}` }, body: JSON.stringify(claude) })
    v = await panel('d1')
    assert.deepEqual([v.task.usd, v.chat.usd], ['$10.00', '$3.20'])
    assert.match(v.task.note, /5 prompts · everyone on it/)
    const live = () => db.prepare("SELECT usd, ticket, model, ended_at FROM sessions WHERE session = 'd1'").get()
    assert.deepEqual([live().usd, live().ticket, live().model, live().ended_at], [3.2, 'KAN-90', M, null])

    // ── The sprint, for whoever runs it: Jira's, everyone's numbers, both tools ──
    const p = openPanel('d1')
    // One view at a time, and nothing in the panel to turn to the other: it is each person's setting.
    v = await p.see()
    assert.deepEqual([v.role, v.sprint], ['developer', undefined])
    await p.ask('pigment_view', { view: 'manager' })
    v = await p.see()
    assert.deepEqual([v.role, v.title, v.sprint.name, v.sprint.usd], ['manager', 'Pigment · team · Sprint 23', 'Sprint 23', '$10.00'])
    assert.deepEqual(v.sprint.team.map(t => [t.who, t.tickets, t.model]).sort(), [['Rui', 'KAN-90', 'Opus 5.5'], ['You', 'KAN-90', 'GPT-6.3 Astra']])
    assert.equal(v.sprint.models.length, 2)
    assert.deepEqual(v.sprint.doing.map(d => d.ticket).sort(), ['KAN-90', 'KAN-91'])
    assert.equal(v.sprint.doing.find(d => d.ticket === 'KAN-90').note, '<b>Invite</b> a friend')
    assert.match(v.sprint.silent.rows.concat(v.sprint.silent.lead ?? '').join(' '), /KAN-91/)
    assert.ok(v.hasJira && v.hasKey)
    assert.equal((await panel('d1')).role, 'manager', 'this chat keeps its view')
    // Only the Jira connection was started, by a chat nobody sees.
    const started = asked().find(l => l.startsWith('thread/start '))
    assert.ok(started.includes('"mcp_servers.files.enabled":false') && !started.includes('mcp_servers.work') && started.includes('"ephemeral":true'))

    // What the team needs in the repository, for both tools: one request to paste.
    assert.match(card(v, 'team-files').lines[0], /\.claude\/settings\.json, \.agents\/plugins\/marketplace\.json aren't/)
    v = await p.press('team-copy')
    assert.match(copied(), /Please commit `\.pigment\/config\.json`/)
    assert.equal(card(v, 'team-files'), undefined)
    // The key is copied, never shown.
    v = await p.press('key-copy')
    assert.ok(copied() === KEY && !JSON.stringify(v).includes(KEY))

    // Reports: the sprint's, and the one with names, which stays out of the project.
    v = await p.press('report', 'sprint')
    assert.deepEqual([v.said, v.busy], ['Putting the report together…', ['report']])
    v = await p.until('made', x => x.busy.length === 0)
    assert.ok(opened().at(-1).startsWith(join(team, '.pigment', 'sprints')), opened().at(-1))
    assert.equal(card(v, 'summary').title, 'Sprint 23 so far')
    v = await p.press('summary-copy')
    assert.match(copied(), /Sprint 23/)
    assert.equal(card(await p.press('summary-close'), 'summary'), undefined)
    const said = async words => (await p.ask('pigment_report', { report: words })).content[0].text
    assert.match(await said('sprint 23 people'), /is open in your browser/)
    assert.ok(opened().at(-1).startsWith(join(home, '.pigment', 'reports')))
    assert.ok(isPrivate(opened().at(-1)))
    assert.match(await said('month'), /is open in your browser/)
    assert.match(await said('something else'), /I know these reports/)
    assert.match((await p.ask('pigment_view', { view: 'developer' })).content[0].text, /Your work view/)

    // Its task reaches Testing: the offer to log the time, once, and later prompts are counted apart.
    writeFileSync(join(tmp, 'jira.json'), JSON.stringify({ status: 'Testing' }))
    const store = f => files(join(home, '.pigment', 'codex', 'projects')).find(x => x.includes('/team-') && x.endsWith(f))
    const change = (file, how) => { const x = json(file); how(x); writeFileSync(file, JSON.stringify(x)) }
    change(store('.values.json'), x => { for (const k of Object.keys(x)) if (k.startsWith('offer:')) delete x[k] })
    const ledger = files(join(home, '.pigment', 'codex', 'projects')).find(x => /\/team-\w+\.json$/.test(x))
    change(ledger, x => { x.ledger.tasks['KAN-90'].activeMs = 90 * MIN })
    v = await p.until('offered', x => card(x, 'log-time'))
    assert.deepEqual([card(v, 'log-time').title, card(v, 'log-time').lines[0]], ['KAN-90 is in Testing', 'Log the 1h 30m you worked on it in Jira?'])
    v = await p.press('log')
    assert.match(v.said, /^Logged 1h 30m on KAN-90 in Jira/)
    assert.equal(card(v, 'log-time'), undefined)
    const logs = () => asked().filter(l => l.includes('addWorklogToJiraIssue'))
    assert.equal(logs().length, 1)
    assert.ok(logs()[0].includes('"issueIdOrKey":"KAN-90"') && logs()[0].includes('1h 30m'))
    await p.press('log')
    assert.equal(logs().length, 1, 'never twice')
    await prompt('d1', team, 'e')
    v = await p.see()
    assert.deepEqual(v.task.parts, [['To build it', '5 prompts · $10.00'], ['In Testing', '1 prompt · $0.80']])
    await p.close()

    await hook('SessionEnd', 'd1', team, { reason: 'other' })
    assert.ok(live().ended_at > 0)
    assert.equal(sent().length, 6, 'closing sends nothing twice')
  } finally { server.close() }
}

let failed
try {
  await parts[only]()
  // Not one word of a prompt or an answer, anywhere.
  for (const f of files(tmp)) assert.ok(!textOf(f).includes(SECRET), f)
  // Nor a lock or a half-written file from a process that is gone. A helper still at work may have one.
  for (const f of files(tmp).filter(x => /\.tmp$|\.lock\//.test(x))) {
    const pid = Number(/\.(\d+)\.tmp$/.exec(f)?.[1] ?? textOf(f))
    assert.ok(isRunning(pid) || !existsSync(f), `left behind: ${f}`)
  }
} catch (err) { failed = err }
// Windows keeps a folder while a program is still in it, so one left running shows here.
try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch (err) {
  failed ??= err
  const left = spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | Where-Object { $_.Name -match "node|cmd|git|codex|powershell|conhost" } | ForEach-Object { "$($_.ProcessId) of $($_.ParentProcessId): $($_.CommandLine)" }'], { encoding: 'utf8' })
  console.error(`${only}: still running\n${left.stdout}`)
}
if (failed) { console.error(`${only}:`, failed); process.exit(1) }
