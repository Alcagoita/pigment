// How a project offers Pigment to everyone who opens it, in Claude Code (`.claude/settings.json`) and in Codex
// (`.agents/plugins/marketplace.json`), and the files its team needs. Pure.

/**
 * The project's reminder, run when any session starts there: one line for someone who doesn't have Pigment
 * (said no to the install, or never got the offer). Silent once Pigment is installed.
 */
export const REMINDER_COMMAND =
  `grep -qs '"pigment@' "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/installed_plugins.json" || ` +
  `echo '{"systemMessage":"This project counts AI cost per task with Pigment. Install it with /plugin install pigment@pigment, then open the project again."}'`

type HookGroup = { matcher?: string; hooks?: { type?: string; command?: string }[] }

/**
 * The project's shared `.claude/settings.json` with Pigment in it: its marketplace, enabled for the project, and
 * the reminder. Everything else in the file is kept; a reminder already there isn't added twice.
 */
export function withPigment(text: string | null): string {
  let c: Record<string, unknown> = {}
  // A file I can't read is the person's to mend: it's left as it is.
  try { c = text ? (JSON.parse(text) as Record<string, unknown>) : {} } catch { return text ?? '' }
  const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
  c.extraKnownMarketplaces = { ...obj(c.extraKnownMarketplaces), pigment: { source: { source: 'github', repo: 'Alcagoita/pigment' } } }
  c.enabledPlugins = { ...obj(c.enabledPlugins), 'pigment@pigment': true }
  const hooks = obj(c.hooks)
  const start = Array.isArray(hooks.SessionStart) ? (hooks.SessionStart as HookGroup[]) : []
  const hasReminder = start.some(g => (g.hooks ?? []).some(h => (h.command ?? '').includes('pigment@pigment')))
  c.hooks = { ...hooks, SessionStart: hasReminder ? start : [...start, { hooks: [{ type: 'command', command: REMINDER_COMMAND }] }] }
  return JSON.stringify(c, null, 2) + '\n'
}

/** Codex's list of plugins a project offers. */
export const CODEX_FILE = '.agents/plugins/marketplace.json'

/** That file with Pigment in it, everything else kept. Named like the public list, so someone who has Pigment sees it once. */
export function withCodex(text: string | null): string {
  let c: { name?: string; interface?: unknown; plugins?: { name?: string }[] } = {}
  try { c = JSON.parse(text ?? '{}') as typeof c } catch { return text ?? '' }
  const plugins = Array.isArray(c.plugins) ? c.plugins : []
  if (plugins.some(p => p.name === 'pigment')) return text ?? ''
  const pigment = {
    name: 'pigment', source: { source: 'git-subdir', url: 'https://github.com/Alcagoita/pigment.git', path: './plugin', ref: 'main' },
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity',
  }
  return JSON.stringify({ ...c, name: c.name ?? 'pigment', interface: c.interface ?? { displayName: 'Pigment' }, plugins: [...plugins, pigment] }, null, 2) + '\n'
}

/** The files a team needs in the repository for Pigment: where the numbers go, and the install offer. */
export const TEAM_FILES = ['.pigment/config.json', '.pigment/.gitignore', '.claude/settings.json', CODEX_FILE] as const

/** What to paste to Claude in the project: commit the files the team doesn't have yet, the project's own way. */
export function shareRequest(missing: readonly string[]): string {
  const files = missing.map(f => `\`${f}\``).join(', ')
  return `Please commit ${files} and push it, following this project's rules for branches, tickets and pull requests. ` +
    `They let everyone who opens this project use Pigment and find where the project keeps its numbers. Nothing in them is secret: a team key is never in the repository.`
}
