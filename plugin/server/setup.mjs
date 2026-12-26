// Sets up Pigment's team server on Cloudflare (Workers + D1, free plan) and points a project at it.
// Usage: node setup.mjs --project /path/to/project [--name pigment-<project>] [--dry-run]
//
// You only log in (npx wrangler login opens your browser). The script then creates the database, its tables, a random
// team key and the Worker, writes .pigment/config.json in the project, and saves the team key in a private file on
// THIS computer. It never prints the key. Plain JavaScript, for any Node.js 18 or later, on every system.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const isWindows = process.platform === 'win32'
const say = text => console.log(`  ${text}`)
class Stop extends Error {}
const stop = why => { throw new Stop(why) }

function options(args) {
  const o = { project: '', name: '', isDry: false }
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--project') o.project = args[++i] ?? ''
    else if (args[i] === '--name') o.name = args[++i] ?? ''
    else if (args[i] === '--done') o.done = args[++i]
    else if (args[i] === '--dry-run') o.isDry = true
    else stop(`Unknown option: ${args[i]}`)
  }
  return o
}

/** Cloudflare's own tool, in a folder of its own. Every argument is a plain word, so Windows needs no quoting. */
function wranglerIn(cwd) {
  return (args, { input, isShown } = {}) => {
    const all = ['--yes', 'wrangler@4', ...args]
    const o = { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...(isShown ? { stdio: 'inherit' } : { input: input ?? '' }) }
    // On Windows npx is a script, which only its shell runs.
    const r = isWindows ? spawnSync(['npx', ...all].join(' '), { ...o, shell: true }) : spawnSync('npx', all, o)
    if (r.error?.code === 'ENOENT') stop('Node.js (npx) is needed: https://nodejs.org')
    return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' }
  }
}
/** Why it stopped, in its own words: the error it names, else what it said last. */
const lastWord = r => /\[ERROR\]\s*(.+)/.exec(r.err)?.[1].trim() ?? (r.err.trim() || r.out.trim()).split('\n').map(l => l.trim()).filter(Boolean).pop()

/** A JSON file with a change made to it. One that can't be read is the person's to mend: it's left as it is. */
function change(file, how) {
  let c = {}
  if (existsSync(file)) try { c = JSON.parse(readFileSync(file, 'utf8')) } catch { return say(`I left ${file} as it is: it isn't valid JSON.`) }
  how(c)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(c, null, 2) + '\n')
}

// The same as Pigment's withPigment (core/team.ts), which plain older Node can't read.
const REMINDER =
  `grep -qs '"pigment@' "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/installed_plugins.json" || ` +
  `echo '{"systemMessage":"This project counts AI cost per task with Pigment. Install it with /plugin install pigment@pigment, then open the project again."}'`
function offerPigment(c) {
  c.extraKnownMarketplaces = { ...c.extraKnownMarketplaces, pigment: { source: { source: 'github', repo: 'Alcagoita/pigment' } } }
  c.enabledPlugins = { ...c.enabledPlugins, 'pigment@pigment': true }
  const start = Array.isArray(c.hooks?.SessionStart) ? c.hooks.SessionStart : []
  const has = start.some(g => (g.hooks ?? []).some(h => String(h.command ?? '').includes('pigment@pigment')))
  c.hooks = { ...c.hooks, SessionStart: has ? start : [...start, { hooks: [{ type: 'command', command: REMINDER }] }] }
}

