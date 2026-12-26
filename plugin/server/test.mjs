// Run: node plugin/server/test.mjs — the handler against an in-memory SQLite (node:sqlite) standing in for D1.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { handle } from './src/index.js'
import { d1 } from './test-d1.mjs'

const db = new DatabaseSync(':memory:')
db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'))
const env = { DB: d1(db), TEAM_KEY: 'k3y' }
const req = (method, path, body, key = 'k3y') =>
  new Request('https://pigment.test' + path, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })

const T0 = 1_000_000_000_000
assert.equal((await handle(req('GET', '/v1/tasks', null, 'wrong'), env, T0)).status, 401)
assert.equal((await handle(req('GET', '/v1/tasks', null, ''), env, T0)).status, 401)

const p = (session, person, ticket, usd, model = 'claude-opus-5-5') => ({ session, person, ticket, usd, input: 10, output: 5, cacheRead: 100, cacheWrite: 0, activeMs: 600_000, model, label: 'never stored' })
assert.equal((await handle(req('POST', '/v1/prompt', p('s1', 'Ana', 'KAN-55', 4)), env, T0)).status, 204)
await handle(req('POST', '/v1/prompt', p('s1', 'Ana', 'KAN-55', 6, 'claude-sonnet-5-5')), env, T0 + 1)
await handle(req('POST', '/v1/prompt', p('s2', 'Rui', 'KAN-88', 33)), env, T0 + 2)
await handle(req('POST', '/v1/heartbeat', { session: 's2', person: 'Rui', ticket: 'KAN-88', usd: 35.5 }), env, T0 + 3)
await handle(req('POST', '/v1/prompt', p('s3', 'Ana', 'KAN-55', -5)), env, T0 + 4) // a negative cost counts as 0

const tasks = await (await handle(req('GET', '/v1/tasks'), env, T0 + 5)).json()
const byTicket = Object.fromEntries(tasks.map(t => [t.ticket, t]))
assert.equal(byTicket['KAN-55'].usd, 10)
assert.equal(byTicket['KAN-55'].prompts, 3)
assert.equal(byTicket['KAN-88'].usd, 33)
assert.equal(byTicket['KAN-55'].activeMs, 1_800_000, 'active time adds up per task')

const live = await (await handle(req('GET', '/v1/live'), env, T0 + 5)).json()
assert.equal(live.length, 3)
assert.equal(live.find(s => s.session === 's2').usd, 35.5)
// A session that closes leaves the open list; the others stay (quiet or not, the mod decides).
await handle(req('POST', '/v1/heartbeat', { session: 's1', person: 'Ana', ticket: 'KAN-55', usd: 10, ended: true }), env, T0 + 6)
const open = await (await handle(req('GET', '/v1/live'), env, T0 + 60 * 60_000)).json()
assert.deepEqual(open.map(s => s.session).sort(), ['s2', 's3'])
assert.equal(open.find(s => s.session === 's2').lastAt, T0 + 3)
const later = await (await handle(req('GET', '/v1/live'), env, T0 + 13 * 3_600_000)).json()
assert.equal(later.length, 0, 'sessions silent for 12 hours are left alone')

// The same session carrying on after it closed (restarted to load an update) is open again.
await handle(req('POST', '/v1/prompt', p('s1', 'Ana', 'KAN-77', 0)), env, T0 + 14 * 3_600_000)
const reopened = await (await handle(req('GET', '/v1/live'), env, T0 + 14 * 3_600_000 + 60_000)).json()
assert.deepEqual(reopened.map(s => s.session), ['s1'], 'activity after an end reopens the session')

const k55 = tasks.find(t => t.ticket === 'KAN-55')
assert.deepEqual(k55.models, { 'claude-opus-5-5': 4, 'claude-sonnet-5-5': 6 }, 'a negative cost counts as 0 and still names its model')
assert.equal(live.find(s => s.session === 's1').model, 'claude-sonnet-5-5', 'a session shows its latest model')

const people = await (await handle(req('GET', '/v1/people'), env, T0 + 5)).json()
const ana = people.filter(r => r.person === 'Ana' && r.ticket === 'KAN-55')
assert.deepEqual(ana.map(r => [r.model, r.usd, r.prompts]).sort(), [['claude-opus-5-5', 4, 2], ['claude-sonnet-5-5', 6, 1]])
assert.equal(people.find(r => r.person === 'Rui').usd, 33)

