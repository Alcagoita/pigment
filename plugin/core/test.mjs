// Run: node plugin/core/test.mjs (Node 22.18 or later) — the core on its own, with no Claude Code around it.
// Importing it here is half the test: a file that needs a tool's own module won't load.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addTo, findFolder, folderAnswer, folderFile, isSharedFile, newFolder, parseFolder, sharedFile } from './folder.ts'
import { deliver, fileFor, fromLines, keyPath, linesByFile, oldKeyPath, parseConfig, parseLines, statusFor, teamPost, toLine, withLines } from './lib.ts'
import { monthSpan } from './report.ts'

const here = new URL('./', import.meta.url)
for (const f of readdirSync(here).filter(f => f.endsWith('.ts'))) {
  const text = readFileSync(new URL(f, here), 'utf8')
  for (const [line, from] of text.matchAll(/^(?:import|export)\b[^\n]*\bfrom ['"]([^'"]+)['"]/gm)) {
    // Types from anywhere in the core; code only from another core file, by its full name so plain Node finds it.
    if (/^(import|export) type /.test(line)) assert.match(from, f === 'types.ts' ? /^\.\.\/types$/ : /^\.\//, `${f} takes nothing from ${from}`)
    else assert.match(from, /^\.\/[a-z]+\.ts$/, `${f} loads nothing from ${from}`)
  }
  assert.ok(!text.includes('$.'), `${f} calls no engine`)
}
assert.ok(monthSpan({ year: 2026, month: 10 }, 0).to === 0)

const AT = Date.UTC(2026, 11, 25)
const row = (ticket, usd) => ({ at: AT, label: 'never stored', ticket, usd, input: 10, output: 5, cacheRead: 100, cacheWrite: 0, activeMs: 60_000, model: 'm' })
const claude = toLine(row('KAN-55', 2), 's1', 'Ana Lima', 'claude-code')
const codex = toLine(row('KAN-55', 3), 's2', 'Ana Lima', 'codex')
assert.deepEqual([claude.tool, codex.tool], ['claude-code', 'codex'])
assert.ok(!('label' in codex), 'numbers only')

// Claude Code keeps the file it always had; another tool writes beside it. A line from before `tool` is Claude Code's.
assert.equal(fileFor('Ana Lima', AT), '.pigment/ana-lima-2026-12.jsonl')
assert.equal(fileFor('Ana Lima', AT, 'codex'), '.pigment/ana-lima-2026-12.codex.jsonl')
const { tool: _, ...before } = claude
const byFile = linesByFile('Ana Lima', [claude, codex, before])
assert.deepEqual([...byFile].map(([f, ls]) => [f, ls.length]), [['.pigment/ana-lima-2026-12.jsonl', 2], ['.pigment/ana-lima-2026-12.codex.jsonl', 1]])

// Both files together are one total for the task.
const text = [...byFile.values()].map(ls => withLines('', ls)).join('')
const { tasks, sessions } = fromLines(parseLines(text))
assert.deepEqual(tasks.map(t => [t.ticket, t.usd, t.prompts]), [['KAN-55', 7, 3]])
assert.equal(sessions.length, 2)
assert.equal(withLines('{"a":1}', [claude]).split('\n').length, 3, 'a last row with no line break keeps its own row')

// Waiting lines: kept until there is a place, all written locally, sent in order until one isn't taken.
const lines = [claude, codex, before]
const none = { append: async () => assert.fail('nothing to write'), post: async () => assert.fail('nothing to send') }
assert.deepEqual(await deliver([], 'cloud', none), [])
assert.deepEqual(await deliver(lines, 'unchosen', none), lines)
assert.deepEqual(await deliver(lines, 'cloud-needs-key', none), lines)
let wrote = []
assert.deepEqual(await deliver(lines, 'local', { ...none, append: async ls => { wrote = ls } }), [])
assert.deepEqual(wrote, lines)
const sent = []
const until = n => ({ ...none, post: async l => sent.length < n && !!sent.push(l) })
assert.deepEqual(await deliver(lines, 'cloud', until(1)), [codex, before])
assert.deepEqual(await deliver([codex, before], 'cloud', until(9)), [])
assert.deepEqual(sent, lines)
await assert.rejects(deliver(lines, 'local', { ...none, append: async () => { throw new Error('disk full') } }), /disk full/)

assert.equal(teamPost('k3y', { usd: 1 }).headers.authorization, 'Bearer k3y')
// A key belongs to one server's whole address: a look-alike name in a project's file finds nothing.
assert.equal(keyPath('/home/ana', 'https://pigment-brush.x.workers.dev'), '/home/ana/.pigment/keys/pigment-brush.x.workers.dev.txt')
assert.notEqual(keyPath('/home/ana', 'https://pigment-brush.other.example'), keyPath('/home/ana', 'https://pigment-brush.x.workers.dev'))
assert.equal(keyPath('/home/ana', 'http://pigment-brush.x.workers.dev'), null, 'never in the clear')
assert.equal(keyPath('/home/ana', 'https://a.example/../../x'), '/home/ana/.pigment/keys/a.example.txt')
assert.equal(oldKeyPath('/home/ana', 'https://pigment-brush.x.workers.dev'), '/home/ana/.pigment/keys/pigment-brush.txt')
assert.equal(keyPath(undefined, 'https://pigment-brush.x.workers.dev'), null)

// ── A shared folder ───────────────────────────────────────────────
{
  const id = 'pigment-app-0a1b'
  const conf = more => parseConfig(JSON.stringify({ version: 1, storage: 'folder', folder: id, ...more }))
  assert.equal(conf().folder, id)
  for (const folder of [undefined, '', '../x', 'pigment-../..', 'pigment-a/b', 7]) assert.equal(conf({ folder }), null, 'a name that could lead elsewhere is no choice')
  assert.deepEqual([true, false].map(hasFolder => statusFor(conf(), { serverUrl: 'https://x.example', teamKey: 'k', hasFolder })), ['folder', 'folder-needs-path'])

  const tmp = mkdtempSync(join(tmpdir(), "pigment folder's "))
  try {
    const shared = join(tmp, "Ana's Team"), ana = join(tmp, 'ana'), rui = join(tmp, 'rui')
    for (const d of [shared, ana, rui]) mkdirSync(d)
    const run = (home, [cmd, ...args], input) => execFileSync(cmd, args, { env: { PATH: process.env.PATH, HOME: home }, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] })
    const mine = (home, id) => parseFolder(readFileSync(folderFile(home, id), 'utf8'))

    assert.match(folderAnswer(run(ana, newFolder(join(tmp, 'nowhere'), 'app'))).why, /can't find that folder/)
    const made = folderAnswer(run(ana, newFolder(shared + '/', 'My App')))
    assert.match(made.id, /^pigment-my-app-[0-9a-f]{4}$/)
    assert.equal(made.path, join(shared, made.id))
    assert.equal(JSON.parse(readFileSync(join(made.path, 'pigment.json'), 'utf8')).project, made.id)

    // A teammate finds it by its name, in the folder or as the folder; another folder is told apart, and nothing is made there.
    assert.match(folderAnswer(run(rui, findFolder(tmp, made.id)), made.id).why, new RegExp(`don't see ${made.id}`))
    assert.ok(!existsSync(join(rui, '.pigment')) && !readdirSync(tmp).some(f => f.startsWith('pigment-')))
    for (const at of [shared, made.path]) assert.equal(folderAnswer(run(rui, findFolder(at, made.id))).path, made.path)
    const [a, r] = [mine(ana, made.id), mine(rui, made.id)]
    assert.notEqual(a.computer, r.computer)
    run(ana, findFolder(shared, made.id))
    assert.deepEqual(mine(ana, made.id), a, 'chosen again, this computer keeps its files')
    writeFileSync(join(rui, 'home.txt'), '')
    assert.equal(folderAnswer(run(tmp, findFolder("~/Ana's Team", made.id))).path, made.path, 'a path from the home folder')

    // Each computer adds to its own file, even after a last row left without a line break; a copy a sync made isn't read.
    const l = { at: AT, session: 's', person: 'Ana', ticket: 'KAN-1', usd: 1, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, activeMs: 0 }
    const add = (home, folder, ls) => { const { argv, stdin } = addTo(folder, ls); run(home, argv, stdin) }
    add(ana, a, [l, l]); add(rui, r, [l]); add(ana, a, [{ ...l, tool: 'codex' }])
    writeFileSync(join(made.path, sharedFile('Ana', AT, undefined, a.computer)), JSON.stringify(l))
    add(ana, a, [l])
    writeFileSync(join(made.path, `ana-2026-12.${a.computer}-MacBook.jsonl`), JSON.stringify(l))
    writeFileSync(join(made.path, `ana-2026-12.${a.computer} (conflicted copy).jsonl`), JSON.stringify(l))
    const read = readdirSync(made.path).filter(isSharedFile)
    assert.deepEqual([read.length, read.flatMap(f => parseLines(readFileSync(join(made.path, f), 'utf8'))).length], [3, 4])

    // The folder goes away halfway: what was written isn't sent again, the rest waits, and no stray folder appears.
    const next = { ...l, at: AT + 40 * 86_400_000 }
    let took = 0
    const left = await deliver([l, l, next], 'folder', { ...none, append: async ls => { if (took) throw new Error('gone'); took += ls.length } })
    assert.deepEqual([took, left], [2, [next]])
    rmSync(made.path, { recursive: true })
    assert.throws(() => add(ana, a, [l]))
    assert.ok(!existsSync(made.path))
  } finally { rmSync(tmp, { recursive: true, force: true }) }
}
console.log('core tests passed')
