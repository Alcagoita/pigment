// Run: node plugin/codex/try.mjs — Pigment in the real Codex on this computer, with a home of its own and a stand-in
// for the model, so it needs no account and spends nothing. Codex installs the plugin, runs its hooks and opens its
// panel by itself: what the other tests can't show for a system. "node try.mjs desk" also uses the computer's real
// clipboard, browser and folder window, so it is for a computer nobody is working on.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const isWindows = process.platform === 'win32'
const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'pigment try ')))
// Before Pigment's own files are loaded: they ask where the home is once.
const home = join(tmp, 'Ana Lima')
for (const dir of ['.codex', 'Desktop', 'Documents']) mkdirSync(join(home, dir), { recursive: true })
Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: join(home, '.codex'), GIT_CONFIG_GLOBAL: join(home, 'none') })
const { askFolder, clipboard, codexCommand, copy, openInBrowser } = await import('./system.mjs')

const [codex, ...first] = codexCommand()
const app = join(tmp, 'My App')
const git = (...args) => execFileSync('git', args, { cwd: app, encoding: 'utf8' }).trim()

// The model: it asks for one command, which moves the branch, then answers. Each request costs $0.80.
const asked = []
const usage = { input_tokens: 100_000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 0, output_tokens_details: null, total_tokens: 100_000 }
const model = createServer(async (req, res) => {
  let body = ''
  for await (const part of req) body += part
  if (!req.url.endsWith('/responses')) { res.statusCode = 404; return res.end('{}') }
  const { input } = JSON.parse(body)
  asked.push(input.filter(i => i.type !== 'message'))
  // As this model does it: a script, in which the shell is one of the tools.
  const item = asked.length === 1
    ? { type: 'custom_tool_call', call_id: 'c1', name: 'exec', input: "text(await tools.exec_command({ cmd: 'git switch -c KAN-2-next' }))" }
    : { type: 'message', role: 'assistant', id: 'm1', content: [{ type: 'output_text', text: 'Done.' }] }
  const id = `r${asked.length}`
  res.setHeader('content-type', 'text/event-stream')
  for (const e of [{ type: 'response.created', response: { id } }, { type: 'response.output_item.done', item }, { type: 'response.completed', response: { id, usage } }]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
  res.end()
})

const run = (args, ms = 60_000) => new Promise((ok, no) => {
  const p = spawn(codex, [...first, ...args], { cwd: app, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], timeout: ms })
  let out = ''
  p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { out += d })
  p.on('error', no); p.on('close', code => (code === 0 ? ok(out) : no(new Error(`codex ${args[0]} stopped (${code}):\n${out.slice(-4000)}`))))
})
/** The app's own way in, as far as a panel needs it. */
function appServer() {
  const p = spawn(codex, [...first, 'app-server'], { cwd: app, env: process.env, stdio: ['pipe', 'pipe', 'ignore'] })
  const waiting = new Map()
  let n = 0
  createInterface({ input: p.stdout }).on('line', l => { const m = JSON.parse(l); const w = waiting.get(m.id); if (w && !m.method) m.error ? w.no(new Error(JSON.stringify(m.error))) : w.ok(m.result) })
  const ask = (method, params) => new Promise((ok, no) => {
    const id = ++n
    setTimeout(() => no(new Error(`${method}: no answer`)), 60_000).unref()
    waiting.set(id, { ok, no })
    p.stdin.write(JSON.stringify({ id, method, params }) + '\n')
  })
  return { ask, close: () => { p.stdin.end(); return new Promise(ok => p.on('close', ok)) } }
}
const files = dir => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap(f => (f.isDirectory() ? files(join(dir, f.name)) : [join(dir, f.name)])) : [])

