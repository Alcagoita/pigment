// What a tool gives the core so it can do the work that isn't pure: Jira, the open sprint and the reports.
// Claude Code answers these with its engine, Codex with plain Node; the work itself is written once.
import type { Ledger } from './types'
import type { Line, StorageStatus } from './lib'

/** What an MCP server answers a tool call with. */
export type McpReply = { content?: { type: string; text?: string; resource?: { text?: string } }[]; structuredContent?: unknown; isError?: boolean }

export type Port = {
  now(): Promise<number>
  /** Small values kept on this computer. */
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<unknown>
  /** A file of the project, by its path from the root; null when it isn't there. */
  read(path: string): Promise<string | null>
  write(path: string, text: string): Promise<unknown>
  /** A file of Pigment's own `report/` folder. */
  page(file: string): Promise<string>
  /** Saves a page with names in it in the person's home, readable only by them. The path, or null when it couldn't. */
  saveHome(file: string, html: string): Promise<string | null>
  /** Opens a page in the person's browser; false where there is none to open. */
  open(path: string): Promise<boolean>
  json(url: string, headers: Record<string, string>): Promise<unknown>
  post(url: string, headers: Record<string, string>, body: string): Promise<{ ok: boolean; status: number }>
  /** What git says in the project; null when it couldn't. */
  git(args: string[]): Promise<string | null>
  /** The connected MCP server with Jira's search, or why there is none, in a sentence. */
  jiraServer(): Promise<{ server?: string; why?: string }>
  jira(server: string, tool: string, args?: Record<string, unknown>): Promise<McpReply>
  /** Every line in the project's own files, and the ones still waiting. */
  lines(): Promise<Line[]>
  /** What this computer counted in the project. */
  ledger(): Promise<Ledger>
  /** The team server doesn't know a newer request. `isAsked`: a person is waiting for the answer. */
  serverIsOld(isAsked: boolean): Promise<unknown>
}

export type JiraLink = { kind: 'rest'; project: string } | { kind: 'mcp'; server: string; cloudId: string; project: string; url?: string }

/** The project the work is about, and how Jira is reached from here. */
export type Desk = {
  root: string; server: string; teamKey: string; hasServer: boolean; status: StorageStatus
  /** The settings that matter here: a Jira login for someone with no connection, and the status time is logged at. */
  o: { jiraSite?: string; jiraEmail?: string; jiraToken?: string; logOnStatus?: string }
  jiraSite: string; jiraProject: string
  jira: JiraLink | null
  jiraLookedAt: number
  /** The lookup running now, shared by whoever needs it. */
  jiraLooking?: Promise<JiraLink | null>
  /** Why Jira isn't there, in a sentence for the pane; empty when it is, or when nothing was looked for yet. */
  jiraWhy: string
  /** The task being worked on, whose key names the Jira project. */
  ticketNow(): Promise<string>
  /** How the person asks for something here: "/pigment" in Claude Code. */
  command: string
}
