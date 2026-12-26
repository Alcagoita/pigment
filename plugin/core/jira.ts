// Jira, the same way from every tool: the Atlassian connection the tool is already signed in to, else a login of
// the person's own. Reads the open sprint and a task's status, and adds a worklog when the person asks for it.
import type { Desk, JiraLink, McpReply, Port } from './port'
import type { JiraIssue, SprintIssue } from './lib'
// @ts-ignore plain Node needs the extension; the types come through all the same
import { duration, isLogStatus, jiraStarted, logOfferMs, openSprintFrom, projectFrom, sprintIssue, timeSpentText, worklogSeconds } from './lib.ts'

export const JIRA_KEY = /^[A-Z][A-Z0-9]{1,9}-\d+$/

/** The person's own login only ever goes to the site they gave with it, never to one a project's file names. */
export function jiraBase(c: Desk) { return `https://${(c.o.jiraSite ?? '').replace(/^https?:\/\//, '').replace(/\/+$/, '')}` }
function jiraAuth(c: Desk) { return { authorization: 'Basic ' + btoa(`${c.o.jiraEmail}:${c.o.jiraToken}`) } }

/** The connected MCP server that has Jira's search, whatever /mcp calls it. */
export function jiraServerFrom(tools: { name: string; serverName: string }[]): string | undefined {
  return tools.find(t => /(^|__)searchJiraIssuesUsingJql$/.test(t.name))?.serverName
}

