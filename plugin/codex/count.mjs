// From what the hook wrote down to prompts with a cost. Pure: no files, no clock, so it is easy to test.
import { readFileSync } from 'node:fs'
import { activeFor, NO_TICKET, ticketFor } from '../core/lib.ts'

const LIST = JSON.parse(readFileSync(new URL('./prices.json', import.meta.url), 'utf8'))
/** Input tokens of one request, cached ones included, past which the whole request costs the long rate. */
export const LONG_ABOVE = LIST.longAbove

export const priceOf = model => LIST.models[String(model ?? '').replace(/-\d{4}-\d{2}-\d{2}$/, '')]

/** One request at list price; undefined when the model isn't on the list. */
export function costOf(model, t) {
  const p = priceOf(model)
  if (!p) return undefined
  const r = t.input + t.cacheRead + t.cacheWrite > LONG_ABOVE ? p.long : p.short
  // A model with no price of its own for the cache pays the input price for it.
  return (t.input * r.input + t.output * r.output + t.cacheRead * (r.cacheRead || r.input) + t.cacheWrite * (r.cacheWrite || r.input)) / 1e6
}

const NOTHING = { usd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
const plus = (a, b) => Object.fromEntries(Object.keys(NOTHING).map(k => [k, (a?.[k] ?? 0) + (b?.[k] ?? 0)]))

export const emptyChat = session => ({ session, cursor: 0, usd: 0, turns: {}, counted: [], prompts: [], unknown: [], ticket: NO_TICKET, lastAt: 0 })

/**
 * Folds new events into the chat, and returns the prompts that finished. A request belongs to its own turn; a
 * helper agent's belongs to the turn that is running. One that arrives after its turn was counted (or belongs
 * to none, like a compaction between prompts) is carried into the next prompt, so no money is lost and no
 * prompt is counted twice. `isOver`: the chat closed, so whatever is left is counted now.
 */
export function fold(chat, events, isOver = false) {
  const c = { ...chat, turns: { ...chat.turns }, counted: [...chat.counted], prompts: [...chat.prompts], unknown: [...chat.unknown] }
  const rows = []
  const count = (id, endAt) => {
    const t = c.turns[id]
    delete c.turns[id]
    c.counted = [...c.counted, id].slice(-50)
    if (c.current === id) c.current = undefined
    const sum = plus(t, c.carry)
    c.carry = undefined
    const row = { turn: id, at: endAt, label: '', ticket: '', ...sum, activeMs: activeFor(t.startAt, endAt, c.lastEndAt), ...(t.model ? { model: t.model } : {}) }
    c.lastEndAt = endAt
    c.usd += row.usd
    rows.push(row)
  }
  /** Turns that ended, and those a crash or a restart left open once another began. */
  const settle = next => {
    for (const [id, t] of Object.entries(c.turns)) {
      if (!t.requests) { if (next !== undefined && id !== next) delete c.turns[id]; continue }
      if (t.endAt !== undefined) count(id, t.endAt)
      else if (next !== undefined && id !== next) count(id, t.lastAt)
    }
  }
  for (const e of events) {
    c.lastAt = Math.max(c.lastAt, e.at)
    if (e.t === 'start') {
      if (c.counted.includes(e.turn)) continue
      settle(e.turn)
      c.turns[e.turn] = { ...NOTHING, requests: 0, ...c.turns[e.turn], startAt: Math.min(e.at, c.turns[e.turn]?.startAt ?? e.at) }
      c.current = e.turn
    } else if (e.t === 'request') {
      const usd = costOf(e.model, e)
      if (usd === undefined && !c.unknown.includes(e.model)) c.unknown.push(e.model)
      const cost = { ...e, usd: usd ?? 0 }
      let id = e.agent ? c.current : e.turn
      const isMain = !e.agent && e.kind === 'sampling'
      // The first request of a turn whose start I haven't seen (yet).
      if (isMain && !c.turns[id] && !c.counted.includes(id)) {
        settle(id)
        c.turns[id] = { ...NOTHING, requests: 0, startAt: e.at }
        c.current = id
      }
      const t = id && c.turns[id]
      if (t) c.turns[id] = { ...t, ...plus(t, cost), requests: t.requests + 1, lastAt: e.at, ...(isMain ? { model: e.model } : {}) }
      else c.carry = plus(c.carry, cost)
      if (isMain) { c.size = e.input + e.cacheRead + e.cacheWrite; c.model = e.model }
    } else if (e.t === 'end') {
      const t = c.turns[e.turn]
      if (t) c.turns[e.turn] = { ...t, endAt: e.at }
    }
  }
  settle(isOver ? null : undefined)
  if (isOver && c.carry) {
    c.turns.rest = { ...NOTHING, requests: 1, startAt: c.lastAt, model: c.model }
    count('rest', c.lastAt)
  }
  return { chat: c, rows }
}

/**
 * The chat's task, from the branch its folder is on now. The branch is shared by every chat in the folder, so a
 * branch that moved while another chat was at work there may be that chat's doing: this one keeps its task and
 * says which one it left out (`held`), until the person says it's theirs.
 */
export function taskFor(chat, branch, owner, others, now) {
  const keep = { ticket: chat.ticket, held: chat.held }
  if (chat.branch === undefined || (chat.branch === branch && chat.held && chat.ticket === NO_TICKET)) {
    const r = ticketFor(branch, chat.session, owner, others, now)
    return { ticket: r.ticket, held: r.heldBy }
  }
  if (chat.branch === branch) return keep
  if (branch === chat.ticket) return { ticket: branch, held: undefined }
  const isShared = others.some(s => s.session !== chat.session && s.endedAt === undefined && s.lastAt >= (chat.lookedAt ?? 0))
  if (!isShared) return { ticket: branch, held: undefined }
  return { ticket: chat.ticket, held: branch === NO_TICKET ? undefined : branch }
}
