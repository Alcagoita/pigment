// The two views for one chat, as the panel draws them: words and figures, already worked out. "Your work" is the
// chat, its task and its prompts; "The sprint" is everyone's, for whoever runs it.
import {
  ago, climbRatio, duration, fillPercent, fillText, fromLines, hoursText, inDevelopment, lookText, modelLines, modelName, modelsText, NO_TICKET,
  paneTitle, signalsFor, silentNote, teamNow, timeFor, tokens, usd,
} from '../core/lib.ts'
import { promptTitles, windowOf } from './app.mjs'
import { LONG_ABOVE, priceOf } from './count.mjs'
import { hasJira, missingFor, offerFor, sprintFor } from './desk.mjs'
import { chatPrefs, connection, FIELDS, getTeam, isCounted, jiraToken, loadProject, localLines, readChat, settings, setupState, totalOf, values } from './store.mjs'

const prompts = n => `${n} ${n === 1 ? 'prompt' : 'prompts'}`
const some = xs => xs.filter(Boolean)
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

const titles = new Map()
/** The prompts' own words, read from Codex's history while the panel is open; asked again only when there is a new one. */
async function titlesFor(chat) {
  const latest = chat.prompts.at(-1)?.turn
  if (!latest) return new Map()
  const had = titles.get(chat.session)
  if (had?.latest === latest) return had.words
  const words = await promptTitles(chat.session).catch(() => new Map())
  titles.set(chat.session, { latest, words })
  return words
}

export const roleFor = (root, session) => chatPrefs(root, session).view ?? (settings().role === 'manager' ? 'manager' : 'developer')
const formNow = () => ({ ...Object.fromEntries(FIELDS.map(k => [k, settings()[k] ?? ''])), role: settings().role ?? 'developer', hasToken: jiraToken() !== '' })

/** `tell`: news of something that happened by itself, like a sprint that ended. */
export async function viewFor(session, tell = () => {}, now = Date.now()) {
  const chat = readChat(session)
  if (!chat?.root) return { isCounted: false, settings: formNow() }
  const place = { root: chat.root, folder: chat.folder }
  if (!isCounted(place.root)) return { isCounted: false, outside: settings().projectFolder, settings: formNow() }
  const project = loadProject(place.root)
  const to = connection(place)
  const role = roleFor(place.root, session)

  const running = chat.current ? chat.turns[chat.current] : undefined
  const v = {
    isCounted: true, place, role, storage: to.status, waiting: project.waiting.length, setup: setupState(place.root), settings: formNow(),
    title: paneTitle(role, chat.root),
    chat: chatNow(chat, running),
    ...(to.config?.storage === 'folder' ? { folder: to.shared?.path ?? '' } : {}),
    unknown: chat.unknown.map(modelName),
  }
  if (role === 'manager') {
    const s = sprintFor(place, chat, tell)
    if (!s.sprint) await Promise.race([s.running, new Promise(ok => setTimeout(ok, 15_000).unref())])
    v.sprint = s.sprint ? sprintNow(s.sprint, chat.person, now) : null
    v.title = paneTitle('manager', chat.root, s.sprint?.name)
    v.hasJira = s.sprint?.source === 'jira' || hasJira(place, chat)
    v.hasKey = to.status === 'cloud'
    v.cards = await cardsFor(place, chat, { to, role, waiting: v.waiting, summary: s.summary })
  } else {
    Object.assign(v, await workNow(chat, running, { place, project, to, now }))
    v.cards = await cardsFor(place, chat, { to, role, waiting: v.waiting })
  }
  return v
}

// ── This chat, in both views ──────────────────────────────────────

function chatNow(chat, running) {
  const all = totalOf(chat)
  const count = chat.prompts.length + (running?.requests ? 1 : 0)
  const size = chat.size ?? 0
  const room = windowOf(chat.model)
  const full = room && size ? fillPercent({ percent: (size / room) * 100 }, undefined) : undefined
  const signals = signalsFor({ contextPercent: full, prompts: chat.prompts })
  const { snoozedAt, handoff } = chatPrefs(chat.root, chat.session)
  // "Not now" holds until the conversation has grown ten points more.
  const isLong = signals.includes('long') && (snoozedAt === undefined || full >= snoozedAt + 10)
  const climb = signals.includes('climbing') ? Math.round(climbRatio(chat.prompts)) : 0
  return {
    usd: usd(all), full,
    fill: full !== undefined ? fillText(full, undefined) : size ? `${tokens(size)} tokens in the conversation` : '',
    prompts: prompts(count),
    warnings: some([
      isLong && 'This conversation has grown long. From here, answers can get less sharp.',
      priceOf(chat.model)?.long && size > LONG_ABOVE && `It's past ${tokens(LONG_ABOVE)} tokens too, so each request costs up to twice as much.`,
    ]),
    canSnooze: isLong,
    climb: climb >= 2 ? `Each prompt now costs about ${climb} times what it did at the start.` : '',
    handoff: handoff ?? '',
  }
}

