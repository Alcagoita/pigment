// A chat's own file of what happened, added to after every model request, so this file loads nothing else of Pigment's.
import { appendFileSync, mkdirSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const DIR = join(homedir(), '.pigment', 'codex')
export const CHATS = join(DIR, 'chats')
export const eventsFile = id => join(CHATS, `${id}.jsonl`)
export const isId = id => typeof id === 'string' && /^[\w-]{1,100}$/.test(id)

/** OpenAI counts cache reads and writes inside the input; Pigment keeps the three apart. */
export function toTokens(u) {
  const cacheRead = u?.cached_input_tokens ?? 0, cacheWrite = u?.cache_write_input_tokens ?? 0
  return { input: Math.max(0, (u?.input_tokens ?? 0) - cacheRead - cacheWrite), output: u?.output_tokens ?? 0, cacheRead, cacheWrite }
}

/** Notes something that happened. Only added to, in one write, so two hooks at once can't lose each other's. */
export function note(session, event) {
  if (!isId(session)) return
  mkdirSync(CHATS, { recursive: true })
  appendFileSync(eventsFile(session), JSON.stringify(event) + '\n')
}

const beatFile = id => join(CHATS, `${id}.beat`)
export function touchBeat(id) {
  mkdirSync(CHATS, { recursive: true })
  const now = new Date()
  try { utimesSync(beatFile(id), now, now) } catch { writeFileSync(beatFile(id), '') }
}
/** The chat's first request, and every few minutes of a long prompt. */
export function isBeatDue(id, now) {
  if (!isId(id)) return false
  try { return now - statSync(beatFile(id)).mtimeMs > 4 * 60_000 } catch { return true }
}