// By date: only the prompts between the two moments, on the caller's own day.
const day0 = new Date(T0).toISOString().slice(0, 10)
const days = await (await handle(req('GET', `/v1/days?from=${T0}&to=${T0 + 2}&tz=0`), env, T0)).json()
assert.deepEqual(days.map(r => [r.day, r.ticket, r.model, r.person, r.usd, r.prompts]), [[day0, 'KAN-55', 'claude-opus-5-5', 'Ana', 4, 1], [day0, 'KAN-55', 'claude-sonnet-5-5', 'Ana', 6, 1]])
const ahead = await (await handle(req('GET', `/v1/days?from=${T0}&to=${T0 + 1}&tz=840`), env, T0)).json()
assert.equal(ahead[0].day, new Date(T0 + 14 * 3_600_000).toISOString().slice(0, 10))
assert.equal((await handle(req('GET', '/v1/days?from=5&to=1&tz=0'), env, T0)).status, 400)
assert.equal((await handle(req('GET', '/v1/days?from=0&to=1&tz=0', null, 'wrong'), env, T0)).status, 401)

// Prompts sent once a task reached Testing: kept apart in every total.
await handle(req('POST', '/v1/prompt', { ...p('s4', 'Ana', 'KAN-99', 2), testing: true }), env, T0 + 20)
await handle(req('POST', '/v1/prompt', { ...p('s4', 'Ana', 'KAN-99', 5), testing: 'yes' }), env, T0 + 21) // only true counts
const k99 = (await (await handle(req('GET', '/v1/tasks'), env, T0 + 22)).json()).find(t => t.ticket === 'KAN-99')
assert.deepEqual([k99.usd, k99.prompts, k99.testingUsd, k99.testingPrompts], [7, 2, 2, 1])
assert.deepEqual(k99.modelPrompts, { 'claude-opus-5-5': 2 }, 'prompts by model')
const d99 = (await (await handle(req('GET', `/v1/days?from=${T0 + 20}&to=${T0 + 22}&tz=0`), env, T0 + 22)).json())[0]
assert.deepEqual([d99.prompts, d99.testingUsd, d99.testingPrompts], [2, 2, 1])
const p99 = (await (await handle(req('GET', '/v1/people'), env, T0 + 22)).json()).find(r => r.ticket === 'KAN-99')
assert.deepEqual([p99.testingUsd, p99.testingPrompts], [2, 1])

// Where the work was done: codex when a client says so, else Claude Code.
await handle(req('POST', '/v1/prompt', { ...p('s5', 'Ana', 'KAN-100', 1, 'gpt-6.3-astra'), tool: 'codex' }), env, T0 + 30)
await handle(req('POST', '/v1/prompt', { ...p('s6', 'Ana', 'KAN-100', 2), tool: 'something else' }), env, T0 + 31)
await handle(req('POST', '/v1/prompt', p('s6', 'Ana', 'KAN-100', 4)), env, T0 + 32)
const toolsOf = d => d.prepare("SELECT tool, SUM(usd) AS usd FROM prompts WHERE ticket = 'KAN-100' GROUP BY tool ORDER BY tool").all().map(r => [r.tool, r.usd])
assert.deepEqual(toolsOf(db), [['claude-code', 6], ['codex', 1]])
assert.equal((await (await handle(req('GET', '/v1/tasks'), env, T0 + 33)).json()).find(t => t.ticket === 'KAN-100').usd, 7, 'one total for the task, whichever tool')

// A database from before the column: it gets it on the first request, and what it held is Claude Code's.
const oldDb = new DatabaseSync(':memory:')
oldDb.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8').replace(/,\n  -- Where the work was done[^\n]*\n  tool [^\n]*\n/, '\n'))
assert.ok(!oldDb.prepare("SELECT name FROM pragma_table_info('prompts')").all().some(r => r.name === 'tool'))
oldDb.exec("INSERT INTO prompts (at, session, person, ticket, usd) VALUES (1, 's0', 'Ana', 'KAN-100', 9)")
const { handle: fresh } = await import('./src/index.js?old')
const oldEnv = { ...env, DB: d1(oldDb) }
assert.equal((await fresh(req('POST', '/v1/prompt', { ...p('s7', 'Ana', 'KAN-100', 1), tool: 'codex' }), oldEnv, T0)).status, 204)
assert.deepEqual(toolsOf(oldDb), [['claude-code', 9], ['codex', 1]])

const cols = db.prepare("SELECT name FROM pragma_table_info('prompts')").all().map(r => r.name)
assert.ok(!cols.includes('label') && !cols.includes('text'), 'no prompt text is stored')
assert.equal((await handle(req('POST', '/v1/prompt', { person: 'x' }), env, T0)).status, 400)

