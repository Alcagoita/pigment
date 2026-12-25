// "Your work" for one chat, as the panel draws it: words and figures, already worked out.
import { CONFIG_FILE, climbRatio, fromLines, HANDOFF_NOTE, modelName, modelsText, NO_TICKET, paneTitle, resumePrompt, tokens, usd } from '../core/lib.ts'
import { LONG_ABOVE, priceOf } from './count.mjs'
import { connection, getTeam, loadProject, localLines, readChat, setupState, totalOf } from './store.mjs'

const prompts = n => `${n} ${n === 1 ? 'prompt' : 'prompts'}`
const team = new Map()

/** The team's total for a task, from every tool and person: asked again only when this project sent something, or after five minutes. */
async function teamTask(to, ticket, sentAt, now) {
  const had = team.get(to.server)
  if (!had || had.sentAt !== sentAt || now - had.at > 5 * 60_000) {
    try { team.set(to.server, { at: now, sentAt, tasks: await getTeam(to, '/v1/tasks', 2500) }) } catch { return undefined }
  }
  return team.get(to.server).tasks.find(t => t.ticket === ticket) ?? { usd: 0, prompts: 0 }
}

const add = (t, u, n, model) => ({
  ...t, usd: t.usd + u, prompts: t.prompts + n,
  models: model ? { ...t.models, [model]: (t.models?.[model] ?? 0) + u } : t.models,
})

export async function viewFor(session, now = Date.now()) {
  const chat = readChat(session)
  if (!chat?.root) return { isCounted: false }
  const place = { root: chat.root, folder: chat.folder }
  const project = loadProject(place.root)
  const to = connection(place)

  const running = chat.current ? chat.turns[chat.current] : undefined
  const last = running?.requests ? running : chat.prompts.at(-1)
  const all = totalOf(chat)

  // The task: this project's files, or the team's total, with what hasn't got there yet; before a choice, this computer's.
  let task
  let where = 'this computer'
  if (to.status === 'local') task = fromLines([...localLines(place.root), ...project.waiting]).tasks.find(t => t.ticket === chat.ticket)
  else if (to.status === 'cloud') {
    const sent = Object.values(project.ledger.tasks).reduce((n, t) => n + t.prompts, 0) - project.waiting.length
    task = await teamTask(to, chat.ticket, sent, now)
    if (task) {
      where = 'the team'
      for (const l of project.waiting) if (l.ticket === chat.ticket) task = add(task, l.usd, 1, l.model)
    }
  }
  task ??= project.ledger.tasks[chat.ticket] ?? { usd: 0, prompts: 0 }
  const uncounted = all - chat.usd + chat.fresh.reduce((n, r) => n + r.usd, 0)
  if (uncounted > 0) task = add(task, uncounted, chat.fresh.length + (running?.requests ? 1 : 0), chat.model)

  const hasTicket = chat.ticket !== NO_TICKET
  const size = chat.size ?? 0
  const price = priceOf(chat.model)
  const isLong = !!price?.long && size > LONG_ABOVE
  const climb = Math.round(climbRatio(chat.prompts))
  const count = chat.prompts.length + (running?.requests ? 1 : 0)
  const part = (n, v) => `${prompts(n)} · ${usd(Math.max(0, v))}`

  return {
    isCounted: true, place,
    title: paneTitle('developer', chat.root),
    prompt: last ? {
      usd: usd(last.usd), isRunning: last === running,
      note: [last.model ? modelName(last.model) : '', `${tokens(last.output)} written · ${tokens(last.cacheRead)} read from memory`].filter(Boolean).join(' · '),
    } : null,
    task: {
      label: `This task · ${chat.ticket}`, usd: usd(task.usd),
      note: hasTicket ? [modelsText(task.models), prompts(task.prompts), where === 'the team' ? 'everyone on it' : ''].filter(Boolean).join(' · ')
        : chat.held ? '' : "This branch isn't named after a ticket, so I'm keeping it apart.",
      parts: hasTicket && task.testingPrompts
        ? [['To build it', part(task.prompts - task.testingPrompts, task.usd - (task.testingUsd ?? 0))], ['In Testing', part(task.testingPrompts, task.testingUsd ?? 0)]] : [],
    },
    held: chat.held ? { ticket: chat.held, isKeeping: hasTicket } : null,
    chat: {
      usd: usd(all), prompts: prompts(count),
      size: !size ? '' : price?.long && !isLong ? `${tokens(size)} tokens, ${Math.round((size / LONG_ABOVE) * 100)}% of the way to the higher price` : `${tokens(size)} tokens in the conversation`,
      share: price?.long && size ? Math.min(1, size / LONG_ABOVE) : null,
      longAbove: tokens(LONG_ABOVE),
      isLong, climb: climb >= 2 ? climb : 0,
    },
    earlier: [...chat.prompts].reverse().slice(0, 50).map((p, i) => ({ n: chat.prompts.length - i, at: p.at, usd: usd(p.usd), ticket: p.ticket === chat.ticket ? '' : p.ticket })),
    unknown: chat.unknown.map(modelName),
    storage: to.status, setup: setupState(place.root), host: to.server.replace(/^https?:\/\//, ''), waiting: project.waiting.length, config: CONFIG_FILE,
  }
}

/** What "Optimize now" asks the chat to do: the same note the Claude Code side writes, saved where a new chat can read it. */
export function handoffRequest(root, now) {
  const file = `${root}/.pigment/handoffs/${new Date(now).toISOString().slice(0, 16).replace(/[:T]/g, '-')}.md`
  return `I pressed Optimize now in Pigment. Write a handoff so this chat can be resumed in a new one with nothing lost. The new chat starts with only this note.
Save it in ${file}, don't commit it, and do nothing else.
${HANDOFF_NOTE}
When it's saved, answer with only this line, for me to paste in a new chat:
${resumePrompt(file)}`
}
