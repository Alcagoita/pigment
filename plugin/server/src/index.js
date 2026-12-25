// Pigment team server: one per project (or team). Keeps numbers only — ticket, session,
// person's display name, cost and token counts. Never prompts, answers or code.
//
// Every request needs `Authorization: Bearer <TEAM_KEY>` (a Worker secret).
//   POST /v1/prompt     {session, person, ticket, usd, input, output, cacheRead, cacheWrite, activeMs, model, tool?, testing?}
//                          tool: claude-code or codex, where the work was done; a client that doesn't say is Claude Code
//                          testing: true once the task had reached Testing; every total below also gives that part
//                          (testingUsd, testingPrompts)
//   POST /v1/heartbeat  {session, person, ticket, usd, model?, ended?}   ended: the session closed
//   GET  /v1/tasks      -> [{ticket, usd, prompts, firstAt, lastAt, activeMs, testingUsd, testingPrompts, models: {model: usd}, modelPrompts: {model: n}}]   (all tasks; the mod picks the sprint's)
//   GET  /v1/live       -> [{session, person, ticket, usd, lastAt, model}] open sessions seen in the last 12 hours
//   GET  /v1/days?from&to&tz -> [{day, ticket, model, person, usd, prompts, input, output, cacheRead, cacheWrite, activeMs}]
//                          what was spent between two moments (ms), by local day (tz: minutes ahead of UTC); for the reports
//   GET  /v1/people     -> [{person, ticket, model, usd, prompts, input, output, cacheRead, cacheWrite, activeMs}]
//                          per person, task and model, read only when a sprint summary is written

const OPEN_MS = 12 * 3_600_000
const MAX_ACTIVE_MS = 24 * 3_600_000
const MAX = { text: 80, usd: 10_000, tokens: 50_000_000 }

const json = (body, status = 200) => Response.json(body, { status })

// A database made before a column existed gets it on the first request; "duplicate column" means it's there.
const COLUMNS = [
  "ALTER TABLE prompts ADD COLUMN model TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE sessions ADD COLUMN model TEXT NOT NULL DEFAULT ''",
  'ALTER TABLE prompts ADD COLUMN testing INTEGER NOT NULL DEFAULT 0',
  "ALTER TABLE prompts ADD COLUMN tool TEXT NOT NULL DEFAULT 'claude-code'",
]
let isReady = false
async function ensureColumns(db) {
  if (isReady) return
  for (const sql of COLUMNS) { try { await db.prepare(sql).run() } catch { /* already there */ } }
  isReady = true
}

function sameKey(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || b.length === 0) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

const str = v => (typeof v === 'string' ? v.slice(0, MAX.text) : '')
const num = (v, max) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? v : 0)