function setUp(o) {
  if (!o.project || !existsSync(o.project) || !statSync(o.project).isDirectory()) stop("--project must be the project's folder")
  const project = resolve(o.project)
  const name = o.name || `pigment-${basename(project).toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)}`
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) stop('--name takes small letters, numbers and dashes')
  if (o.isDry) {
    say('plan: check the Cloudflare login (npx wrangler login if needed)')
    say(`plan: create D1 database ${name} and its tables`)
    say(`plan: deploy the Worker ${name} (workers.dev)`)
    say('plan: for a new server, create a random team key, set it as the Worker secret TEAM_KEY and save it in ~/.pigment/keys/ (only you can read it); a server that has one keeps it')
    say(`plan: write ${join(project, '.pigment', 'config.json')} with storage "cloud" and the server's address`)
    say(`plan: add Pigment to ${join(project, '.claude', 'settings.json')}, so everyone who opens the project is offered it, with a reminder for anyone without it`)
    return
  }

  const here = dirname(fileURLToPath(import.meta.url))
  const work = mkdtempSync(join(tmpdir(), 'pigment-server-'))
  try {
    cpSync(join(here, 'src'), join(work, 'src'), { recursive: true })
    cpSync(join(here, 'schema.sql'), join(work, 'schema.sql'))
    const wrangler = wranglerIn(work)

    if (!/(?<!not )logged in/i.test(wrangler(['whoami']).out)) {
      say('Log in to Cloudflare in the browser window that opens.')
      if (!wrangler(['login'], { isShown: true }).ok) stop("The Cloudflare login didn't finish.")
    }

    say('Creating the database…')
    let id = ''
    try { id = JSON.parse(wrangler(['d1', 'list', '--json']).out).find(d => d.name === name)?.uuid ?? '' } catch { /* none yet */ }
    if (!id) {
      const r = wrangler(['d1', 'create', name])
      id = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/.exec(r.out + r.err)?.[0] ?? ''
    }
    if (!id) stop(`Could not create or find the database ${name}.`)
    writeFileSync(join(work, 'wrangler.toml'), `name = "${name}"
main = "src/index.js"
compatibility_date = "2025-09-01"
workers_dev = true

[observability]
enabled = false

[[d1_databases]]
binding = "DB"
database_name = "${name}"
database_id = "${id}"
`)
    const tables = wrangler(['d1', 'execute', name, '--remote', '--file', 'schema.sql'])
    if (!tables.ok) stop(lastWord(tables) ?? 'The database tables could not be made.')
    say('Database ready.')

    say('Deploying…')
    const deployed = wrangler(['deploy'])
    const url = /https:\/\/[a-zA-Z0-9.-]+\.workers\.dev/.exec(deployed.out + deployed.err)?.[0]
    if (!url) stop("The deploy did not report a workers.dev address. Run 'npx wrangler deploy' in Pigment's server folder to see why.")
    // Pigment looks the key up by the server's whole address, so it can't be sent to another server with a similar name.
    const keys = join(homedir(), '.pigment', 'keys')
    const saved = join(keys, `${url.slice('https://'.length)}.txt`), before = join(keys, `${name}.txt`)
    mkdirSync(keys, { recursive: true, mode: 0o700 })
    if (!isWindows) chmodSync(keys, 0o700)
    if (!existsSync(saved) && existsSync(before)) { copyFileSync(before, saved); chmodSync(saved, 0o600) }

    // A server that has its key keeps it: the whole team is connected with it. Only a new server gets one, and when
    // Cloudflare can't say, nothing is changed.
    const secrets = wrangler(['secret', 'list'])
    if (!secrets.ok) stop("The server is deployed, but Cloudflare didn't say whether it has its team key. Run the setup again.")
    if (secrets.out.includes('"TEAM_KEY"')) say("Keeping the server's team key.")
    else {
      if (!existsSync(saved)) writeFileSync(saved, randomBytes(32).toString('base64url'), { mode: 0o600 })
      if (!wrangler(['secret', 'put', 'TEAM_KEY'], { input: readFileSync(saved, 'utf8') }).ok) stop("Cloudflare didn't take the team key. Run the setup again.")
    }

    change(join(project, '.pigment', 'config.json'), c => Object.assign(c, { version: 1, storage: 'cloud', provider: 'cloudflare', serverUrl: url }))
    writeFileSync(join(project, '.pigment', '.gitignore'), '# Pigment: local numbers never go into git\n*.jsonl\n')
    // The project's shared Claude Code settings: everyone who opens the folder is offered Pigment, and anyone
    // without it gets a one-line reminder when a session starts.
    change(join(project, '.claude', 'settings.json'), offerPigment)

    console.log()
    say(`Done. The team server is live at ${url}`)
    say('Commit .pigment/ and .claude/settings.json: everyone who opens the project is then offered Pigment, already pointed at this server.')
    if (existsSync(saved)) {
      say(`The team key is saved in ${saved}, readable only by you. Pigment on this computer finds it by itself.`)
      say('Give it to each developer privately (a password manager or a direct message, never the repository or a public chat).')
    } else say("This server was already set up, and its team key isn't on this computer. Copy it from whoever set it up: Pigment asks for it.")
  } finally { rmSync(work, { recursive: true, force: true }) }
}

let code = 0, done
try {
  const o = options(process.argv.slice(2))
  done = o.done
  setUp(o)
} catch (err) {
  console.error(err instanceof Stop ? err.message : `Something went wrong: ${err?.message ?? err}`)
  code = 1
}
// For a panel that started this and doesn't wait: how it ended.
if (done) writeFileSync(done, String(code))
process.exitCode = code
