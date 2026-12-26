// The computer Pigment runs on, for the Codex client: where programs are on a Mac, Windows and Linux, the clipboard,
// the browser, and the window to choose a folder.
import { execFile, execFileSync, spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { chosenFrom, openPage, pickFolder, powershell, unescaped } from '../core/system.ts'

export const isWindows = process.platform === 'win32'
/** An app opened from the Dock has a short PATH, without the places Node.js and Codex install to. */
export const ENV = isWindows ? process.env : { ...process.env, PATH: `${process.env.PATH ?? '/usr/bin:/bin'}:/opt/homebrew/bin:/usr/local/bin` }

/** Where a program is, or nothing. On Windows it is a program or a script. */
export function find(name) {
  for (const dir of (ENV.PATH ?? '').split(delimiter)) {
    for (const end of isWindows ? ['.exe', '.cmd'] : ['']) if (dir && existsSync(join(dir, name + end))) return join(dir, name + end)
  }
  return ''
}

/** What starts Codex: the program, and what goes before the rest. */
export function codexCommand() {
  const own = process.env.PIGMENT_CODEX
  if (own) return /\.[cm]?js$/.test(own) ? [process.execPath, own] : [own]
  const mac = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'
  if (process.platform === 'darwin' && existsSync(mac)) return [mac]
  const found = process.env.CODEX_CLI_PATH && existsSync(process.env.CODEX_CLI_PATH) ? process.env.CODEX_CLI_PATH : find('codex')
  if (!isWindows) return [found || 'codex']
  if (/\.exe$/i.test(found)) return [found]
  // Installed with npm, it is a script only a shell runs: the program behind it is started instead.
  const script = found && join(dirname(found), 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
  if (script && existsSync(script)) return [process.execPath, script]
  // The app keeps its own in a folder named after its version.
  const bin = join(process.env.LOCALAPPDATA ?? '', 'OpenAI', 'Codex', 'bin')
  try { for (const v of readdirSync(bin)) if (existsSync(join(bin, v, 'codex.exe'))) return [join(bin, v, 'codex.exe')] } catch { /* not there */ }
  return ['codex.exe']
}

/** Ends a program and everything it started. */
export function stopAll(pid) {
  try { isWindows ? execFileSync('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true }) : process.kill(-pid) } catch { /* it just finished */ }
}

/** A program and what it is given; Windows' own scripting can be stood in for, by the tests. */
const start = ([cmd, ...args]) => (cmd === 'powershell.exe' && process.env.PIGMENT_POWERSHELL ? [process.execPath, [process.env.PIGMENT_POWERSHELL, ...args]] : [cmd, args])
const PASTE = isWindows
  ? [powershell('[Uri]::EscapeDataString([string](Get-Clipboard -Raw))')]
  : [['pbpaste'], ['wl-paste', '-n'], ['xclip', '-selection', 'clipboard', '-o']]
const COPY = isWindows
  ? [powershell("$ErrorActionPreference = 'Stop'; Set-Clipboard -Value (New-Object IO.StreamReader([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)).ReadToEnd()")]
  : [['pbcopy'], ['wl-copy'], ['xclip', '-selection', 'clipboard']]
/** Windows takes a few seconds to start its scripting the first time. */
const PATIENCE = isWindows ? 20_000 : 3000

/** What the person copied; null where there is nothing to read it with. */
export function clipboard() {
  let isThere = false
  for (const c of PASTE) {
    const [cmd, args] = start(c)
    try {
      const out = execFileSync(cmd, args, { env: ENV, encoding: 'utf8', timeout: PATIENCE, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
      return isWindows ? unescaped(out) : out
    } catch (err) { if (err.code !== 'ENOENT') isThere = true }
  }
  return isThere ? '' : null
}
/** Puts text in the clipboard; false when there is no way to. */
export function copy(text) {
  for (const c of COPY) {
    const [cmd, args] = start(c)
    try { execFileSync(cmd, args, { env: ENV, input: text, timeout: PATIENCE, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true }); return true } catch { /* the next one */ }
  }
  return false
}

/** Opens a page in the person's browser; false where there is none. A browser that stays running is a page that opened. */
export const openInBrowser = path => new Promise(ok => {
  const [cmd, args] = start(openPage(path, isWindows))
  const p = spawn(cmd, args, { env: ENV, stdio: 'ignore', detached: !isWindows, windowsHide: true })
  const timer = setTimeout(() => ok(true), isWindows ? 15_000 : 4000)
  const done = is => { clearTimeout(timer); ok(is) }
  p.on('error', () => done(false)); p.on('exit', code => done(code === 0))
  p.unref()
})

/** The computer's own window to choose a folder: its path, nothing when it was closed, null where there is none. */
export const askFolder = () => new Promise(ok => {
  const [cmd, args] = start(pickFolder(isWindows))
  execFile(cmd, args, { env: ENV, timeout: 10 * 60_000, windowsHide: true }, (err, out) => ok(err ? null : chosenFrom(out, isWindows)))
})