// ── Your work ─────────────────────────────────────────────────────

async function workNow(chat, running, { place, project, to, now }) {
  const last = running?.requests ? running : chat.prompts.at(-1)
  // The task: this project's files, or the team's total, with what hasn't got there yet; before a choice, this computer's.
  let task
  let where = 'this computer'
  if (to.status === 'local' || to.status === 'folder') {
    try {
      task = fromLines([...localLines(place.root, to), ...project.waiting]).tasks.find(t => t.ticket === chat.ticket)
      if (task && to.status === 'folder') where = 'the team'
    } catch { /* the shared folder can't be read just now: this computer's own count */ }
  }
  else if (to.status === 'cloud') {
    const sent = Object.values(project.ledger.tasks).reduce((n, t) => n + t.prompts, 0) - project.waiting.length
    task = await teamTask(to, chat.ticket, sent, now)
    if (task) {
      where = 'the team'
      for (const l of project.waiting) if (l.ticket === chat.ticket) task = add(task, l.usd, 1, l.model)
    }
  }
  task ??= project.ledger.tasks[chat.ticket] ?? { usd: 0, prompts: 0 }
  const uncounted = totalOf(chat) - chat.usd + chat.fresh.reduce((n, r) => n + r.usd, 0)
  if (uncounted > 0) task = add(task, uncounted, chat.fresh.length + (running?.requests ? 1 : 0), chat.model)

  const hasTicket = chat.ticket !== NO_TICKET
  const part = (n, v) => `${prompts(n)} · ${usd(Math.max(0, v))}`
  const words = await titlesFor(chat)
  return {
    prompt: last ? {
      usd: usd(last.usd), isRunning: last === running,
      note: some([last.model ? modelName(last.model) : '', `${tokens(last.output)} written · ${tokens(last.cacheRead)} read from memory`]).join(' · '),
    } : null,
    task: {
      label: `This task · ${chat.ticket}`, usd: usd(task.usd),
      note: hasTicket ? some([modelsText(task.models), prompts(task.prompts), where === 'the team' ? 'everyone on it' : '']).join(' · ')
        : chat.held ? '' : "This branch isn't named after a ticket, so I'm keeping it apart.",
      parts: hasTicket && task.testingPrompts
        ? [['To build it', part(task.prompts - task.testingPrompts, task.usd - (task.testingUsd ?? 0))], ['In Testing', part(task.testingPrompts, task.testingUsd ?? 0)]] : [],
    },
    held: chat.held ? { ticket: chat.held, isKeeping: hasTicket } : null,
    earlier: [...chat.prompts].reverse().slice(0, 50).map((p, i) => ({
      n: chat.prompts.length - i, at: p.at, usd: usd(p.usd), ticket: p.ticket === chat.ticket ? '' : p.ticket, words: words.get(p.turn) ?? '',
    })),
  }
}

// ── The sprint ────────────────────────────────────────────────────