async function inCodex() {
  mkdirSync(app)
  git('init', '-q', '-b', 'KAN-1-first'); git('config', 'user.name', 'Ana Lima'); git('config', 'user.email', 'ana@example.test'); git('commit', '-q', '--allow-empty', '-m', 'first')
  await new Promise(ok => model.listen(0, '127.0.0.1', ok))
  console.log((await run(['--version'])).trim(), 'on', process.platform)
  await run(['plugin', 'marketplace', 'add', fileURLToPath(new URL('../..', import.meta.url)).replace(/[\\/]$/, '')])
  await run(['plugin', 'add', 'pigment@pigment'])

  const config = join(home, '.codex', 'config.toml')
  writeFileSync(config, `model = "gpt-6.3-astra"\nmodel_provider = "here"\n${readFileSync(config, 'utf8')}\n[model_providers.here]\nname = "here"\nbase_url = "http://127.0.0.1:${model.address().port}/v1"\nwire_api = "responses"\n`)
  const said = await run(['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-hook-trust', '--dangerously-bypass-approvals-and-sandbox', 'Start the next task'], 120_000)
  const thread = /"thread_id":"([^"]+)"/.exec(said)?.[1]
  assert.ok(thread, said)
  assert.equal(git('branch', '--show-current'), 'KAN-2-next', `the command ran: ${JSON.stringify(asked.at(-1)).slice(-1500)}`)
  const kept = join(home, '.pigment', 'codex', 'chats', `${thread}.json`)
  // The hooks that don't hold the chat up may still be at work when it ends.
  const task = () => { try { return JSON.parse(readFileSync(kept, 'utf8')).ticket } catch { return undefined } }
  for (let i = 0; i < 150 && task() !== 'KAN-2'; i++) await new Promise(ok => setTimeout(ok, 100))
  assert.ok(existsSync(kept), `the hooks wrote nothing. Codex said:\n${said}\n${files(join(home, '.pigment')).join('\n')}`)
  assert.equal(task(), 'KAN-2', 'the task follows the branch')
  console.log('hooks: counted by Codex itself')

  const a = appServer()
  try {
    await a.ask('initialize', { clientInfo: { name: 'try', title: 'Try', version: '1' }, capabilities: { experimentalApi: true } })
    await a.ask('thread/resume', { threadId: thread, cwd: app })
    const see = async (tool, args = {}) => {
      const r = await a.ask('mcpServer/tool/call', { threadId: thread, server: 'pigment', tool, arguments: args })
      assert.ok(r.structuredContent, JSON.stringify(r))
      return r.structuredContent
    }
    let v = await see('pigment')
    assert.deepEqual([v.chat.usd, v.task.label, v.storage], ['$1.60', 'This task · KAN-2', 'unchosen'])
    v = await see('pigment_press', { button: 'local' })
    assert.deepEqual([v.storage, v.waiting, v.task.usd], ['local', 0, '$1.60'])
    const lines = files(join(app, '.pigment')).filter(f => f.endsWith('.jsonl')).flatMap(f => readFileSync(f, 'utf8').trim().split('\n').map(l => JSON.parse(l)))
    assert.deepEqual(lines.map(l => [l.tool, l.person, l.ticket, l.usd]), [['codex', 'Ana Lima', 'KAN-2', 1.6]])
    console.log('panel: opened by Codex itself, shows the chat, and a button works')
  } finally { await a.close() }
}

/** The computer's own clipboard, browser and window. */
async function onTheDesk() {
  const text = 'a key, "quoted" & é 100% $HOME\nand a second row'
  assert.ok(copy(text), 'copies')
  assert.equal(clipboard().replaceAll('\r\n', '\n').trimEnd(), text, 'reads back what was copied')
  console.log('clipboard: copied and read back')

  const page = join(home, "Ana's page #1 é.html")
  writeFileSync(page, '<title>Pigment</title>')
  assert.equal(await openInBrowser(page), true, 'opens a page')
  console.log('browser: asked to open a page')

  // Someone presses the window's own OK; where it starts is the system's choice.
  const press = isWindows
    ? ['powershell.exe', ['-NoProfile', '-Command', `Add-Type -Namespace Win -Name Api -MemberDefinition '
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string kind, string title);
[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr button, IntPtr none);'
foreach ($i in 1..80) {
  $w = [Win.Api]::FindWindow('#32770', 'Browse For Folder')
  if ($w -ne [IntPtr]::Zero) { Start-Sleep 2; [void][Win.Api]::PostMessage($w, 0x111, [IntPtr]1, [IntPtr]::Zero); exit 0 }
  Start-Sleep -Milliseconds 500
}
exit 1`]]
    : ['sh', ['-c', `find() { xdotool search --onlyvisible --name "Choose the folder" 2>/dev/null | tail -1; }
for i in $(seq 40); do [ -n "$(find)" ] && break; sleep 0.5; done
id=$(find); [ -n "$id" ] || exit 1
xdotool windowactivate --sync "$id"; sleep 1
import -window root "\${RUNNER_TEMP:-/tmp}/window.png"
eval "$(xdotool getwindowgeometry --shell "$id")" # OK is in the corner at the bottom right
xdotool mousemove --window "$id" $((WIDTH - 40)) $((HEIGHT - 32)) click 1; sleep 2
[ -z "$(find)" ]`]]
  const pressed = new Promise(ok => { const p = spawn(...press, { stdio: 'inherit' }); p.on('error', () => ok(-1)); p.on('close', ok) })
  const chosen = await Promise.race([askFolder(), new Promise(ok => setTimeout(() => ok(undefined), 60_000).unref())])
  assert.equal(await pressed, 0, `the window was there, and closed with ${JSON.stringify(chosen)}`)
  assert.ok(chosen && existsSync(chosen), `a folder was chosen: ${JSON.stringify(chosen)}`)
  console.log('folder window: opened, and gave the folder chosen in it')
}

let failed = 0
for (const part of process.argv[2] === 'desk' ? [inCodex, onTheDesk] : [inCodex]) {
  try { await part() } catch (err) { failed = 1; console.error(err) }
}
model.close()
if (isWindows) spawnSync('git', ['--version']) // a moment for the last program to let go of the folder
rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
process.exit(failed)
