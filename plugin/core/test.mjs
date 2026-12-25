// Run: node plugin/core/test.mjs (Node 22.18 or later) — the core on its own, with no Claude Code around it.
// Importing it here is half the test: a file that needs a tool's own module won't load.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { deliver, fileFor, fromLines, keyPath, linesByFile, oldKeyPath, parseLines, teamPost, toLine, withLines } from './lib.ts'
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
console.log('core tests passed')