function sprintNow(s, person, now) {
  const isMe = p => p === 'me' || p === person
  const doing = inDevelopment(s.tasks, now, s.source === 'jira')
  // With an estimate, the bar is the time against it; without, against the longest task here.
  const longest = Math.max(1, ...doing.map(t => timeFor(t, now)?.elapsedMs ?? 0))
  const n = s.live.length
  return {
    name: s.name ?? '',
    label: s.name ? `${s.name} so far` : 'The last two weeks', usd: usd(s.total), models: modelLines(s.tasks),
    team: teamNow(s.live).map(d => ({ who: isMe(d.person) ? 'You' : d.person, tickets: d.tickets.join(' · '), model: d.model ? modelName(d.model) : '' })),
    silent: s.source === 'jira' ? silentNote(s.tasks, now) : null,
    look: lookText(s.tasks, now),
    quiet: (s.quiet ?? []).map(q => `${isMe(q.person) ? 'Your' : `${q.person}'s`} session on ${q.ticket} has been quiet for ${duration(now - q.lastAt)}.`),
    doing: doing.map(t => {
      const time = timeFor(t, now)
      return { ticket: t.ticket, text: hoursText(t, now) || 'not started', note: t.summary ?? '', share: time ? Math.min(1, time.elapsedMs / (t.estimateMs || longest)) : 0, isLook: !!time?.look }
    }),
    tasks: s.tasks.map(t => ({ ticket: t.ticket, usd: usd(t.usd), note: modelsText(t.models) })),
    liveTitle: `${n} ${n === 1 ? 'session' : 'sessions'} working now`,
    live: s.live.map(l => ({ ticket: l.ticket, usd: usd(l.usd), note: some([isMe(l.person) ? 'You' : l.person, l.model ? modelName(l.model) : '', ago(now - l.lastAt)]).join(' · ') })),
    foot: `${s.tasks.length} ${s.tasks.length === 1 ? 'task' : 'tasks'}, counted ${s.where}.${s.note ? ` ${s.note}` : ''}`,
  }
}

// ── Cards: what needs the person's word ───────────────────────────

const button = (label, press, more) => ({ label, press, ...more })
const main = { isMain: true }
const folderPath = { label: 'Or paste its path', placeholder: '/Users/ana/OneDrive/Team', submit: 'Use it', press: 'folder' }
/** A card put away stays away until what it is about changes. */
export const hiddenKey = to => `cardHidden:${to.server}:${to.status}${to.hasOldKey ? ':old' : ''}${to.shared ? ':found' : ''}`

async function cardsFor(place, chat, { to, role, waiting, summary }) {
  const { root } = place
  const kept = values(root)
  const setup = setupState(root)
  const cards = []
  const host = to.server.replace(/^https?:\/\//, '')
  const card = (id, title, lines, buttons = [], more = {}) => cards.push({ id, title, lines: some(lines), buttons, ...more })
  const later = button('Not now', 'card-later')

  // A server someone else had already set up: its key isn't here yet, so the card that asks for it comes instead.
  const isJoined = setup?.is === 'done' && to.status === 'cloud-needs-key'
  if (setup && setup.kind !== 'update' && !isJoined) {
    if (setup.is === 'busy') card('cloud-busy', 'Setting up your team server…', ["If a browser window opened, log in to Cloudflare there, or create a free account. I'll carry on by myself; it takes a minute or two."])
    else if (setup.is === 'failed') card('cloud-failed', "I couldn't finish setting up the server", [setup.why, 'Nothing is lost: I keep counting here. Trying again carries on from where it stopped.'], [button('Try again', 'cloud', main), button('Back', 'cloud-close')])
    else {
      card('cloud-done', 'Your team server is ready', [
        "Next, the project's Pigment files go into the repository, so everyone who opens it is offered Pigment and finds this server, in Codex and in Claude Code. The sprint view will remind you until they're there.",
        'The team key is saved on this computer, in ~/.pigment/keys/, and nobody else has it. Give it to each developer privately, in a password manager or a direct message.',
      ], [button('Got it', 'cloud-close')])
    }
  } else if (kept[hiddenKey(to)]) { /* put away */ } else if (to.status === 'unchosen') {
    card('ask-local', 'Where should I keep the numbers?', ["On this computer, they stay in a file in this project and nothing leaves your machine. In a shared folder or in your cloud, they're safe if this computer goes, and a team sees the sprint together."],
      [button('Just on this computer', 'local'), button('In a shared folder', '', { turnTo: 'ask-folder' }), button('In my cloud', '', { ...main, turnTo: 'ask-cloud' }), later])
    card('ask-folder', 'Keep the numbers in a shared folder?', ["Choose a folder your team already shares: OneDrive, Google Drive, Dropbox or a network drive. I'll make one for this project inside it. No server, no account, no key.", "Whoever can open the folder can read the numbers, with each person's name."],
      [button('Choose the folder', 'folder', main), button('Back', '', { turnTo: 'ask-local' })], { isBehind: true, input: folderPath })
    card('ask-cloud', 'Keep the numbers in your cloud?', ["I'll set up a free team server on your Cloudflare account. A browser window opens: log in, or create a free account. That's all you do.", 'Until then I keep counting here. Nothing is lost.'],
      [button('Set it up', 'cloud', main), button('Back', '', { turnTo: 'ask-local' })], { isBehind: true })
  } else if (to.status === 'folder-needs-path') {
    const at = to.shared?.path
    card('find-folder', at ? "I can't find the shared folder" : "Where is your team's shared folder?", [
      at ? `It was in ${at}. If that's OneDrive, Google Drive, Dropbox or a network drive, check that it's running and signed in.`
        : `This project keeps its numbers in a folder the team shares. Choose it on this computer: it has ${to.config.folder} inside.`,
      `I'm counting here meanwhile${waiting ? ` (${waiting} waiting)` : ''} and will add it all once ${at ? "it's back" : "you've chosen it"}.`,
    ], [button(at ? 'Choose it again' : 'Choose the folder', 'folder', main), later], { input: folderPath })
  } else if (to.status === 'cloud-needs-key' && to.hasOldKey) {
    card('old-key', "Is this your team's server?", [
      `This project sends its numbers to ${host}. I have a team key on this computer, but it was saved before I noted which server a key is for, and I only send it where you say.`,
      "If you don't know that address, press Not now and ask whoever set up the project. I keep counting here meanwhile.",
    ], [button('Yes, connect', 'key-trust', main), later])
  } else if (to.status === 'cloud-needs-key') {
    const how = "Copy the key, then press the button. I read it from your clipboard, so it never goes through this chat, and it stays on this computer."
    if (role === 'manager') card('ask-key', 'Connect to the team server', [`The team key is the password your team's numbers are kept under on ${host}. The sprint view needs it to show everyone's work.`, `I looked for it on this computer and didn't find it, so the server was probably set up somewhere else. ${how}`, `Until then I show this computer's numbers${waiting ? `, and ${waiting} of yours are waiting to be sent` : ''}.`], [button('Use the key I copied', 'key', main), later])
    else card('ask-key', 'Developer setup', [`This project keeps its numbers on the team server (${host}). To join, you need the team key from whoever set up the project. ${how}`, `I'm counting here meanwhile${waiting ? ` (${waiting} waiting)` : ''} and will send it all once you're connected.`], [button('Use the key I copied', 'key', main), later])
  }

  if (setup?.kind === 'update') {
    if (setup.is === 'busy') card('server-busy', 'Updating your team server…', ["If a browser window opened, log in to Cloudflare there. I'll carry on by myself."])
    else if (setup.is === 'done') card('server-done', 'Your team server is up to date', ['The reports work again. Nothing was lost.'], [button('Got it', 'server-done')])
    else card('server-failed', "I couldn't update the server", [setup.why, 'Nothing is lost: counting carries on. Trying again carries on from where it stopped.'], [button('Try again', 'server-update', main), button('Not now', 'server-later')])
  } else if (kept.serverCard === 'old' && to.status === 'cloud') {
    card('server-old', 'Your team server needs an update', [
      'The reports need the newer server. Updating takes a minute or two and keeps every number and the team key. A browser window may open: log in to the Cloudflare account the server is on.',
      "Only someone with that account can update it. If that isn't you, press Not now and ask them.",
    ], [button('Update the server', 'server-update', main), button('Not now', 'server-later')])
  }

  if (role === 'manager' && !setup) {
    const missing = await missingFor(place, chat)
    if (missing.length && kept.teamClosed !== missing.join('\n')) {
      const one = missing.length === 1
      card('team-files', "Your team can't use Pigment yet", [
        `${missing.join(', ')} ${one ? "isn't" : "aren't"} in the repository as ${one ? 'it is' : 'they are'} here. Until ${one ? 'it is' : 'they are'}, nobody else who opens this project is offered Pigment or finds where the numbers are kept.`,
        `Codex can commit ${one ? 'it' : 'them'} the way this project does things. Copy the request and paste it in the chat.`,
      ], [button('Copy the request', 'team-copy', main), button('Not now', 'team-later')])
    }
  }

  const offer = offerFor(place, chat)
  if (offer) card('log-time', `${offer.ticket} is in ${offer.status}`, [`Log the ${duration(offer.ms)} you worked on it in Jira?`, 'Worked time is time in chats; pauses over 15 minutes are left out.'], [button('Log it in Jira', 'log', { ...main, busy: 'Logging…' }), button('Not now', 'log-later')], { isAmber: true })

  if (summary) {
    card('summary', `${summary.name} ${summary.hasEnded ? 'has ended' : 'so far'}`, [`${usd(summary.usd)} · ${prompts(summary.prompts)} · ${duration(summary.activeMs)} worked`, `Saved to ${summary.path}`],
      some([summary.page && button('Open the report', 'summary-open', main), button('Copy the summary', 'summary-copy'), button('Close', 'summary-close')]), { isInSprint: true })
  }
  return cards
}
