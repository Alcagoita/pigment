/** One prompt: what its turn cost, the task it counted towards, how full the conversation was. */
export type PromptCost = {
  at: number
  label: string
  ticket: string
  usd: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  contextPercent?: number
  /** Sent once its task had reached Testing: work after the first try. */
  testing?: true
  /** The model that answered it (the main conversation's; a subagent's cost is counted here too). */
  model?: string
  /** Time actually worked for this prompt: the turn itself, plus reading and thinking before it (up to IDLE_MS). */
  activeMs: number
}

/** Why the developer view suggests a fresh start. */
export type Signal = 'long' | 'climbing' | 'rereading'

export type Role = 'developer' | 'manager'

/** This session, as the developer view draws it. */
export type Work = {
  isMeasured: boolean
  folder: string
  role: Role
  ticket: string
  sessionUsd: number
  taskUsd: number
  /** With no ticket: the task another session in this folder is working on. */
  heldTicket?: string
  /** This task's cost by model, on this computer. */
  taskModels?: Record<string, number>
  /** This task's prompts, and the part sent once it had reached Testing. */
  taskPrompts?: number
  taskTestingUsd?: number
  taskTestingPrompts?: number
  hasUnknownPrice: boolean
  contextPercent?: number
  prompts: PromptCost[]
  pendingUsd?: number
  pendingLabel?: string
  pendingAt?: number
  /** Titles of the prompts sent while a turn was running, in order. */
  queued?: string[]
  /** When the last turn ended, for the reading-and-thinking time before the next prompt. */
  lastEndAt?: number
  /** The task reached the status where time is logged (Testing), with this person's worked time not logged yet. */
  logOffer?: { ticket: string; status: string; ms: number; isBusy?: boolean }
  snoozed: Signal[]
  /** How full the conversation was when the person said "Not now"; ten points more and I ask again. */
  snoozedAt?: number
  isBusy: boolean
  handoffPath?: string
  /** Where the numbers go: not chosen yet, on this computer, a shared folder (or one not found here), the team cloud, or the cloud waiting for this person's key. */
  storage: 'unchosen' | 'local' | 'folder' | 'folder-needs-path' | 'cloud' | 'cloud-needs-key'
  /** The shared folder's path on this computer, once chosen. */
  sharedPath?: string
  serverUrl?: string
  /** The session these numbers belong to, so a reload keeps them. */
  sessionId?: string
  /** Rows waiting to be written to the chosen place. */
  waiting: number
  storageCard: 'ask' | 'folder-help' | 'cloud-help' | 'cloud-busy' | 'cloud-done' | 'cloud-failed' | 'hidden'
  /** The team server is older than this version needs: offered an update, updating, updated, or stopped. */
  serverCard?: 'old' | 'busy' | 'done' | 'failed'
  /** Why the server update stopped, in a line. */
  serverError?: string
  /** The team files not yet in the repository as they are here (manager view). */
  teamMissing?: string[]
  /** The team files card was closed for this list of files. */
  teamCardClosed?: boolean
  /** Why the one-button server setup stopped, in a line. */
  setupError?: string
}

/** One task's total. */
/** One person's numbers on one task (the team server's /v1/people, or the local files). */
export type PersonTask = {
  person: string; ticket: string; usd: number; prompts: number
  /** Absent from a server that doesn't keep models yet. */
  model?: string
  input: number; output: number; cacheRead: number; cacheWrite: number; activeMs: number
}

/** One person's totals over a sprint's tasks, for the sprint summary. */
export type PersonCost = {
  person: string; usd: number; prompts: number; activeMs: number; tasks: number
  /** Everything sent and received, cache reads included. */
  tokens: number
  /** The part that is cache reads: high means context was reused rather than sent again. */
  cacheRead: number
  /** Cost by model. */
  models: Record<string, number>
  /** Of their tasks, how many were done; absent when nobody can say. */
  done?: number
}

export type TaskCost = {
  ticket: string; summary?: string; usd: number; prompts: number; lastAt: number
  /** Cost by model; absent from a server that doesn't keep models yet. */
  models?: Record<string, number>
  /** Prompts by model. */
  modelPrompts?: Record<string, number>
  /** The part sent once the task had reached Testing. */
  testingUsd?: number
  testingPrompts?: number
  /** First prompt Pigment counted on this ticket. */
  firstAt?: number
  /** Time worked on this ticket in sessions, summed across people and days. */
  activeMs?: number
  /** When the task started (Jira: left its first status), else firstAt. */
  startedAt?: number
  /** When it finished (Jira: resolved); absent while open. */
  doneAt?: number
  /** The time it was given (Jira: original estimate), in milliseconds. */
  estimateMs?: number
  /** Jira's status category: to do, in development, done. */
  stage?: 'todo' | 'doing' | 'done'
  /** Who it's assigned to in Jira. */
  assignee?: string
  /** When it last entered development (Jira). */
  doingSince?: number
}

/** One session that has been active recently. */
export type LiveSession = { session: string; person: string; ticket: string; usd: number; lastAt: number; endedAt?: number
  /** The model of the session's latest prompt. */
  model?: string }

/** The sprint, as the manager view draws it. */
export type Sprint = {
  name?: string
  source: 'jira' | 'recent'
  where: 'on the team server' | 'in the shared folder' | 'on this computer'
  tasks: TaskCost[]
  total: number
  live: LiveSession[]
  /** Sessions still open but quiet for a while. */
  quiet: LiveSession[]
  /** Jira's id for the open sprint, to notice when it ends. */
  id?: number
  /** The last sprint summary written, to show and copy. */
  summary?: SprintSummary
  updatedAt: number
  note?: string
}

/** `page`: the interactive report, when there is one. */
export type SprintSummary = { page?: string; name: string; path: string; text: string; usd: number; prompts: number; activeMs: number; hasEnded: boolean }

/** What this computer keeps across sessions, per project folder. */
export type Ledger = {
  tasks: Record<string, TaskCost>
  sessions: Record<string, LiveSession>
}

declare module 'claude-code' {
  interface PluginState {
    pigment: { work: Shaped<Work>; sprint: Shaped<Sprint | null>; open: Shaped<Record<string, boolean>> }
  }
}
