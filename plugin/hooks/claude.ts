// What only the Claude Code side needs: how it names a prompt, how a project offers Pigment through
// `.claude/settings.json`, and Jira through Claude Code's own connector. Pure, like the core.
import type { JiraIssue } from '../core/lib'

/** A prompt's title in the list: the person's own words, or who sent it when it wasn't them. Never the raw message. */
export function promptTitle(text: string, origin?: { kind: string; server?: string }, isMeta?: boolean): string {
  const kind = origin?.kind ?? ''
  if (kind === 'task-notification' || /^\s*<task-notification\b/.test(text)) return 'News from a background task'
  if (kind === 'channel') return `A message from ${origin?.server ?? 'a channel'}`
  if (/^(peer|peer-send-message|projects-relay|coordinator|observer|observer-activity)$/.test(kind) || /^\s*<agent-message\b/.test(text)) return 'A message from another agent'
  if (isMeta && kind === 'unclassified') return 'A note from Claude Code'
  return text.replace(/\s+/g, ' ').trim().slice(0, 60) || '(no text)'
}

// ── The whole team ────────────────────────────────────────────────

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
  try { c = text ? (JSON.parse(text) as Record<string, unknown>) : {} } catch { c = {} }
  const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
  c.extraKnownMarketplaces = { ...obj(c.extraKnownMarketplaces), pigment: { source: { source: 'github', repo: 'Alcagoita/pigment' } } }
  c.enabledPlugins = { ...obj(c.enabledPlugins), 'pigment@pigment': true }
  const hooks = obj(c.hooks)
  const start = Array.isArray(hooks.SessionStart) ? (hooks.SessionStart as HookGroup[]) : []
  const hasReminder = start.some(g => (g.hooks ?? []).some(h => (h.command ?? '').includes('pigment@pigment')))
  c.hooks = { ...hooks, SessionStart: hasReminder ? start : [...start, { hooks: [{ type: 'command', command: REMINDER_COMMAND }] }] }
  return JSON.stringify(c, null, 2) + '\n'
}

/** The files a team needs in the repository for Pigment: where the numbers go, and the install offer. */
export const TEAM_FILES = ['.pigment/config.json', '.pigment/.gitignore', '.claude/settings.json'] as const

/** What to paste to Claude in the project: commit the files the team doesn't have yet, the project's own way. */
export function shareRequest(missing: readonly string[]): string {
  const files = missing.map(f => `\`${f}\``).join(', ')
  return `Please commit ${files} and push it, following this project's rules for branches, tickets and pull requests. ` +
    `They let everyone who opens this project use Pigment with the same team server. Nothing in them is secret: the team key is never in the repository.`
}

// ── Jira through the Atlassian connector ─────────────────────────────

/** The connected MCP server that has Jira's search, whatever /mcp calls it. */
export function jiraServerFrom(tools: { name: string; serverName: string }[]): string | undefined {
  return tools.find(t => /(^|__)searchJiraIssuesUsingJql$/.test(t.name))?.serverName
}

/** A connector result's JSON: its structured content, else its first text block that parses. */
export function mcpJson(r: { content?: { type: string; text?: string; resource?: { text?: string } }[]; structuredContent?: unknown; isError?: boolean }): unknown {
  const texts = (r.content ?? []).map(b => b.text ?? b.resource?.text ?? '').filter(Boolean)
  if (r.isError) throw new Error(texts.join(' ').slice(0, 200) || 'Jira refused')
  if (r.structuredContent !== undefined) return r.structuredContent
  // One block that parses, else the blocks together (a long reply can come in pieces).
  for (const t of [...texts, texts.join('')]) {
    try { return JSON.parse(t) as unknown } catch { /* the next */ }
  }
  throw new Error(`the reply wasn't JSON: ${(texts[0] ?? '(empty)').slice(0, 80)}`)
}

/** The issues of a search reply, in the shapes the connector has used. */
export function issuesFrom(json: unknown): { issues: JiraIssue[]; next?: string } {
  const d = json as { issues?: JiraIssue[] | { nodes?: JiraIssue[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } }; nextPageToken?: string }
  if (Array.isArray(d?.issues)) return { issues: d.issues, next: d.nextPageToken }
  const page = d?.issues?.pageInfo
  return { issues: d?.issues?.nodes ?? [], next: page?.hasNextPage && page.endCursor ? page.endCursor : undefined }
}