// ── setup.mjs, with a stand-in for Cloudflare's tool ──────────────
{
  const tmp = mkdtempSync(join(tmpdir(), 'pigment setup '))
  try {
    const bin = join(tmp, 'bin'), secret = join(tmp, 'secret')
    mkdirSync(bin)
    writeFileSync(join(tmp, 'npx.mjs'), `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const [secret, noAnswer] = ${JSON.stringify([secret, join(tmp, 'no-answer')])}
const said = process.argv.slice(4).join(' ')
if (said === 'whoami') console.log('You are logged in')
if (said === 'd1 list --json') console.log('[{"name":"pigment-app","uuid":"01234567-89ab-cdef-0123-456789abcdef"}]')
if (said === 'secret list') existsSync(noAnswer) ? process.exit(1) : console.log(existsSync(secret) ? '[{"name":"TEAM_KEY"}]' : '[]')
if (said.startsWith('secret put')) writeFileSync(secret, readFileSync(0))
if (said === 'deploy') console.log('at https://pigment-app.team.workers.dev')
`)
    if (process.platform === 'win32') writeFileSync(join(bin, 'npx.cmd'), `@"${process.execPath}" "${join(tmp, 'npx.mjs')}" %*\r\n`)
    else writeFileSync(join(bin, 'npx'), `#!/bin/sh\nexec "${process.execPath}" "${join(tmp, 'npx.mjs')}" "$@"\n`, { mode: 0o755 })
    const script = fileURLToPath(new URL('./setup.mjs', import.meta.url))
    const run = (home, args) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'))
      const r = spawnSync(process.execPath, [script, ...args], { env: { ...env, HOME: home, USERPROFILE: home, PATH: bin + delimiter + process.env.PATH }, encoding: 'utf8' })
      return { code: r.status, out: r.stdout + r.stderr }
    }
    const setup = name => {
      const home = join(tmp, name), app = join(home, 'app')
      mkdirSync(app, { recursive: true })
      const file = join(home, '.pigment', 'keys', 'pigment-app.team.workers.dev.txt')
      return { ...run(home, ['--project', app]), app, key: existsSync(file) ? readFileSync(file, 'utf8') : null }
    }
    for (const args of [['--project', join(tmp, 'nowhere')], ['--project', tmp, '--name', 'a & b']]) assert.equal(run(tmp, args).code, 1)
    assert.match(run(tmp, ['--project', tmp, '--dry-run']).out, /plan: create D1 database pigment-pigment-setup-/)
    // Cloudflare not answering about the key: nothing is put, and it says so.
    writeFileSync(join(tmp, 'no-answer'), '')
    assert.equal(setup('ana').code, 1)
    assert.ok(!existsSync(secret))
    rmSync(join(tmp, 'no-answer'))
    // A new server gets a key, kept on this computer and never printed.
    const first = setup('ana')
    assert.equal(first.code, 0, first.out)
    assert.ok(first.key.length > 30 && first.key === readFileSync(secret, 'utf8') && !first.out.includes(first.key))
    assert.equal(JSON.parse(readFileSync(join(first.app, '.pigment', 'config.json'), 'utf8')).serverUrl, 'https://pigment-app.team.workers.dev')
    // The project offers Pigment as the panel's own button does, and what it had stays; a file that can't be read isn't touched.
    const settings = join(first.app, '.claude', 'settings.json')
    if (process.features.typescript) assert.equal(readFileSync(settings, 'utf8'), (await import('../core/team.ts')).withPigment(null))
    writeFileSync(settings, '{ "model": "x", oops')
    // An update keeps it: from the same computer, from one with no key, and from one with an old one.
    assert.equal(setup('ana').key, first.key)
    assert.equal(readFileSync(settings, 'utf8'), '{ "model": "x", oops')
    const other = setup('rui')
    assert.deepEqual([other.code, other.key], [0, null])
    assert.match(other.out, /its team key isn't on this computer/)
    mkdirSync(join(tmp, 'eva', '.pigment', 'keys'), { recursive: true })
    writeFileSync(join(tmp, 'eva', '.pigment', 'keys', 'pigment-app.txt'), 'an-old-key')
    assert.equal(setup('eva').code, 0)
    assert.equal(readFileSync(secret, 'utf8'), first.key, 'the team stays connected')
  } finally { rmSync(tmp, { recursive: true, force: true }) }
}
console.log('server tests passed')
