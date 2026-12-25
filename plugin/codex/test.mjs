// Run: node plugin/codex/test.mjs — the Codex client as Codex runs it: the real hook and panel, a throwaway home and
// project, and the team server's own code over an in-memory database. Nothing leaves this computer.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { handle } from '../server/src/index.js'
import { d1 } from '../server/test-d1.mjs'
import { costOf, emptyChat, fold, taskFor } from './count.mjs'
import { toTokens } from './events.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const near = (a, b, why) => assert.ok(Math.abs(a - b) < 1e-9, `${why ?? ''} ${a} is not ${b}`)
const json = f => JSON.parse(readFileSync(f, 'utf8'))

// ── The package ───────────────────────────────────────────────────
const manifest = json(join(here, '../.codex-plugin/plugin.json'))
assert.equal(manifest.version, json(join(here, '../.claude-plugin/plugin.json')).version, 'one release, one version')
for (const f of [manifest.hooks, manifest.mcpServers]) assert.ok(existsSync(join(here, '..', f)), f)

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
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'pigment-codex-')))
const home = join(tmp, 'home'), bin = join(tmp, 'bin')
mkdirSync(home); mkdirSync(bin)
const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: join(home, 'none'), GIT_CONFIG_SYSTEM: join(home, 'none') }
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
const exec = (args, input, more) => new Promise((ok, no) => {
  const p = spawn('sh', [join(here, 'run.sh'), ...args], { env: { ...env, ...more }, cwd: tmp })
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
const files = dir => readdirSync(dir, { withFileTypes: true }).flatMap(f => (f.name === '.git' ? [] : f.isDirectory() ? files(join(dir, f.name)) : [join(dir, f.name)]))
const linesIn = dir => files(join(dir, '.pigment')).filter(f => f.endsWith('.jsonl')).flatMap(f => readFileSync(f, 'utf8').trim().split('\n').map(l => ({ file: f.split('/').pop(), ...JSON.parse(l) })))

async function onThisComputer() {
  const app = project('app', 'KAN-55-invite')
  assert.deepEqual(await panel('c1'), { isCounted: false }, 'a chat with nothing yet')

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
  assert.deepEqual([v.prompt.isRunning, v.prompt.usd, v.chat.usd, v.chat.prompts, v.task.usd, v.chat.size], [true, '$0.88', '$3.28', '3 prompts', '$8.28', '200k tokens, 74% of the way to the higher price'])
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

  // A folder that isn't in git is a project too, with no ticket.
  const plain = join(tmp, 'plain'); mkdirSync(plain)
  await prompt('c5', plain, 'p1')
  assert.deepEqual([(await panel('c5')).task.label, (await panel('c5')).task.usd], ['This task · No ticket', '$0.80'])

  // "Optimize now" writes the request and nothing else.
  v = await panel('c1', 'pigment_press', { button: 'optimize' })
  assert.match(v.ask, /\.pigment\/handoffs\/[\d-]+\.md/)
  assert.match(v.ask, /any key, token or password/)
  assert.ok(!existsSync(join(app, '.pigment', 'handoffs')))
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
  const tool = step => writeFileSync(join(bin, 'npx'), `#!/bin/sh
shift 2
case "$*" in
  whoami) echo "You are logged in" ;;
  "d1 list --json") echo "[]" ;;
  "d1 create"*) echo "id 01234567-89ab-cdef-0123-456789abcdef" ;;
  "d1 execute"*) ${step} ;;
  deploy) sleep 1; echo "at ${url}" ;;
esac
`, { mode: 0o755 })
  const more = { NODE_OPTIONS: `--import ${stub}` }
  const see = (name, args) => panel('e1', name, args, more)
  const until = async is => { for (let i = 0; i < 60; i++) { const v = await see(); if (v.setup?.is === is) return v; await new Promise(ok => setTimeout(ok, 100)) } assert.fail(`never ${is}`) }

  await prompt('e1', own, 'a')
  tool('echo "Could not reach Cloudflare." >&2; exit 1')
  await see('pigment_press', { button: 'cloud' })
  let v = await until('failed')
  assert.deepEqual([v.setup.why, v.storage, v.waiting], ['Could not reach Cloudflare.', 'unchosen', 1], 'stopped: says why, and keeps the numbers')
  tool('true')
  v = await see('pigment_press', { button: 'cloud' })
  assert.equal(v.setup.is, 'busy')
  v = await until('done')
  assert.deepEqual([v.storage, v.waiting], ['cloud', 0], 'connected, and what waited has gone')
  const posted = readFileSync(join(tmp, 'posted.txt'), 'utf8').trim().split('\n')
  assert.equal(posted.filter(l => l.startsWith('/v1/prompt ')).length, 1)
  assert.equal(json(join(own, '.pigment', 'config.json')).serverUrl, url)
  const key = readFileSync(join(home, '.pigment', 'keys', 'pigment-cloudy.txt'), 'utf8')
  assert.ok(key.length > 30 && !JSON.stringify(v).includes(key))
  v = await see('pigment_press', { button: 'cloud-close' })
  assert.equal(v.setup, null)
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
    const copy = text => writeFileSync(join(bin, 'pbpaste'), `#!/bin/sh\nprintf '%s' '${text}'\n`, { mode: 0o755 })
    copy('two words')
    assert.match((await panel('d1', 'pigment_press', { button: 'key' })).said, /doesn't look like a team key/)
    copy('a-key-the-server-has-never-seen')
    assert.match((await panel('d1', 'pigment_press', { button: 'key' })).said, /didn't accept/)
    copy(KEY)
    v = await panel('d1', 'pigment_press', { button: 'key' })
    assert.deepEqual([v.said, v.storage, v.waiting], ['Connected.', 'cloud', 0])
    assert.ok(!JSON.stringify(v).includes(KEY))
    const kept = files(join(home, '.pigment', 'keys')).filter(f => !f.includes('cloudy'))
    assert.deepEqual(kept.map(f => statSync(f).mode & 0o777), [0o600])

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
    await hook('SessionEnd', 'd1', team, { reason: 'other' })
    assert.ok(live().ended_at > 0)
    assert.equal(sent().length, 5, 'closing sends nothing twice')
  } finally { server.close() }
}

try {
  // Three projects on one computer: apart from each other, so at the same time.
  await Promise.all([onThisComputer(), withATeamServer(), inMyCloud()])

  // Not one word of a prompt or an answer, anywhere.
  for (const f of files(tmp)) assert.ok(!readFileSync(f, 'utf8').includes(SECRET), f)
  assert.ok(!files(tmp).some(f => /\.(tmp|lock)$/.test(f)))
} finally { rmSync(tmp, { recursive: true, force: true }) }
console.log('codex tests passed')