/** A connector result's JSON: its structured content, else its first text block that parses. */
export function mcpJson(r: McpReply): unknown {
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

/**
 * Jira without any setting: the person's own login when they gave one, else the Atlassian
 * connector this session is already signed in to. Nothing to configure; looked for again
 * every few minutes until it's there. `isAsked`: a person is waiting for the answer, so it
 * looks now, whenever it last looked.
 */
export async function findJira(p: Port, c: Desk, isAsked = false): Promise<JiraLink | null> {
  // A login in the settings: the project from the settings, else from the branch's ticket.
  if (c.o.jiraSite && c.o.jiraEmail && c.o.jiraToken) {
    return { kind: 'rest', project: c.jiraProject || projectFrom(await c.ticketNow()) || '' }
  }
  if (c.jira) return c.jira
  // One look at a time: whoever asks meanwhile gets the same answer.
  if (c.jiraLooking) return c.jiraLooking
  const now = await p.now()
  if (c.jiraLooking) return c.jiraLooking
  if (!isAsked && now - c.jiraLookedAt < 5 * 60_000) return null
  c.jiraLookedAt = now
  c.jiraLooking = lookForJira(p, c)
  try { return await c.jiraLooking } finally { c.jiraLooking = undefined }
}

async function lookForJira(p: Port, c: Desk): Promise<JiraLink | null> {
  const { server, why } = await p.jiraServer()
  if (!server) {
    c.jiraWhy = why ?? ''
    return null
  }
  const project = c.jiraProject || projectFrom(await c.ticketNow()) || ((await p.get(`jiraProject:${c.root}`)) as string | undefined)
  if (!project) {
    c.jiraWhy = "Jira is connected, but this branch isn't named after a ticket, so I don't know the project yet."
    return null
  }
  let sites: { id: string; url?: string }[] = []
  try { sites = (await p.jira(server, 'getAccessibleAtlassianResources').then(mcpJson)) as typeof sites } catch (err) {
    c.jiraWhy = `I couldn't use the Jira connection (${server}): ${String((err as Error)?.message ?? err).slice(0, 120)}`
    return null
  }
  const wanted = c.jiraSite.replace(/^https?:\/\//, '').replace(/\/+$/, '')
  const order = wanted ? [...sites].sort((a, b) => Number((b.url ?? '').includes(wanted)) - Number((a.url ?? '').includes(wanted))) : sites
  for (const site of order) {
    // The site that knows the project is the one.
    const ok = await p.jira(server, 'searchJiraIssuesUsingJql', { cloudId: site.id, jql: `project = "${project}"`, maxResults: 1, fields: ['status'] })
      .then(r => { mcpJson(r); return true }).catch(() => false)
    if (!ok) continue
    await p.set(`jiraProject:${c.root}`, project)
    c.jira = { kind: 'mcp', server, cloudId: site.id, project, url: site.url }
    c.jiraWhy = ''
    return c.jira
  }
  c.jiraWhy = `Jira is connected, but none of its ${sites.length} ${sites.length === 1 ? 'site knows' : 'sites know'} the project ${project}.`
  return null
}

/** Issues for a JQL search, every page, through whichever way Jira is reached. */
export async function jiraSearch(p: Port, c: Desk, link: JiraLink, jql: string, fields: string[]): Promise<JiraIssue[]> {
  if (link.kind === 'rest') {
    const found: JiraIssue[] = []
    let token: string | undefined
    for (let n = 0; n < 10; n++) {
      const r = (await p.json(`${jiraBase(c)}/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&fields=${fields.join(',')}&expand=changelog&maxResults=100${token ? `&nextPageToken=${encodeURIComponent(token)}` : ''}`, jiraAuth(c))) as { issues?: JiraIssue[]; nextPageToken?: string }
      found.push(...(r.issues ?? []))
      if (!r.nextPageToken) break
      token = r.nextPageToken
    }
    return found
  }
  const out: JiraIssue[] = []
  let next: string | undefined
  for (let n = 0; n < 20; n++) {
    const page = issuesFrom(mcpJson(await p.jira(link.server, 'searchJiraIssuesUsingJql', {
      cloudId: link.cloudId, jql, fields, maxResults: 25, ...(next ? { nextPageToken: next } : {}),
    })))
    out.push(...page.issues)
    if (!page.next) break
    next = page.next
  }
  return out
}

// ── Worked time, logged in Jira ──────────────────────────────────────

export type LogOffer = { ticket: string; status: string; ms: number }

/** When I first saw this task in Testing (or done): its prompts from then on are work after the first try. */
export const testingKey = (c: Desk, ticket: string) => `testing:${c.root}:${ticket}`

function declinedKey(c: Desk, ticket: string) { return `logDeclined:${c.root}:${ticket}` }

/**
 * When this person's task reaches the logging status (Testing), the offer to log their unlogged worked time; nothing
 * when there is none to make; null when Jira couldn't say. Remembers when the task was first seen there.
 */
export async function logOffer(p: Port, c: Desk, ticket: string): Promise<LogOffer | undefined | null> {
  const link = await findJira(p, c).catch(() => null)
  if (!link) return null
  let issue: { fields?: { status?: { name?: string; statusCategory?: { key?: string } } } }
  try {
    if (link.kind === 'rest') issue = (await p.json(`${jiraBase(c)}/rest/api/3/issue/${ticket}?fields=status`, jiraAuth(c))) as typeof issue
    else issue = ((await jiraSearch(p, c, link, `key = ${ticket}`, ['status']))[0] ?? {}) as typeof issue
  } catch { return null }
  const name = issue.fields?.status?.name ?? ''
  const ready = isLogStatus(name, issue.fields?.status?.statusCategory?.key, c.o.logOnStatus || 'Testing')
  if (ready && (await p.get(testingKey(c, ticket))) === undefined) await p.set(testingKey(c, ticket), await p.now())
  const worked = (await p.ledger()).tasks[ticket]?.activeMs ?? 0
  const logged = Number((await p.get(`logged:${c.root}:${ticket}`)) ?? 0)
  const declined = (await p.get(declinedKey(c, ticket))) as number | undefined
  const ms = ready ? logOfferMs(worked, logged, declined) : undefined
  return ms !== undefined ? { ticket, status: name, ms } : undefined
}

/** "Not now": remembered with the time worked so far, so the same offer doesn't come back. */
export async function declineLog(p: Port, c: Desk, ticket: string) {
  await p.set(declinedKey(c, ticket), (await p.ledger()).tasks[ticket]?.activeMs ?? 0)
}

/** Adds the worklog, and remembers what was logged so it's never offered twice. Says how it went; `isLogged` when it's in Jira. */
export async function logWork(p: Port, c: Desk, offer: { ticket: string; ms: number }): Promise<{ isLogged: boolean; said: string }> {
  const now = await p.now()
  const seconds = worklogSeconds(offer.ms)
  const note = 'Worked time counted by Pigment: time in sessions, pauses over 15 minutes left out.'
  try {
    const link = await findJira(p, c)
    if (!link) throw new Error('no Jira')
    if (link.kind === 'mcp') {
      mcpJson(await p.jira(link.server, 'addWorklogToJiraIssue', {
        cloudId: link.cloudId, issueIdOrKey: offer.ticket, timeSpent: timeSpentText(seconds),
        started: jiraStarted(now - seconds * 1000), commentBody: note,
      }))
    } else {
      const r = await p.post(`${jiraBase(c)}/rest/api/3/issue/${offer.ticket}/worklog`, jiraAuth(c), JSON.stringify({
        timeSpentSeconds: seconds,
        started: jiraStarted(now - seconds * 1000),
        comment: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: note }] }] },
      }))
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
    }
  } catch {
    return { isLogged: false, said: `I couldn't log the time on ${offer.ticket} in Jira. Nothing was logged; try again in a moment.` }
  }
  const key = `logged:${c.root}:${offer.ticket}`
  await p.set(key, Number((await p.get(key)) ?? 0) + offer.ms)
  return { isLogged: true, said: `Logged ${duration(seconds * 1000)} on ${offer.ticket} in Jira.` }
}