export async function handle(request, env, now = Date.now()) {
  const url = new URL(request.url)
  const auth = request.headers.get('authorization') ?? ''
  if (!sameKey(auth.replace(/^Bearer /, ''), env.TEAM_KEY)) return json({ error: 'unauthorized' }, 401)
  await ensureColumns(env.DB)

  if (request.method === 'POST' && (url.pathname === '/v1/prompt' || url.pathname === '/v1/heartbeat')) {
    let b
    try { b = await request.json() } catch { return json({ error: 'bad json' }, 400) }
    const session = str(b.session)
    if (!session) return json({ error: 'session required' }, 400)
    const person = str(b.person) || 'someone'
    const ticket = str(b.ticket) || 'No ticket'
    const usd = num(b.usd, MAX.usd)
    const model = str(b.model) || null
    const at = now // the server's clock, so a wrong client clock can't reorder the sprint

    if (url.pathname === '/v1/prompt') {
      await env.DB.prepare(
        'INSERT INTO prompts (at, session, person, ticket, usd, input, output, cache_read, cache_write, active_ms, model, testing, tool) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)'
      ).bind(at, session, person, ticket, usd, num(b.input, MAX.tokens), num(b.output, MAX.tokens),
        num(b.cacheRead, MAX.tokens), num(b.cacheWrite, MAX.tokens), num(b.activeMs, MAX_ACTIVE_MS), model ?? '', b.testing === true ? 1 : 0, b.tool === 'codex' ? 'codex' : 'claude-code').run()
    }
    // The session row: its running cost (heartbeat) or its total after a prompt.
    const isBeat = url.pathname === '/v1/heartbeat'
    const sessionUsd = isBeat ? usd : null
    const endedAt = isBeat && b.ended === true ? at : null
    // A closing session keeps its last activity time; anything else is activity, and reopens it
    // (a session restarted to load an update carries on under the same id).
    await env.DB.prepare(
      `INSERT INTO sessions (session, person, ticket, usd, last_at, ended_at, model) VALUES (?1,?2,?3,COALESCE(?4,0),?5,?6,COALESCE(?7,''))
       ON CONFLICT(session) DO UPDATE SET person=?2, ticket=?3, usd=COALESCE(?4, usd),
         last_at=CASE WHEN ?6 IS NULL THEN ?5 ELSE last_at END, ended_at=?6, model=COALESCE(?7, model)`
    ).bind(session, person, ticket, sessionUsd, at, endedAt, model).run()
    return new Response(null, { status: 204 })
  }

  if (request.method === 'GET' && url.pathname === '/v1/tasks') {
    const { results } = await env.DB.prepare(
      'SELECT ticket, SUM(usd) AS usd, COUNT(*) AS prompts, MIN(at) AS firstAt, MAX(at) AS lastAt, SUM(active_ms) AS activeMs, SUM(CASE WHEN testing = 1 THEN usd ELSE 0 END) AS testingUsd, SUM(testing) AS testingPrompts FROM prompts GROUP BY ticket'
    ).all()
    const byModel = await env.DB.prepare(
      "SELECT ticket, model, SUM(usd) AS usd, COUNT(*) AS prompts FROM prompts WHERE model <> '' GROUP BY ticket, model"
    ).all()
    const models = new Map(), counts = new Map()
    for (const r of byModel.results) {
      models.set(r.ticket, { ...models.get(r.ticket), [r.model]: r.usd })
      counts.set(r.ticket, { ...counts.get(r.ticket), [r.model]: r.prompts })
    }
    return json(results.map(t => ({ ...t, models: models.get(t.ticket) ?? {}, modelPrompts: counts.get(t.ticket) ?? {} })))
  }

  if (request.method === 'GET' && url.pathname === '/v1/days') {
    const at = k => { const v = Number(url.searchParams.get(k)); return Number.isFinite(v) ? Math.trunc(v) : NaN }
    const from = at('from'), to = at('to'), tz = at('tz')
    if (!(from >= 0) || !(to > from) || !(Math.abs(tz) <= 14 * 60)) return json({ error: 'from, to and tz are needed' }, 400)
    const { results } = await env.DB.prepare(
      `SELECT date((at + ?3) / 1000, 'unixepoch') AS day, ticket, model, person, SUM(usd) AS usd, COUNT(*) AS prompts,
         SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite, SUM(active_ms) AS activeMs,
         SUM(CASE WHEN testing = 1 THEN usd ELSE 0 END) AS testingUsd, SUM(testing) AS testingPrompts
       FROM prompts WHERE at >= ?1 AND at < ?2 GROUP BY day, ticket, model, person ORDER BY day`
    ).bind(from, to, tz * 60_000).all()
    return json(results)
  }

  if (request.method === 'GET' && url.pathname === '/v1/people') {
    const { results } = await env.DB.prepare(
      `SELECT person, ticket, model, SUM(usd) AS usd, COUNT(*) AS prompts, SUM(input) AS input, SUM(output) AS output,
         SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite, SUM(active_ms) AS activeMs,
         SUM(CASE WHEN testing = 1 THEN usd ELSE 0 END) AS testingUsd, SUM(testing) AS testingPrompts
       FROM prompts GROUP BY person, ticket, model`
    ).all()
    return json(results)
  }

  if (request.method === 'GET' && url.pathname === '/v1/live') {
    const { results } = await env.DB.prepare(
      'SELECT session, person, ticket, usd, last_at AS lastAt, model FROM sessions WHERE ended_at IS NULL AND last_at > ?1 ORDER BY last_at DESC'
    ).bind(now - OPEN_MS).all()
    return json(results)
  }

  return json({ error: 'not found' }, 404)
}

export default { fetch: (request, env) => handle(request, env) }