// ── The open sprint ──────────────────────────────────────────────────

export type JiraSprint = { id: number; name: string; startDate?: string; endDate?: string; issues: SprintIssue[] }

export const SPRINT_FIELDS = ['summary', 'status', 'resolutiondate', 'timeoriginalestimate', 'statuscategorychangedate', 'assignee', 'customfield_10020']

export async function sprintIssues(p: Port, c: Desk, link: JiraLink, id: number): Promise<SprintIssue[]> {
  if (link.kind === 'rest') {
    const fields = 'summary,status,resolutiondate,timeoriginalestimate'
    const page = (await p.json(`${jiraBase(c)}/rest/agile/1.0/sprint/${id}/issue?fields=${fields}&expand=changelog&maxResults=200`, jiraAuth(c))) as { issues?: JiraIssue[] }
    return (page.issues ?? []).map(sprintIssue)
  }
  return (await jiraSearch(p, c, link, `sprint = ${id}`, SPRINT_FIELDS)).map(sprintIssue)
}

/** The open sprint's tickets from Jira, or null when there is none or Jira can't be reached. */
export async function jiraSprint(p: Port, c: Desk, link: JiraLink): Promise<JiraSprint | null> {
  if (link.kind === 'mcp') {
    const issues = await jiraSearch(p, c, link, `project = "${link.project}" AND sprint in openSprints()`, SPRINT_FIELDS)
    const s = openSprintFrom(issues)
    return s ? { ...s, issues: issues.map(sprintIssue) } : null
  }
  const site = jiraBase(c)
  const auth = jiraAuth(c)
  const boards = (await p.json(`${site}/rest/agile/1.0/board?projectKeyOrId=${encodeURIComponent(link.project)}`, auth)) as { values?: { id: number }[] }
  for (const b of boards.values ?? []) {
    const sprints = (await p.json(`${site}/rest/agile/1.0/board/${b.id}/sprint?state=active`, auth).catch(() => ({}))) as { values?: { id: number; name: string; startDate?: string; endDate?: string }[] }
    const s = sprints.values?.[0]
    if (!s) continue
    return { id: s.id, name: s.name, startDate: s.startDate, endDate: s.endDate, issues: await sprintIssues(p, c, link, s.id) }
  }
  return null
}
