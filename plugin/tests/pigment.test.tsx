import { expect, mock, test } from 'claude-code/testing'

import { modelLines, fromLines, activeFor, addPrompt, climbRatio, openSprintFrom, projectFrom, timeSpentText, duration, isLogStatus, jiraStarted, logOfferMs, summaryMarkdown, modelName, modelsText, paneTitle, viewFrom, personName, mayMoveBranch, claimsBranch, ticketFor, HOLD_MS, peopleFrom, peopleCost, worklogSeconds, emptyLedger, inDevelopment, isInside, liveFrom, lookText, NO_TICKET, signalsFor, sprintIssue, sprintRows, ticketFrom, timeFor, timeText, quietFrom, openQuiet, teamNow, silentTasks, silentText, silentNote, workingMs, SILENT_MS, resumePrompt } from '../core/lib'
import { pickFolder } from '../core/system'
import { issuesFrom, jiraServerFrom, mcpJson } from '../core/jira'
import { REMINDER_COMMAND, shareRequest, withPigment } from '../core/team'
import { promptTitle } from '../hooks/claude'
import { figureCells, figureSvg } from '../core/figures'
import { comparable, costsFrom, daysFrom, evolutionReport, fillPage, monthFrom, monthReport, monthSpan, peopleReport, pickSprint, reportAsk, sprintReport, sprintSpan, sprintsFrom } from '../core/report'
import type { DayRow, SprintInfo } from '../core/report'
import type { Ledger, PromptCost } from '../types'

const pane = (title: string) => ({
  plugin: 'pigment',
  component: 'Pane',
  requestId: 'pigment',
  props: { title, isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
}) as const

const row = (ticket: string, usd: number, at = 1): PromptCost => ({
  at, label: 'x', ticket, usd, input: 100, output: 50, cacheRead: 5_000, cacheWrite: 0, activeMs: 60_000,
})

test('a branch names its ticket', () => {
  expect(ticketFrom('KAN-55-invite-link\n')).toBe('KAN-55')
  expect(ticketFrom('feature/KAN-88-share')).toBe('KAN-88')
  expect(ticketFrom('12-invite')).toBe('#12')
  expect(ticketFrom('develop')).toBe(NO_TICKET)
  expect(ticketFrom('release/1.2.0')).toBe(NO_TICKET)
  expect(isInside('/w/app/x', '/w/app')).toBe(true)
  expect(isInside('/w/apple', '/w/app')).toBe(false)
})

test('task totals add up across sessions; the sprint lists its tickets', () => {
  let l = emptyLedger()
  l = addPrompt(l, row('KAN-55', 4, 10), 's1', 'Ana', 4)
  l = addPrompt(l, row('KAN-55', 6, 20), 's2', 'Ana', 6)
  l = addPrompt(l, row('KAN-88', 33, 30), 's3', 'Rui', 33)
  l = addPrompt(l, row(NO_TICKET, 2, 40), 's3', 'Rui', 35)
  expect(l.tasks['KAN-55']?.usd).toBe(10)
  const rows = sprintRows(Object.values(l.tasks), [{ key: 'KAN-55', summary: 'Invite link' }, { key: 'KAN-88' }, { key: 'KAN-90' }], 50)
  expect(rows.map(r => [r.ticket, r.usd])).toEqual([['KAN-88', 33], ['KAN-55', 10], [NO_TICKET, 2], ['KAN-90', 0]])
  expect(liveFrom(Object.values(l.sessions), 40 + 11 * 60_000)).toEqual([])
  expect(signalsFor({ contextPercent: 70, prompts: [] })).toEqual(['long'])
})

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TestOn = Parameters<Extract<Parameters<typeof test>[1], (...args: any[]) => any>>[1]

function engine(on: TestOn, branch: string | { name: string }, cost: { usd: number; percent: number }, files = new Map<string, string>(), posts: string[] = [], opts: { now?: number; fetch?: (url: string, body?: string) => unknown; runs?: { argv: string[]; stdin?: string }[]; run?: (argv: string[], stdin?: string) => { exitCode: number; stdout?: string } | undefined; setup?: (argv: string[]) => { exitCode: number; stderr?: string }; isWindows?: boolean; git?: Record<string, { exitCode?: number; stdout: string }>; context?: { tokens: number; window: number; compactAt?: number }; ownClock?: boolean; turns?: number; mcp?: { server: string; call: (tool: string, args: Record<string, unknown>) => unknown } } = {}) {
  const store = new Map<string, unknown>()
  const env: Record<string, string> = opts.isWindows ? { OS: 'Windows_NT', USERPROFILE: 'C:\\Users\\t', HOME: '/c/other' } : { HOME: '/home/t' }
  on('env.get', (_, e) => ({ value: env[(e as unknown as { name: string }).name] }))
  // The pretend disk's names have / on every system: on Windows the engine asks for D:\work\app.
  const at = (e: unknown) => (e as { path: string }).path.replaceAll('\\', '/').replace(/^[A-Z]:(?=\/(work|home|drive)\b)/i, '')
  on('fs.stat', (_, e) => {
    const p = at(e).replace(/\/$/, '')
    const isDir = [...files.keys()].some(k => k.startsWith(p + '/'))
    if (!files.has(p) && !isDir) throw new Error('fs.stat failed: ENOENT')
    return { value: { kind: isDir ? 'dir' : 'file', size: 1, mtimeMs: 0, isLink: false } } as never
  })
  on('fs.exists', (_, e) => { const p = at(e); return { value: files.has(p) || [...files.keys()].some(k => k.startsWith(p + '/')) } })
  on('fs.read', (_, e) => { const p = at(e); return { value: files.get(p) ?? (/\/report\/(sprint|people|evolution)\.html$/.test(p) ? 'PAGE /*BRAND*/ /*DATA*/' : p.endsWith('/report/brand.css') ? 'LOOK' : '') } })
  on('fs.write', (_, e) => { const a = e as unknown as { path: string; text: string }; files.set(at(e), a.text); return { value: undefined } })
  on('fs.list', (_, e) => {
    const dir = at(e) + '/'
    const names = [...files.keys()].filter(k => k.startsWith(dir) && !k.slice(dir.length).includes('/')).map(k => k.slice(dir.length))
    return { value: names.map(name => ({ name, kind: 'file' as const, size: 1, mtimeMs: 0, isLink: false })) }
  })
  on('http.fetch', (_, e) => {
    const a = e as unknown as { url: string; init?: { body?: string } }
    if (opts.fetch && opts.fetch(a.url, a.init?.body) === 404) return { value: { status: 404, ok: false, headers: {}, text: '' } }
    if (opts.fetch) { posts.push(a.url + ' ' + (a.init?.body ?? '')); return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(opts.fetch(a.url, a.init?.body)) } } }
    posts.push(a.url + ' ' + (a.init?.body ?? ''))
    return { value: { status: 204, ok: true, headers: {}, text: '' } }
  })
  on('command.register', () => ({ value: { command: 'pigment' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.root', () => ({ value: '/work/app' }))
  on('session.id', () => ({ value: 'sess-1' }))
  on('session.turns', () => ({ value: opts.turns ?? 0 }))
  on('session.usage', () => ({ value: { startedAt: 0, rateLimits: [], context: {
    window: opts.context?.window ?? 200_000,
    percent: opts.context ? Math.round((opts.context.tokens / opts.context.window) * 100) : cost.percent,
    ...(opts.context ? { tokens: opts.context.tokens } : {}),
    ...(opts.mcp || opts.context ? { breakdown: {
      mcpTools: opts.mcp ? [{ name: `mcp__x__searchJiraIssuesUsingJql`, serverName: opts.mcp.server, tokens: 0, isLoaded: false }] : [],
      isAutoCompactEnabled: opts.context?.compactAt !== undefined,
      ...(opts.context?.compactAt ? { autoCompactThreshold: opts.context.compactAt } : {}),
    } as never } : {}) }, cost: { usd: cost.usd } } }))
  if (opts.mcp) {
    const m = opts.mcp
    on('mcp.call', (_, e) => {
      const a = e as unknown as { server: string; tool: string; args: Record<string, unknown> }
      posts.push(`mcp ${a.server} ${a.tool} ${JSON.stringify(a.args)}`)
      const out = m.call(a.tool, a.args ?? {})
      return { value: { isError: out === undefined, content: [{ type: 'text', text: JSON.stringify(out ?? 'refused') }] } }
    })
  }
  if (!opts.ownClock) on('clock.now', () => ({ value: opts.now ?? 1_000_000 }))
  if (!opts.ownClock) on('clock.every', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    const a = e as unknown as { argv: string[]; init?: { stdin?: string } }
    const own = opts.run?.(a.argv, a.init?.stdin)
    if (own) return { value: { exitCode: own.exitCode, stdout: own.stdout ?? '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    if (a.argv[0] === 'node' && a.argv[1] !== '--version' && opts.setup) {
      const r = opts.setup(a.argv)
      return { value: { exitCode: r.exitCode, stdout: '', stderr: r.stderr ?? '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (a.argv[0] === 'sh') {
      opts.runs?.push({ argv: a.argv, stdin: a.init?.stdin })
      if (a.argv[2]!.startsWith('umask 077;')) files.set(a.argv.at(-1)!, a.init?.stdin ?? '')
    }
    if (a.argv[0] === 'git' && a.argv[1] !== 'branch') {
      const g = opts.git?.[a.argv[1] ?? '']
      return { value: { exitCode: g ? g.exitCode ?? 0 : 1, stdout: g?.stdout ?? '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    return { value: { exitCode: 0, stdout: (typeof branch === 'string' ? branch : branch.name) + '\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('store.get', (_, e) => ({ value: store.get((e as unknown as { key: string }).key) }))
  on('store.set', (_, e) => { const a = e as unknown as { key: string; value: unknown }; store.set(a.key, a.value); return { value: undefined } })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  return store
}

const finish = { reason: 'answer', answer: 'Done.', durationMs: 5, isInterrupted: false, turnId: 't1',
  usage: { input_tokens: 1_000, output_tokens: 400, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 2_000, model: 'claude-opus-5-5' } } as never

test('Your work: this prompt, this task and this session', async ($, on) => {
  const cost = { usd: 0.5, percent: 30 }
  engine(on, 'KAN-55-invite-link', cost)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'Add the invite link' } as never)
  cost.usd = 0.62
  await $.turn.complete(finish)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...pane('Pigment · Your work'), surface })
    expect(await ui.find({ type: 'Text', text: /^This task · KAN-55$/ })).toBeTruthy()
    expect((await ui.find({ type: 'Text', text: /^\$0\.12$/ }))?.text).toBe('$0.12')
    expect((await ui.find({ type: 'Text', text: /^\$0\.62$/ }))?.text).toBe('$0.62')
    expect(await ui.find({ type: 'Button', key: 'optimize' })).toBeFalsy()
    expect(await ui.find({ type: 'Text', text: /^Opus 5\.5 · 400 written · 90k read from memory$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^Opus 5\.5 · 1 prompt$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^In Testing$/ })).toBeFalsy()
    await ui.unmount()
  }
})

test("a prompt's title: the person's words, or who sent it", () => {
  expect(promptTitle('  Add the\n invite link ', { kind: 'composer' })).toBe('Add the invite link')
  expect(promptTitle('<MyButton> has no label', { kind: 'composer' })).toBe('<MyButton> has no label')
  expect(promptTitle('Check the deploy', { kind: 'scheduled-trigger' })).toBe('Check the deploy')
  expect(promptTitle('<task-notification> <task-id>b1</task-id>', { kind: 'task-notification' })).toBe('News from a background task')
  expect(promptTitle('<agent-message from="ab7e"> Done', { kind: 'unclassified' })).toBe('A message from another agent')
  expect(promptTitle('Is it ready?', { kind: 'channel', server: 'Slack' })).toBe('A message from Slack')
  expect(promptTitle('<idle>', { kind: 'unclassified' }, true)).toBe('A note from Claude Code')
  expect(promptTitle(' ')).toBe('(no text)')
})

test('A message that arrives mid-turn loses no cost, and is never shown as raw text', async ($, on) => {
  const cost = { usd: 0.5, percent: 30 }
  engine(on, 'KAN-55-invite-link', cost)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'Add the invite link', origin: { kind: 'composer' } } as never)
  cost.usd = 2.5 // $2.00 spent before the message arrives
  await $.prompt.submit({ text: '<agent-message from="ab7e6c25"> Done.', origin: { kind: 'peer-send-message' }, turnId: 't1' } as never)
  cost.usd = 3.5
  await $.turn.complete(finish)
  // Queued behind the first turn, it then runs as a turn of its own.
  cost.usd = 3.75
  await $.turn.complete(finish)
  // Typed once idle: its own prompt, from where the count stands.
  cost.usd = 4
  await $.prompt.submit({ text: 'Share sheet', origin: { kind: 'composer' } } as never)
  cost.usd = 4.1
  await $.turn.complete(finish)

  const ui = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'desktop' })
  for (const text of [/^Add the invite link$/, /^\$3\.00$/, /^A message from another agent$/, /^\$0\.25$/, /^Share sheet$/, /^\$3\.35$/]) {
    expect(await ui.find({ type: 'Text', text })).toBeTruthy()
  }
  expect(await ui.find({ type: 'Text', text: /agent-message/ })).toBeFalsy()
  await ui.unmount()
})

test('The sprint: by task and working now, on this computer', { options: { role: 'manager' } }, async ($, on) => {
  const cost = { usd: 1, percent: 30 }
  engine(on, 'KAN-88-share', cost)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'Share sheet' } as never)
  cost.usd = 4
  await $.turn.complete(finish)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...pane('Pigment · The sprint'), surface })
    expect(await ui.find({ type: 'Text', text: /The last two weeks/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^KAN-88$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^\$3\.00$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /1 session working now/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^You · Opus 5\.5 · just now$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^Opus 5\.5$/ })).toBeTruthy() // By task: the model under KAN-88
    await ui.unmount()
  }
})


test('first run asks where to keep the numbers; "Just on this computer" writes the project files', async ($, on) => {
  const cost = { usd: 0, percent: 10 }
  const files = new Map<string, string>()
  engine(on, 'KAN-55-invite', cost, files)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'First' } as never)
  cost.usd = 0.3
  await $.turn.complete(finish)

  const ui = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Where should I keep the numbers/ })).toBeTruthy()
  await ui.press({ key: 'storage-local' })
  expect(JSON.parse(files.get('/work/app/.pigment/config.json') ?? '{}').storage).toBe('local')
  expect(files.get('/work/app/.pigment/.gitignore')).toMatch(/\*\.jsonl/)
  expect(JSON.parse(files.get('/work/app/.claude/settings.json') ?? '{}').enabledPlugins).toEqual({ 'pigment@pigment': true })
  const month = [...files.keys()].find(k => k.endsWith('.jsonl'))
  expect(month).toMatch(/\/work\/app\/\.pigment\/me-\d{4}-\d{2}\.jsonl$/)
  const line = JSON.parse((files.get(month!) ?? '').trim())
  expect(line.ticket).toBe('KAN-55')
  expect(line.tool).toBe('claude-code')
  expect(Math.round(line.usd * 100)).toBe(30)
  expect('label' in line).toBe(false)
  expect(await ui.find({ type: 'Text', text: /Where should I keep the numbers/ })).toBeFalsy()
  await ui.unmount()
})

/** A computer with a shared folder, and a window to choose it that answers with `picks`; null: there is no window. The scripts themselves are tried in core/test.mjs. */
function sharedDrive(files: Map<string, string>, id = '') {
  files.set('/drive/Team/readme.txt', '')
  files.set('/drive/Other/readme.txt', '')
  const drive = { picks: '/drive/Team/' as string | null, dir: () => [...files.keys()].find(k => /\/pigment-app-[0-9a-f]{4}\/pigment\.json$/.test(k))?.replace('/pigment.json', '') ?? '' }
  if (id) files.set(`/drive/Team/${id}/pigment.json`, '{}')
  const run = (argv: string[], stdin?: string) => {
    if (argv[2] === pickFolder(false)[2]) return drive.picks === null ? { exitCode: 3 } : { exitCode: 0, stdout: drive.picks + '\n' }
    if (!argv[2]?.includes('cat >> ')) return undefined
    if (!files.has(argv[5]!)) return { exitCode: 1 }
    files.set(argv[4]!, (files.get(argv[4]!) ?? '') + stdin)
    return { exitCode: 0 }
  }
  return { drive, run }
}
const linesOf = (text: string | undefined) => (text ?? '').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as { ticket: string; person: string; usd: number })

test('"In a shared folder": the folder is chosen in a window, the project names it, and everyone adds up', { options: { person: 'Ana' } }, async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 26, 10) })
  const cost = { usd: 0, percent: 10 }
  const files = new Map<string, string>()
  const { drive, run } = sharedDrive(files)
  engine(on, 'KAN-55-invite', cost, files, [], { run, ownClock: true })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'First' } as never)
  cost.usd = 0.3
  await $.turn.complete(finish)

  const ui = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'desktop' })
  await ui.press({ key: 'storage-folder' })
  expect(await ui.find({ type: 'Text', text: /^Keep the numbers in a shared folder\?$/ })).toBeTruthy()
  // Closing the window, or a computer with none, changes nothing.
  for (const picks of ['', null]) {
    drive.picks = picks
    await ui.press({ key: 'folder-choose' })
    await clock.advance(1)
    expect(files.has('/work/app/.pigment/config.json')).toBe(false)
  }
  drive.picks = '/drive/Team/'
  await ui.press({ key: 'folder-choose' })
  await clock.advance(1)
  expect(JSON.parse(files.get('/work/app/.pigment/config.json') ?? '{}')).toEqual({ version: 1, storage: 'folder', folder: drive.dir().split('/').pop() })
  const mine = [...files.keys()].find(k => k.startsWith(`${drive.dir()}/ana-`))!
  expect(mine).toMatch(/\/ana-\d{4}-\d{2}\.[0-9a-f]{6}\.jsonl$/)
  expect(linesOf(files.get(mine)).map(l => [l.ticket, l.person, Math.round(l.usd * 100)])).toEqual([['KAN-55', 'Ana', 30]])
  expect([...files.keys()].some(k => k.startsWith('/work/app/.pigment/') && k.endsWith('.jsonl'))).toBe(false)
  expect(await ui.find({ type: 'Text', text: /shared folder/ })).toBeFalsy()

  // Rui works in Codex on another computer; a copy the sync made beside a file isn't counted twice.
  const rui = JSON.stringify({ at: (JSON.parse(files.get(mine)!) as { at: number }).at, session: 'r', person: 'Rui', ticket: 'KAN-55', usd: 5, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, activeMs: 0, tool: 'codex' }) + '\n'
  files.set(`${drive.dir()}/rui-1970-01.012345.codex.jsonl`, rui)
  files.set(`${drive.dir()}/rui-1970-01.012345.codex-MacBook.jsonl`, rui)
  await $.command.run({ command: 'pigment', args: 'manager' } as never)
  await clock.advance(1)
  expect(await ui.find({ type: 'Text', text: /counted in the shared folder\./ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^\$5\.30$/ })).toBeTruthy()
  await ui.unmount()
})

test('a teammate is asked where the shared folder is; while it is away the numbers wait', { options: { person: 'Rui' } }, async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 26, 10) })
  const cost = { usd: 0, percent: 10 }
  const id = 'pigment-app-0a1b'
  const files = new Map([['/work/app/.pigment/config.json', JSON.stringify({ version: 1, storage: 'folder', folder: id })]])
  const { drive, run } = sharedDrive(files, id)
  engine(on, 'KAN-60-list', cost, files, [], { run, ownClock: true })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  const turn = async (usd: number) => { await $.prompt.submit({ text: 'Go' } as never); cost.usd = usd; await $.turn.complete(finish) }
  await turn(0.2)
  const ui = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^Where is your team's shared folder\?$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /it has pigment-app-0a1b inside/ })).toBeTruthy()
  // Put away, the way back is /pigment folder; a folder that isn't it is refused.
  await ui.press({ key: 'storage-later' })
  expect(await ui.find({ type: 'Text', text: /^1 waiting to reach the shared folder/ })).toBeTruthy()
  await $.command.run({ command: 'pigment', args: 'folder /drive/Other' } as never)
  await clock.advance(1)
  expect(files.has(`/home/t/.pigment/folders/${id}.txt`)).toBe(false)
  await $.command.run({ command: 'pigment', args: 'folder /drive/Team' } as never)
  await clock.advance(1)
  const mine = () => linesOf(files.get([...files.keys()].find(k => k.startsWith(`/drive/Team/${id}/rui-`)) ?? ''))
  expect(mine().length).toBe(1)

  const mark = `${drive.dir()}/pigment.json`
  files.delete(mark)
  await turn(0.5)
  expect(mine().length).toBe(1)
  expect(await ui.find({ type: 'Text', text: /^1 waiting to reach the shared folder/ })).toBeTruthy()
  files.set(mark, '{}')
  await turn(0.9)
  expect(mine().map(l => Math.round(l.usd * 100))).toEqual([20, 30, 40])
  expect(await ui.find({ type: 'Text', text: /waiting to reach/ })).toBeFalsy()
  await ui.unmount()
})

test('"In my cloud": one button runs the setup Pigment ships, and the project is connected', async ($, on) => {
  const files = new Map<string, string>()
  let ran: string[] = []
  engine(on, 'KAN-55-invite', { usd: 0, percent: 10 }, files, [], {
    setup: argv => {
      ran = argv
      // What the script leaves behind: the project's config and the key on this computer.
      files.set('/work/app/.pigment/config.json', JSON.stringify({ version: 1, storage: 'cloud', serverUrl: 'https://pigment-app.team.workers.dev' }))
      files.set('/home/t/.pigment/keys/pigment-app.team.workers.dev.txt', 'k3y-0123456789abcdef\n')
      return { exitCode: 0 }
    },
  })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...pane('Pigment · app · Your work'), surface: 'desktop' })
  await ui.press({ key: 'storage-cloud' })
  expect(await ui.find({ type: 'Text', text: /^Keep the numbers in your cloud\?$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /Pigment's README/ })).toBeFalsy()
  await ui.press({ key: 'storage-setup' })
  expect(ran[0]).toBe('node')
  expect(ran[1]).toMatch(/\/server\/setup\.mjs$/)
  expect(ran.slice(2)).toEqual(['--project', '/work/app'])
  expect(await ui.find({ type: 'Text', text: /^Your team server is ready$/ })).toBeTruthy()
  await ui.press({ key: 'storage-done' })
  expect(await ui.find({ type: 'Text', text: /team server is ready/ })).toBeFalsy()
  await ui.unmount()
})

test('a key is never sent to a server only because a project names it: the person says it is theirs first', async ($, on) => {
  // The key an earlier version saved for pigment-app on the team's account, and a project naming a look-alike.
  const files = new Map([
    ['/work/app/.pigment/config.json', JSON.stringify({ version: 1, storage: 'cloud', serverUrl: 'https://pigment-app.someone-else.workers.dev' })],
    ['/home/t/.pigment/keys/pigment-app.txt', 'k3y-0123456789abcdef\n'],
  ])
  const posts: string[] = []
  engine(on, 'KAN-55-invite', { usd: 0, percent: 10 }, files, posts, { fetch: () => [] })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'Hello' } as never)
  await $.turn.complete(finish)
  expect(posts.filter(p => p.includes('someone-else'))).toEqual([])
  const ui = await $.ui.mount({ ...pane('Pigment · app · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^Is this your team's server\?$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /sends its numbers to pigment-app\.someone-else\.workers\.dev/ })).toBeTruthy()
  // Said to be theirs: checked, kept for that address, connected.
  await ui.press({ key: 'key-trust' })
  expect(files.get('/home/t/.pigment/keys/pigment-app.someone-else.workers.dev.txt')).toBe('k3y-0123456789abcdef')
  expect(posts.some(p => p.startsWith('https://pigment-app.someone-else.workers.dev/v1/prompt'))).toBe(true)
  expect(await ui.find({ type: 'Text', text: /Is this your team's server/ })).toBeFalsy()
  await ui.unmount()
})

test('a setup that stops says why, and Set it up tries again', async ($, on) => {
  let tries = 0
  engine(on, 'KAN-55-invite', { usd: 0, percent: 10 }, new Map(), [], {
    setup: () => { tries++; return { exitCode: 1, stderr: 'Creating the database…\nCould not create or find the database pigment-app.\n' } },
  })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...pane('Pigment · app · Your work'), surface: 'desktop' })
  await ui.press({ key: 'storage-cloud' })
  await ui.press({ key: 'storage-setup' })
  expect(await ui.find({ type: 'Text', text: /^I couldn't finish setting up the server$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^Could not create or find the database pigment-app\.$/ })).toBeTruthy()
  await ui.press({ key: 'storage-setup' })
  expect(tries).toBe(2)
  await ui.unmount()
})

test('a developer joining a cloud project sees Developer setup and counts meanwhile', async ($, on) => {
  const cost = { usd: 0, percent: 10 }
  const files = new Map([['/work/app/.pigment/config.json', JSON.stringify({ version: 1, storage: 'cloud', serverUrl: 'https://pigment.team.example' })]])
  const posts: string[] = []
  engine(on, 'KAN-90-x', cost, files, posts)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'Hi' } as never)
  cost.usd = 0.2
  await $.turn.complete(finish)

  const ui = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^Developer setup$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /pigment\.team\.example/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /1 waiting/ })).toBeTruthy()
  expect(posts.length).toBe(0)
  await ui.unmount()
})

test('with the team key, prompts go to the team server, waiting ones first', { options: { teamKey: 'k3y', serverUrl: 'https://pigment.team.example', person: 'Ana' } }, async ($, on) => {
  const cost = { usd: 0, percent: 10 }
  const files = new Map([['/work/app/.pigment/config.json', JSON.stringify({ version: 1, storage: 'cloud', serverUrl: 'https://pigment.team.example/' })]])
  const posts: string[] = []
  engine(on, 'KAN-90-x', cost, files, posts)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'Hi' } as never)
  cost.usd = 0.2
  await $.turn.complete(finish)
  const prompts = posts.filter(p => p.startsWith('https://pigment.team.example/v1/prompt '))
  expect(prompts.length).toBe(1)
  const body = JSON.parse(prompts[0]!.slice(prompts[0]!.indexOf(' ') + 1))
  expect(body.person).toBe('Ana')
  expect(body.ticket).toBe('KAN-90')
  expect(body.tool).toBe('claude-code')
  const ui = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Developer setup|Where should I keep/ })).toBeFalsy()
  await ui.unmount()
})

test('time per task is worked time; near and over its estimate; active time and quiet sessions', () => {
  const H = 3_600_000
  const now = 100 * H
  // Worked time, not the clock: KAN-045 started 3 days ago but has 5h of work in it.
  const t045 = { ticket: 'KAN-045', usd: 4, prompts: 3, lastAt: now, startedAt: now - 72 * H, activeMs: 5 * H, estimateMs: 6 * H, stage: 'doing' as const }
  const t96 = { ticket: 'KAN-96', usd: 1, prompts: 1, lastAt: now, activeMs: 2 * H, stage: 'doing' as const }
  const t12 = { ticket: 'KAN-12', usd: 2, prompts: 2, lastAt: now, activeMs: 3 * H, doneAt: now - 27 * H, estimateMs: 2 * H, stage: 'done' as const }
  const late = { ticket: 'KAN-50', usd: 0, prompts: 0, lastAt: 0, activeMs: 7 * H, estimateMs: 6 * H, stage: 'doing' as const }

  expect(timeText(t045, now)).toBe('5h of 6h')
  expect(timeFor(t045, now)?.look).toBe('near')
  expect(timeText(t96, now)).toBe('2h')
  expect(timeFor(t96, now)?.look).toBe(null)
  expect(timeText(t12, now)).toBe('3h worked, done')
  expect(timeFor(t12, now)?.look).toBe(null) // done tasks never need a look
  expect(timeFor(late, now)?.look).toBe('over')
  expect(lookText([t045, t96], now)).toBe('KAN-045 has used 5h of its 6h.')
  expect(lookText([late, t045], now)).toBe('KAN-50 has gone past its 6h: 7h so far. 1 more task needs a look too.')
  expect(inDevelopment([t96, t12, t045, late], now, true).map(t => t.ticket)).toEqual(['KAN-50', 'KAN-045', 'KAN-96'])
  // Active time: the turn, plus a short gap before it; a long pause doesn't count.
  const M = 60_000
  expect(activeFor(10 * M, 14 * M, 5 * M)).toBe(9 * M)
  expect(activeFor(100 * M, 104 * M, 5 * M)).toBe(4 * M)
  expect(activeFor(10 * M, 14 * M, undefined)).toBe(4 * M)
  // Quiet: open and silent 45m+, but not forgotten for 12h; closed sessions never.
  const s = (id: string, lastAt: number, endedAt?: number) => ({ session: id, person: 'Ana', ticket: 'KAN-045', usd: 1, lastAt, endedAt })
  expect(quietFrom([s('a', now - 80 * M), s('b', now - 5 * M), s('c', now - 80 * M, now - 70 * M), s('d', now - 13 * H)], now).map(x => x.session)).toEqual(['a'])
  // A quiet session on a task that's done in Jira is dropped; one on an open task stays.
  const q = (session: string, ticket: string) => ({ session, person: 'me', ticket, usd: 0, lastAt: now - 80 * M })
  expect(openQuiet([q('x', 'KAN-510'), q('y', 'KAN-511'), q('z', 'KAN-9')], [
    { ticket: 'KAN-510', usd: 1, prompts: 1, lastAt: 0, stage: 'done' },
    { ticket: 'KAN-511', usd: 1, prompts: 1, lastAt: 0, stage: 'doing' },
    { ticket: 'KAN-9', usd: 1, prompts: 1, lastAt: 0, doneAt: 5 },
  ]).map(x => x.session)).toEqual(['y'])
  expect(duration(45 * 60_000)).toBe('45m')
  expect(duration(2 * H + 10 * 60_000)).toBe('2h 10m')
  expect(duration(76 * H)).toBe('3d 4h')
})

test('Jira: started when it first moved, done when resolved, estimate in ms', () => {
  const i = sprintIssue({
    key: 'KAN-045',
    fields: { summary: 'Invite link', status: { statusCategory: { key: 'indeterminate' } }, resolutiondate: null, timeoriginalestimate: 21_600 },
    changelog: { histories: [
      { created: '2026-11-20T10:00:00.000Z', items: [{ field: 'assignee' }] },
      { created: '2026-11-20T09:00:00.000Z', items: [{ field: 'status' }] },
    ] },
  })
  expect(i.startedAt).toBe(Date.parse('2026-11-20T09:00:00.000Z'))
  expect(i.doneAt).toBe(undefined)
  expect(i.estimateMs).toBe(6 * 3_600_000)
  expect(i.stage).toBe('doing')
  const d = sprintIssue({ key: 'KAN-1', fields: { status: { statusCategory: { key: 'done' } }, resolutiondate: '2026-11-21T12:00:00.000Z' } })
  expect(d.stage).toBe('done')
  expect(d.doneAt).toBe(Date.parse('2026-11-21T12:00:00.000Z'))
})

test('The sprint with Jira: In development with time, and Worth a look', {
  options: { role: 'manager', jiraSite: 'team.atlassian.net', jiraProject: 'KAN', jiraEmail: 'm@example.com', jiraToken: 't' },
}, async ($, on) => {
  const H = 3_600_000
  const NOW = 1_000_000_000
  const iso = (ms: number) => new Date(ms).toISOString()
  const cost = { usd: 0, percent: 10 }
  const store = engine(on, 'develop', cost, new Map(), [], { now: NOW, fetch: url =>
    url.includes('/board?') ? { values: [{ id: 7 }] }
      : url.includes('/sprint?state=active') ? { values: [{ id: 22, name: 'Sprint 22' }] }
      : { issues: [
          { key: 'KAN-045', fields: { summary: 'Invite link', status: { statusCategory: { key: 'indeterminate' } }, timeoriginalestimate: 6 * 3600 },
            changelog: { histories: [{ created: iso(NOW - 5 * H), items: [{ field: 'status' }] }] } },
          { key: 'KAN-96', fields: { summary: 'Share sheet', status: { statusCategory: { key: 'indeterminate' } } },
            changelog: { histories: [{ created: iso(NOW - 2 * H), items: [{ field: 'status' }] }] } },
          { key: 'KAN-10', fields: { summary: 'Later', status: { statusCategory: { key: 'new' } } } },
        ] } })
  store.set('migrated:/work/app', true)
  store.set('ledger:/work/app', {
    tasks: {
      'KAN-045': { ticket: 'KAN-045', usd: 10, prompts: 9, lastAt: NOW - 80 * 60_000, activeMs: 5 * H },
      'KAN-96': { ticket: 'KAN-96', usd: 3, prompts: 4, lastAt: NOW, activeMs: 2 * H },
    },
    sessions: { 'old': { session: 'old', person: 'me', ticket: 'KAN-045', usd: 10, lastAt: NOW - 80 * 60_000 } },
  })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'pigment', args: '' } as never)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...pane('Pigment · The sprint'), surface })
    expect(await ui.find({ type: 'Text', text: /^Sprint 22 so far$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^KAN-045 has used 5h of its 6h\.$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^In development$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^KAN-045$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^5h of 6h$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^Invite link/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^KAN-96$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^2h$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^not started$/ })).toBeFalsy()  // KAN-10 is still to do, so it's not in development
    expect(await ui.find({ type: 'Text', text: /^Your session on KAN-045 has been quiet for 1h 20m\.$/ })).toBeTruthy()
    await ui.unmount()
  }
})


test('a task in development with no numbers for an hour is listed; weekends don\'t count', () => {
  const H = 3_600_000
  const fri = new Date(2026, 10, 20, 12).getTime()
  const mon = (h: number) => new Date(2026, 10, 23, h).getTime()
  expect(workingMs(fri, mon(12))).toBe(24 * H)              // Friday afternoon + Monday morning
  expect(workingMs(new Date(2026, 10, 21, 9).getTime(), new Date(2026, 10, 22, 18).getTime())).toBe(0)
  const doing = (o: object) => ({ ticket: 'KAN-345', usd: 1, prompts: 1, lastAt: fri, stage: 'doing' as const, assignee: 'Ana', ...o })
  const at = (o: object, now: number) => silentTasks([doing(o)], now).map(t => t.ticket)
  expect(at({ lastAt: mon(9) }, mon(9) + 59 * 60_000)).toEqual([])
  expect(at({ lastAt: mon(9) }, mon(10))).toEqual(['KAN-345'])
  expect(at({ lastAt: new Date(2026, 10, 21, 10).getTime() }, new Date(2026, 10, 22, 20).getTime())).toEqual([])  // all weekend
  expect(silentTasks([doing({})], mon(13)).map(t => t.ticket)).toEqual(['KAN-345'])
  expect(silentTasks([doing({ stage: 'todo' })], mon(13))).toEqual([])
  // Just moved into development: counted from the move, not from older numbers.
  expect(silentTasks([doing({ doingSince: mon(12) + 30 * 60_000 })], mon(13))).toEqual([])
  // Never heard from: counted from the move; with neither, I can't tell, so it isn't listed.
  expect(silentTasks([doing({ lastAt: 0, doingSince: fri })], mon(13)).length).toBe(1)
  expect(silentTasks([doing({ lastAt: 0 })], mon(13))).toEqual([])
  expect(SILENT_MS).toBe(H)
  expect(silentText(doing({}), fri + 3 * 24 * H)).toBe("KAN-345 is in development with Ana, and I haven't heard from it in 3d.")
  expect(silentText(doing({ lastAt: 0, assignee: undefined }), mon(13))).toBe("KAN-345 is in development, and I haven't heard from it yet.")
  // Some heard from, some not: how many, then which. None heard from: one line for the lot.
  const now = mon(13)
  const heard = doing({ ticket: 'KAN-96', lastAt: now - 10 * 60_000 })
  const quiet = (ticket: string) => doing({ ticket, lastAt: mon(9) })
  expect(silentNote([heard], now)).toBe(null)
  expect(silentNote([heard, quiet('KAN-345'), quiet('KAN-346')], now)).toEqual({
    lead: "I'm hearing from 1 of the 3 tasks in development. 2 have gone quiet:",
    rows: ["KAN-345 is in development with Ana, and I haven't heard from it in 4h.", "KAN-346 is in development with Ana, and I haven't heard from it in 4h."],
    caption: 'Pigment may not be running there, or the work is on hold.',
  })
  expect(silentNote([heard, quiet('KAN-345')], now)?.lead).toBe("I'm hearing from 1 of the 2 tasks in development. One has gone quiet:")
  expect(silentNote([quiet('KAN-345'), quiet('KAN-346'), quiet('KAN-347')], now)).toEqual({
    lead: 'None of the 3 tasks in development has sent me anything for over an hour.', rows: [], caption: 'Everyone may be in a meeting, or done for the day.',
  })
  expect(silentNote([quiet('KAN-345')], now)?.rows).toEqual(["KAN-345 is in development with Ana, and I haven't heard from it in 4h."])
  const i = sprintIssue({ key: 'KAN-345', fields: { status: { statusCategory: { key: 'indeterminate' } }, statuscategorychangedate: '2026-11-20T10:00:00.000Z', assignee: { displayName: 'Ana' } } })
  expect(i.assignee).toBe('Ana')
  expect(i.doingSince).toBe(Date.parse('2026-11-20T10:00:00.000Z'))
  expect(sprintIssue({ key: 'KAN-1', fields: { status: { statusCategory: { key: 'new' } }, assignee: null } }).doingSince).toBe(undefined)
})

test('under the team, tasks in development I haven\'t heard from', {
  options: { role: 'manager', jiraSite: 'team.atlassian.net', jiraProject: 'KAN', jiraEmail: 'm@example.com', jiraToken: 't' },
}, async ($, on) => {
  const H = 3_600_000
  const NOW = new Date(2026, 10, 25, 12).getTime()   // a Wednesday
  const iso = (ms: number) => new Date(ms).toISOString()
  const cost = { usd: 0, percent: 10 }
  const store = engine(on, 'develop', cost, new Map(), [], { now: NOW, fetch: url =>
    url.includes('/board?') ? { values: [{ id: 7 }] }
      : url.includes('/sprint?state=active') ? { values: [{ id: 22, name: 'Sprint 22' }] }
      : { issues: [
          { key: 'KAN-345', fields: { summary: 'Silent', status: { statusCategory: { key: 'indeterminate' } }, assignee: { displayName: 'Ana' } },
            changelog: { histories: [{ created: iso(NOW - 72 * H), items: [{ field: 'status' }] }] } },
          { key: 'KAN-96', fields: { summary: 'Heard', status: { statusCategory: { key: 'indeterminate' } }, assignee: { displayName: 'Rui' } },
            changelog: { histories: [{ created: iso(NOW - 72 * H), items: [{ field: 'status' }] }] } },
          { key: 'KAN-10', fields: { summary: 'Later', status: { statusCategory: { key: 'new' } }, assignee: { displayName: 'Ana' } } },
        ] } })
  store.set('migrated:/work/app', true)
  store.set('ledger:/work/app', {
    tasks: { 'KAN-96': { ticket: 'KAN-96', usd: 3, prompts: 4, lastAt: NOW - 30 * 60_000, activeMs: 2 * H } },
    sessions: {},
  })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'pigment', args: '' } as never)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...pane('Pigment · The sprint'), surface })
    expect(await ui.find({ type: 'Text', text: /^I'm hearing from 1 of the 2 tasks in development\. One has gone quiet:$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^KAN-345 is in development with Ana, and I haven't heard from it yet\.$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^KAN-96 is in development/ })).toBeFalsy()
    expect(await ui.find({ type: 'Text', text: /^KAN-10 is in development/ })).toBeFalsy()
    expect(await ui.find({ type: 'Text', text: /^Pigment may not be running there, or the work is on hold\.$/ })).toBeTruthy()
    await ui.unmount()
  }
})

test('worklog and summary helpers', () => {
  expect(isLogStatus('testing', 'indeterminate', 'Testing')).toBe(true)
  expect(isLogStatus('In Development', 'indeterminate', 'Testing')).toBe(false)
  expect(isLogStatus('Concluído', 'done', 'Testing')).toBe(true)
  expect(jiraStarted(Date.UTC(2026, 10, 20, 9, 30))).toBe('2026-11-20T09:30:00.000+0000')
  expect(worklogSeconds(5 * 3_600_000 + 10 * 60_000 + 20_000)).toBe(18_600)
  expect(worklogSeconds(10_000)).toBe(60)
  const H = 3_600_000
  const sum = summaryMarkdown('Sprint 21', [
    { ticket: 'KAN-55', summary: 'Invite | link', usd: 10, prompts: 30, lastAt: 0, activeMs: 5 * H, estimateMs: 6 * H, stage: 'done' },
    { ticket: 'KAN-88', usd: 33.1, prompts: 90, lastAt: 0, activeMs: 26 * H, stage: 'doing' },
  ], { startDate: '2026-11-03T09:00:00.000Z', endDate: '2026-11-17T18:00:00.000Z', hasEnded: true, writtenAt: Date.UTC(2026, 10, 18) })
  expect(Math.round(sum.usd * 100)).toBe(4310)
  expect(sum.prompts).toBe(120)
  expect(sum.activeMs).toBe(31 * H)
  expect(sum.text).toMatch(/^# Sprint 21\n/)
  expect(sum.text).toMatch(/- \*\*Cost:\*\* \$43\.10/)
  expect(sum.text).toMatch(/- \*\*Worked time:\*\* 1d 7h/)
  expect(sum.text).toMatch(/\| KAN-88 \|  \| \$33\.10 \| 90 \| 1d 2h \|  \| in development \|/)
  expect(sum.text).toMatch(/\| KAN-55 \| Invite \/ link \| \$10\.00 \| 30 \| 5h \| 6h \| done \|/)
})

test('whose branch it is: the session that moved it, or nobody else open', () => {
  const now = 10 * HOLD_MS
  const open = (session: string, ticket: string) => ({ session, person: 'me', ticket, usd: 0, lastAt: now - 60_000 })
  expect(ticketFor(NO_TICKET, 'me', undefined, [], now)).toEqual({ ticket: NO_TICKET })
  expect(ticketFor('KAN-510', 'me', undefined, [], now)).toEqual({ ticket: 'KAN-510' })
  // I moved it there: mine, whoever else is open.
  expect(ticketFor('KAN-510', 'me', { ticket: 'KAN-510', session: 'me', at: 0 }, [open('b', 'KAN-510')], now)).toEqual({ ticket: 'KAN-510' })
  // Another open session moved it there: not mine.
  expect(ticketFor('KAN-510', 'me', { ticket: 'KAN-510', session: 'b', at: now }, [open('b', 'KAN-510')], now)).toEqual({ ticket: NO_TICKET, heldBy: 'KAN-510' })
  // It moved it and closed: mine.
  expect(ticketFor('KAN-510', 'me', { ticket: 'KAN-510', session: 'b', at: 0 }, [{ ...open('b', 'KAN-510'), endedAt: now - 1 }], now)).toEqual({ ticket: 'KAN-510' })
  expect(ticketFor('KAN-510', 'me', { ticket: 'KAN-510', session: 'b', at: now - 2 * HOLD_MS }, [], now)).toEqual({ ticket: 'KAN-510' })
  // No record of who moved it and another session open, even on an older task: unsure, so none.
  expect(ticketFor('KAN-510', 'me', undefined, [open('b', 'KAN-502')], now)).toEqual({ ticket: NO_TICKET, heldBy: 'KAN-510' })
  expect(ticketFor('KAN-510', 'me', { ticket: 'KAN-502', session: 'b', at: now }, [open('b', 'KAN-502')], now)).toEqual({ ticket: NO_TICKET, heldBy: 'KAN-510' })
  // My own entry and long-quiet sessions don't count.
  expect(ticketFor('KAN-510', 'me', undefined, [open('me', 'KAN-510'), { ...open('b', 'KAN-1'), lastAt: now - HOLD_MS - 1 }], now)).toEqual({ ticket: 'KAN-510' })

  expect(mayMoveBranch('cd /Users/a/Brush && git checkout -q -b KAN-510-pet origin/develop')).toBe(true)
  expect(mayMoveBranch('gh pr checkout 42')).toBe(true)
  expect(mayMoveBranch('npm test')).toBe(false)
  expect(claimsBranch('git switch KAN-510-pet', 'KAN-510-pet')).toBe(true)
  expect(claimsBranch('cd ~/Brush && git checkout KAN-510-pet && git log', 'KAN-510-pet')).toBe(true)
  expect(claimsBranch('git checkout KAN-510-pet-sitting', 'KAN-510-pet')).toBe(false)
  expect(claimsBranch('git log KAN-510-pet', 'KAN-510-pet')).toBe(false)
})

test('a session keeps its own task in a shared checkout, and takes the one it moves to', async ($, on) => {
  const branch = { name: 'KAN-55-invite-link' }
  const store = engine(on, branch, { usd: 0.5, percent: 30 })
  let moveTo: string | undefined
  on('tool.run', () => { if (moveTo) branch.name = moveTo; return { result: '' } as never })
  const task = async (ticket: RegExp) => {
    const ui = await $.ui.mount({ ...pane('Pigment · app · Your work'), surface: 'desktop' })
    const found = await ui.find({ type: 'Text', text: ticket })
    await ui.unmount()
    return found
  }
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  expect(store.get('branchOwner:/work/app')).toMatchObject({ ticket: 'KAN-55', session: 'sess-1' })
  // Another session switches the shared checkout: not this session's task.
  branch.name = 'KAN-502-motoring'
  await $.prompt.submit({ text: 'Keep going' } as never)
  expect(await task(/^This task · KAN-55$/)).toBeTruthy()
  // A command in another folder that leaves this folder's branch alone changes nothing.
  moveTo = undefined
  await $.tool.call({ tool: 'Bash', command: 'cd ~/pigment && git checkout -b fix' } as never)
  await $.prompt.submit({ text: 'Still here' } as never)
  expect(await task(/^This task · KAN-55$/)).toBeTruthy()
  // This session cuts a branch, with a cd into its own folder first: its task now.
  moveTo = 'KAN-510-pet-sitting'
  await $.tool.call({ tool: 'Bash', command: 'cd /work/app && git checkout -q -b KAN-510-pet-sitting origin/develop' } as never)
  await $.prompt.submit({ text: 'Pets' } as never)
  expect(await task(/^This task · KAN-510$/)).toBeTruthy()
  expect(store.get('branchOwner:/work/app')).toMatchObject({ ticket: 'KAN-510', session: 'sess-1' })
})

test('the turn that cuts a task\'s branch shows the task at once and is counted on it', async ($, on) => {
  const branch = { name: 'develop' }
  const cost = { usd: 1, percent: 20 }
  engine(on, branch, cost)
  let moveTo: string | undefined
  on('tool.run', () => { if (moveTo) branch.name = moveTo; return { result: '' } as never })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'Start KAN-511' } as never)
  // In the middle of the turn, Claude cuts the task's branch.
  moveTo = 'KAN-511-real-estate-agency'
  await $.tool.call({ tool: 'Bash', command: 'cd /work/app && git checkout -b KAN-511-real-estate-agency origin/develop' } as never)
  let ui = await $.ui.mount({ ...pane('Pigment · app · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^This task · KAN-511$/ })).toBeTruthy() // before the next prompt
  await ui.unmount()
  cost.usd = 3
  await $.turn.complete(finish)
  ui = await $.ui.mount({ ...pane('Pigment · app · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^This task · KAN-511$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^\$2\.00$/ })).toBeTruthy() // the turn's $2, on KAN-511
  await ui.unmount()
})

test('a session starting on a branch another open session moved there takes no task, until it claims it', async ($, on) => {
  const branch = { name: 'KAN-510-pet-sitting' }
  const store = engine(on, branch, { usd: 0.5, percent: 30 })
  on('tool.run', () => ({ result: '' }) as never)
  store.set('branchOwner:/work/app', { ticket: 'KAN-510', session: 'other', at: 1_000_000 - 60_000 })
  store.set('ledger:/work/app', { tasks: {}, sessions: { other: { session: 'other', person: 'me', ticket: 'KAN-510', usd: 1, lastAt: 1_000_000 - 60_000 } } })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  let ui = await $.ui.mount({ ...pane('Pigment · app · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^This task · No ticket$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /can't tell whose KAN-510 is/ })).toBeTruthy()
  await ui.unmount()
  await $.tool.call({ tool: 'Bash', command: 'git switch KAN-510-pet-sitting' } as never)
  await $.prompt.submit({ text: 'Mine too' } as never)
  ui = await $.ui.mount({ ...pane('Pigment · app · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^This task · KAN-510$/ })).toBeTruthy()
  await ui.unmount()
})

test('models by name, and by share of cost', () => {
  expect(modelName('claude-opus-5-5')).toBe('Opus 5.5')
  expect(modelName('claude-sonnet-4-5-20250929')).toBe('Sonnet 4.5')
  expect(modelName('claude-opus-4-20250514')).toBe('Opus 4')
  expect(modelName('claude-opus-5-5[1m]')).toBe('Opus 5.5')
  expect(modelName('us.anthropic.claude-haiku-5-5')).toBe('Haiku 5.5')
  expect(modelName('gpt-5')).toBe('GPT-5')
  expect(modelName('gpt-6.3-astra')).toBe('GPT-6.3 Astra')
  expect(modelName('some-other-model')).toBe('some-other-model')
  expect(modelsText(undefined)).toBe('')
  expect(modelsText({ 'claude-opus-5-5': 3 })).toBe('Opus 5.5')
  expect(modelsText({ 'claude-sonnet-5-5': 2, 'claude-opus-5-5': 8 })).toBe('Opus 5.5 80% · Sonnet 5.5 20%')
  expect(modelsText({ 'claude-opus-5-5': 1, 'claude-opus-5-5[1m]': 1 })).toBe('Opus 5.5')
})

test('/pigment manager and /pigment developer switch this session\'s view only, at once', async ($, on) => {
  expect(viewFrom(' Manager ')).toBe('manager')
  expect(viewFrom('dev')).toBe('developer')
  expect(viewFrom('')).toBeUndefined()
  const sets: unknown[] = []
  const store = engine(on, 'KAN-55-invite', { usd: 0, percent: 10 })
  on('config.set', (_, e) => { sets.push(e); return { value: (e as unknown as { value: unknown }).value } as never })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  const r = await $.command.run({ command: 'pigment', args: 'manager' } as never) as { text?: string }
  expect(r.text).toBe('The sprint view is open, in this session only.')
  expect(sets).toEqual([]) // the View setting, shared by every session, is left alone
  expect(store.get('view:sess-1')).toBe('manager')
  let ui = await $.ui.mount({ ...pane('Pigment · app · The sprint'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^The team now$/ })).toBeTruthy() // no reload needed
  await ui.unmount()
  // Pigment reloads: this session keeps its own view.
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  ui = await $.ui.mount({ ...pane('Pigment · app · The sprint'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^The team now$/ })).toBeTruthy()
  await ui.unmount()
  const back = await $.command.run({ command: 'pigment', args: 'developer' } as never) as { text?: string }
  expect(back.text).toBe('Your work view is open, in this session only.')
  ui = await $.ui.mount({ ...pane('Pigment · app · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^This task · KAN-55$/ })).toBeTruthy()
  await ui.unmount()
  const same = await $.command.run({ command: 'pigment', args: 'developer' } as never) as { text?: string }
  expect(same.text).toBe('Your work view is open.')
  const odd = await $.command.run({ command: 'pigment', args: 'boss' } as never) as { text?: string }
  expect(odd.text).toMatch(/two views/)
})

test('the project settings that bring the whole team in', () => {
  const fresh = JSON.parse(withPigment(null))
  expect(fresh.enabledPlugins).toEqual({ 'pigment@pigment': true })
  expect(fresh.extraKnownMarketplaces.pigment.source).toEqual({ source: 'github', repo: 'Alcagoita/pigment' })
  expect(fresh.hooks.SessionStart).toEqual([{ hooks: [{ type: 'command', command: REMINDER_COMMAND }] }])
  // The same line setup.sh writes: silent with Pigment installed, one line without it.
  expect(REMINDER_COMMAND).toBe(`grep -qs '"pigment@' "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/installed_plugins.json" || echo '{"systemMessage":"This project counts AI cost per task with Pigment. Install it with /plugin install pigment@pigment, then open the project again."}'`)
  const theirs = JSON.stringify({ model: 'x', enabledPlugins: { 'a@b': true }, hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo hi' }] }], Stop: [] } })
  const once = withPigment(theirs)
  const kept = JSON.parse(once)
  expect(kept.model).toBe('x')
  expect(kept.enabledPlugins).toEqual({ 'a@b': true, 'pigment@pigment': true })
  expect(kept.hooks.Stop).toEqual([])
  expect(kept.hooks.SessionStart).toHaveLength(2)
  expect(withPigment(once)).toBe(once) // nothing added twice
  // A file someone broke, or wrote with comments, is theirs to mend: never replaced.
  expect(withPigment('not json')).toBe('not json')

  expect(shareRequest(['.claude/settings.json'])).toMatch(/^Please commit `\.claude\/settings\.json` and push it, following this project's rules/)
  expect(personName(undefined, 'Ana Lima\n')).toBe('Ana Lima')
  expect(personName(' Rui ', 'Ana Lima')).toBe('Rui')
  expect(personName('', '')).toBe('me')
})

test('under the manager, a card until the team files are in the repository, with the request to copy', { options: { role: 'manager' } }, async ($, on) => {
  const files = new Map([['/work/app/.pigment/config.json', JSON.stringify({ version: 1, storage: 'local' })]])
  let copied = ''
  engine(on, 'develop', { usd: 0, percent: 10 }, files, [], {
    git: {
      'rev-parse': { stdout: 'true\n' },
      // config.json is on a branch others can pull; settings.json isn't anywhere yet.
      'rev-list': { stdout: '' },
      status: { stdout: '' },
      config: { stdout: 'Ana Lima\n' },
    },
  })
  on('ui.copy', (_, e) => { copied = (e as unknown as { text: string }).text; return { value: { isCopied: true } } })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'pigment', args: '' } as never)
  // Pigment put itself in the project's settings, with the reminder.
  const settings = JSON.parse(files.get('/work/app/.claude/settings.json') ?? '{}')
  expect(settings.enabledPlugins).toEqual({ 'pigment@pigment': true })
  expect(settings.hooks.SessionStart).toHaveLength(1)
  const ui = await $.ui.mount({ ...pane('Pigment · app · The sprint'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^Your team can't use Pigment yet$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /\.claude\/settings\.json aren't in the repository|\.claude\/settings\.json/ })).toBeTruthy()
  await ui.press({ key: 'team-copy' })
  expect(copied).toMatch(/^Please commit `\.pigment\/config\.json`, `\.claude\/settings\.json`/)
  // Copying closes it, and it stays closed when the view opens again with the same files missing.
  expect(await ui.find({ type: 'Text', text: /can't use Pigment yet/ })).toBeFalsy()
  await ui.unmount()
  await $.command.run({ command: 'pigment', args: '' } as never)
  const again = await $.ui.mount({ ...pane('Pigment · app · The sprint'), surface: 'desktop' })
  expect(await again.find({ type: 'Text', text: /can't use Pigment yet/ })).toBeFalsy()
  await again.unmount()
})

test('Not now closes the team files card too', { options: { role: 'manager' } }, async ($, on) => {
  const files = new Map([['/work/app/.pigment/config.json', JSON.stringify({ version: 1, storage: 'local' })]])
  const git: Record<string, { exitCode?: number; stdout: string }> = { 'rev-parse': { stdout: 'true\n' }, 'rev-list': { stdout: '' }, status: { stdout: '' } }
  engine(on, 'develop', { usd: 0, percent: 10 }, files, [], { git })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'pigment', args: '' } as never)
  const ui = await $.ui.mount({ ...pane('Pigment · app · The sprint'), surface: 'desktop' })
  await ui.press({ key: 'team-later' })
  expect(await ui.find({ type: 'Text', text: /can't use Pigment yet/ })).toBeFalsy()
  await ui.unmount()
})

test('a git that fails is no answer: no card', { options: { role: 'manager' } }, async ($, on) => {
  const files = new Map([['/work/app/.pigment/config.json', JSON.stringify({ version: 1, storage: 'local' })]])
  engine(on, 'develop', { usd: 0, percent: 10 }, files, [], { git: { 'rev-parse': { stdout: 'true\n' }, 'rev-list': { exitCode: 128, stdout: '' }, status: { stdout: '' } } })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'pigment', args: '' } as never)
  const ui = await $.ui.mount({ ...pane('Pigment · app · The sprint'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /can't use Pigment yet/ })).toBeFalsy()
  await ui.unmount()
})

test('a name from git settings when Your name is empty; it reads as You in the manager view', { options: { role: 'manager' } }, async ($, on) => {
  const posts: string[] = []
  const files = new Map([['/work/app/.pigment/config.json', JSON.stringify({ version: 1, storage: 'cloud', serverUrl: 'https://pigment-app.team.workers.dev' })], ['/home/t/.pigment/keys/pigment-app.team.workers.dev.txt', 'k3y-0123456789abcdef\n']])
  let copied = ''
  engine(on, 'KAN-55-invite', { usd: 0.5, percent: 10 }, files, posts, {
    git: { config: { stdout: 'Ana Lima\n' } },
    fetch: url => (url.endsWith('/v1/live') ? [{ session: 'sess-1', person: 'Ana Lima', ticket: 'KAN-55', usd: 1, lastAt: 1_000_000 }] : []),
  })
  on('ui.copy', (_, e) => { copied = (e as unknown as { text: string }).text; return { value: { isCopied: true } } })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'Invite' } as never)
  await $.turn.complete(finish)
  expect(posts.some(p => p.includes('/v1/prompt') && p.includes('"person":"Ana Lima"'))).toBe(true)
  await $.command.run({ command: 'pigment', args: '' } as never)
  const ui = await $.ui.mount({ ...pane('Pigment · app · The sprint'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^You$/ })).toBeTruthy()
  await ui.press({ key: 'key-copy' })
  expect(copied).toBe('k3y-0123456789abcdef')
  await ui.unmount()
})

test('how full the conversation is, against where this session compacts', async ($, on) => {
  // A 1M model that compacts at 400K: 280K in is 28% of the window, but 70% of the way to compacting.
  engine(on, 'KAN-55-invite', { usd: 0.5, percent: 0 }, new Map(), [], { context: { tokens: 280_000, window: 1_000_000, compactAt: 400_000 } })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'Keep going' } as never)
  await $.turn.complete(finish)
  const ui = await $.ui.mount({ ...pane('Pigment · app · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Conversation 70% of the way to compacting/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /grown long/ })).toBeTruthy() // 65% of the way: the suggestion comes before compaction
  await ui.unmount()
})

test('with compaction off, fill is against the model\'s window as before', async ($, on) => {
  engine(on, 'KAN-55-invite', { usd: 0.5, percent: 0 }, new Map(), [], { context: { tokens: 280_000, window: 1_000_000 } })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'Keep going' } as never)
  await $.turn.complete(finish)
  const ui = await $.ui.mount({ ...pane('Pigment · app · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Conversation 28% full/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /grown long/ })).toBeFalsy()
  await ui.unmount()
})

test('which report was asked for', () => {
  expect(reportAsk('sprint 23')).toEqual({ kind: 'sprint', which: '23', isPeople: false })
  expect(reportAsk('Sprint 23 resume')).toEqual({ kind: 'sprint', which: '23', isPeople: false })
  expect(reportAsk('sprint 23 people')).toEqual({ kind: 'sprint', which: '23', isPeople: true })
  expect(reportAsk('sprint')).toEqual({ kind: 'sprint', which: '', isPeople: false })
  expect(reportAsk('month november')).toEqual({ kind: 'month', which: 'november', isPeople: false })
  expect(reportAsk('evolution')).toEqual({ kind: 'evolution', which: '', isPeople: false })
  expect(reportAsk('evolution people')).toEqual({ kind: 'evolution', which: '', isPeople: true })
  expect(reportAsk('manager')).toBeUndefined()
  expect(reportAsk('')).toBeUndefined()
  const dec = new Date(2026, 11, 15).getTime()
  expect(monthFrom('', dec)).toEqual({ year: 2026, month: 11 })
  expect(monthFrom('last', new Date(2026, 0, 3).getTime())).toEqual({ year: 2025, month: 11 })
  expect(monthFrom('November', dec)).toEqual({ year: 2026, month: 10 })
  expect(monthFrom('nov', new Date(2026, 1, 1).getTime())).toEqual({ year: 2025, month: 10 })
  expect(monthFrom('2026-11', dec)).toEqual({ year: 2026, month: 10 })
  expect(monthFrom('soon', dec)).toBeUndefined()
})

const H1 = 3_600_000
const iso = (t: number) => new Date(t).toISOString()
const at = (d: number, h: number) => new Date(2026, 11, d, h).getTime()
const S22: SprintInfo = { id: 67, name: 'Sprint 22', state: 'closed', startDate: iso(at(1, 9)), completeDate: iso(at(3, 1)) }
const S23: SprintInfo = { id: 68, name: 'Sprint 23', state: 'closed', startDate: iso(at(3, 3)), completeDate: iso(at(8, 15)) }
const S24: SprintInfo = { id: 69, name: 'Sprint 24', state: 'active', startDate: iso(at(8, 16)) }
const line23 = (when: number, ticket: string, usd: number, person = 'Ana') => ({ at: when, session: 's', person, ticket, usd, input: 1, output: 1, cacheRead: 8, cacheWrite: 0, activeMs: H1, model: 'claude-opus-5-5' })
const issue = (key: string, sprints: SprintInfo[], done?: number, summary = key) => ({ key, fields: { summary, status: { statusCategory: { key: done ? 'done' : 'indeterminate' } }, resolutiondate: done ? iso(done) : null, customfield_10020: sprints } }) as never

test('a sprint: which one, and exactly when its money counts', () => {
  const all = sprintsFrom([issue('KAN-1', [S24]), issue('KAN-2', [S22, S23]), issue('KAN-3', [{ id: 70, name: 'Sprint 25', state: 'future' }])])
  expect(all.map(s => s.name)).toEqual(['Sprint 22', 'Sprint 23', 'Sprint 24'])
  expect(pickSprint(all, '')?.name).toBe('Sprint 24')
  expect(pickSprint(all, 'last')?.name).toBe('Sprint 23')
  expect(pickSprint(all, '22')?.name).toBe('Sprint 22')
  expect(pickSprint(all, 'sprint 23')?.name).toBe('Sprint 23')
  expect(pickSprint(all, '3')).toBeUndefined()
  // The two hours between 22 and 23 count in 23; a closed sprint stops at its close.
  expect(sprintSpan(all, S23, at(20, 0))).toEqual({ from: at(3, 1), to: at(8, 15), isOpen: false })
  expect(sprintSpan(all, S24, at(10, 0))).toEqual({ from: at(8, 15), to: at(10, 0), isOpen: true })
  expect(sprintSpan(all, S22, at(20, 0)).from).toBe(at(1, 9))
})

test('every prompt counts by its date: spend outside the tasks, done by the close, no names in the report', () => {
  const lines = [
    line23(at(2, 10), 'KAN-1', 5), line23(at(2, 11), 'No ticket', 70),     // before: Sprint 22's
    line23(at(3, 2), 'No ticket', 3, 'Rui'),                               // between the two: Sprint 23's
    line23(at(4, 10), 'KAN-1', 10), line23(at(4, 11), 'KAN-2', 4, 'Rui'), line23(at(5, 10), 'KAN-9', 2),
    line23(at(8, 20), 'KAN-1', 99),                                        // after the close
  ]
  const raw = [issue('KAN-1', [S22, S23], at(7, 9)), issue('KAN-2', [S23], at(9, 9)), issue('KAN-3', [S23], at(6, 9))]
  const all = [S22, S23, S24]
  const per = (s: SprintInfo, r: never[]) => { const span = sprintSpan(all, s, at(20, 0)); return { id: s.id, raw: r, startDate: s.startDate!, name: s.name, span, issues: (r as never[]).map(sprintIssue), rows: daysFrom(lines, span) } }
  const p = per(S23, raw)
  const d = sprintReport(p, [per(S22, [issue('KAN-1', [S22, S23], at(7, 9))])], 'app', 'https://x.atlassian.net')
  expect(d.history.map(h => [h.name, h.usd, h.on, h.done, h.tasks])).toEqual([['Sprint 22', 75, 5, 0, 1], ['Sprint 23', 19, 14, 2, 3]])
  // KAN-2 was finished after the close; KAN-1 came from Sprint 22, where it had cost $5.
  expect(d.tasks.map(t => [t.key, t.isDone, t.isCarried ?? false, t.before ?? 0])).toEqual([['KAN-1', true, true, 5], ['KAN-2', false, false, 0], ['KAN-3', true, false, 0]])
  expect(d.jira).toBe('https://x.atlassian.net/browse/')
  expect(JSON.stringify(d)).not.toMatch(/Ana|Rui/)
  expect(sprintReport(p, [], 'app', 'javascript:alert(1)').jira).toBe('')

  const who = peopleReport(d, p.rows, new Map([['KAN-9', 'From elsewhere']]))
  expect(who.people.map(x => [x.name, x.usd, x.done, x.tokens, x.tasks.map(t => `${t.key} ${t.state}`)])).toEqual([
    ['Ana', 12, 1, 20, ['KAN-1 done', 'KAN-9 other']], ['Rui', 7, 0, 20, ['KAN-2 open', 'No ticket ']],
  ])
  expect(who.people[0]!.tasks[1]!.title).toBe('From elsewhere')
  expect(costsFrom(p.rows).find(t => t.ticket === 'KAN-1')).toMatchObject({ usd: 10, prompts: 1 })
  // A task title can't close the script its data sits in.
  expect(fillPage('<script>/*DATA*/</script>', { ...d, name: '</script>$&' })).toMatch(/^<script>[^<]*<\/script>$/)
})

test('evolution: only sprints counted from their first day, and never the same prompt twice', () => {
  const long: SprintInfo = { id: 1, name: 'Sprint 21', state: 'closed', startDate: iso(at(1, 1)), completeDate: iso(at(2, 9)) }
  const inside: SprintInfo = { id: 70, name: 'Hotfix', state: 'closed', startDate: iso(at(5, 1)), completeDate: iso(at(6, 1)) }
  const all = [long, { ...S22, startDate: iso(at(2, 10)) }, S23, inside, S24]
  const { fit, left } = comparable(all, at(1, 12), at(10, 0))
  expect(fit.map(s => s.name)).toEqual(['Sprint 22', 'Sprint 23', 'Sprint 24'])
  expect(left).toEqual([{ name: 'Sprint 21', why: 'early' }, { name: 'Hotfix', why: 'overlap' }])
  // At most the last six.
  const many = Array.from({ length: 9 }, (_, i): SprintInfo => ({ id: i, name: `S${i}`, state: 'closed', startDate: iso(at(1 + i, 1)), completeDate: iso(at(1 + i, 20)) }))
  expect(comparable(many, 0, at(20, 0)).fit.map(s => s.name)).toEqual(['S3', 'S4', 'S5', 'S6', 'S7', 'S8'])
})

test('evolution: the team without names, each person with only their own work', () => {
  const lines = [
    line23(at(2, 10), 'KAN-1', 5), line23(at(2, 11), 'KAN-1', 2, 'Rui'),
    line23(at(4, 10), 'KAN-1', 10), line23(at(5, 10), 'KAN-2', 4),
  ]
  const all = [S22, S23]
  const raws = [[issue('KAN-1', [S22, S23], at(7, 9))], [issue('KAN-1', [S22, S23], at(7, 9)), issue('KAN-2', [S23], at(6, 9)), issue('KAN-3', [S23], at(6, 9))]]
  const periods = all.map((s, i) => { const span = sprintSpan(all, s, at(20, 0)); const raw = raws[i]!; return { id: s.id, raw, startDate: s.startDate!, name: s.name, span, issues: (raw as never[]).map(sprintIssue), rows: daysFrom(lines, span) } })
  const team = evolutionReport(periods, [], at(1, 9), 'app', 'https://x.atlassian.net', false)
  expect(team.who.map(w => [w.name, w.sprints.map(s => s.name)])).toEqual([['', ['Sprint 22', 'Sprint 23']]])
  expect(JSON.stringify(team)).not.toMatch(/Ana|Rui/)
  // The same figures as the sprint report: KAN-1 had cost $7 before Sprint 23.
  expect(team.who[0]!.sprints[1]!.tasks.find(t => t.key === 'KAN-1')).toMatchObject({ isDone: true, before: 7 })
  const people = evolutionReport(periods, [], at(1, 9), 'app', 'https://x.atlassian.net', true)
  // Rui had no work in Sprint 23, so it isn't there: not a zero.
  expect(people.who.map(w => [w.name, w.sprints.map(s => [s.name, s.rows.reduce((n, r) => n + r[3], 0)])])).toEqual([
    ['Ana', [['Sprint 22', 5], ['Sprint 23', 14]]], ['Rui', [['Sprint 22', 2]]],
  ])
  expect(people.who[0]!.sprints[1]!.tasks.find(t => t.key === 'KAN-1')!.before).toBe(5)
  // Rui cost far more and wrote first: still in name order, here and in a sprint's own page by person.
  const dear = periods.map(p => ({ ...p, rows: [...daysFrom([line23(p.span.from + 1, 'KAN-1', 500, 'Rui')], p.span), ...p.rows] }))
  expect(evolutionReport(dear, [], at(1, 9), 'app', '', true).who.map(w => w.name)).toEqual(['Ana', 'Rui'])
  expect(peopleReport(sprintReport(dear[1]!, [], 'app', ''), dear[1]!.rows).people.map(w => w.name)).toEqual(['Ana', 'Rui'])
})

test('a month, for a team without sprints', () => {
  const now = at(15, 12)
  const m = { year: 2026, month: 11 }
  const rows = daysFrom([line23(at(4, 1), 'KAN-1', 10), line23(at(5, 1), 'No ticket', 5), line23(new Date(2026, 10, 30).getTime(), 'KAN-1', 7)], monthSpan(m, now))
  const open = { key: 'KAN-2', summary: 'Open', stage: 'doing' as const, doingSince: at(2, 1) }
  const d = monthReport({ name: 'December 2026', span: monthSpan(m, now), rows, issues: [{ key: 'KAN-1', summary: 'One', stage: 'done', doneAt: at(6, 1) }, open, { key: 'KAN-3', stage: 'done', doneAt: new Date(2026, 10, 2).getTime() }] }, [], new Map([['KAN-1', 17]]), 'app', '')
  expect(d.tasks).toEqual([{ key: 'KAN-1', title: 'One', isDone: true, total: 17 }, { key: 'KAN-2', title: 'Open', isDone: false, since: '2026-12-02' }])
  expect(d.history[0]).toMatchObject({ usd: 15, on: 10, isOpen: true })
  expect(monthSpan({ year: 2026, month: 10 }, now).isOpen).toBe(false)
})

const REPORT_FILES = () => new Map([['/work/app/.pigment/config.json', JSON.stringify({ version: 1, storage: 'cloud', serverUrl: 'https://pigment-app.team.workers.dev' })], ['/home/t/.pigment/keys/pigment-app.team.workers.dev.txt', 'k3y-0123456789abcdef\n']])
const jira23 = (tool: string, args: Record<string, unknown>) => {
  if (tool === 'getAccessibleAtlassianResources') return [{ id: 'cloud-1', url: 'https://team.atlassian.net' }]
  const jql = String(args.jql)
  const issues = [issue('KAN-55', [S23], at(6, 9), 'Invite link'), issue('KAN-60', [S24], undefined, 'Share')]
  if (/sprint = 68/.test(jql)) return { issues: [issues[0]] }
  if (/sprint = 69|openSprints/.test(jql)) return { issues: [issues[1]] }
  if (/sprint = "Sprint 7"/.test(jql)) return undefined
  return { issues }
}
const days23: DayRow[] = [
  { day: '2026-12-04', ticket: 'KAN-55', model: 'claude-opus-5-5', person: 'Ana', usd: 12.5, prompts: 3, input: 1, output: 1, cacheRead: 8, cacheWrite: 0, activeMs: H1 },
  { day: '2026-12-05', ticket: 'No ticket', model: 'claude-opus-5-5', person: 'Rui', usd: 2.5, prompts: 1, input: 1, output: 1, cacheRead: 8, cacheWrite: 0, activeMs: H1 },
]

test('/pigment sprint 23 writes and opens the report, any time; people is its own private file', async ($, on) => {
  const files = REPORT_FILES()
  const runs: { argv: string[]; stdin?: string }[] = []
  const posts: string[] = []
  engine(on, 'KAN-55-invite', { usd: 0, percent: 10 }, files, posts, {
    now: at(15, 12), runs, mcp: { server: 'atl', call: jira23 },
    fetch: url => (url.includes('/v1/days') ? days23 : []),
  })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  const r = await $.command.run({ command: 'pigment', args: 'Sprint 23 resume' } as never) as { text?: string }
  expect(r.text).toBe("Sprint 23 is open in your browser. It's saved in /work/app/.pigment/sprints/sprint-23.html.")
  const page = JSON.parse((files.get('/work/app/.pigment/sprints/sprint-23.html') ?? '').replace('PAGE LOOK ', ''))
  expect(page.history.at(-1)).toMatchObject({ name: 'Sprint 23', usd: 15, on: 12.5, done: 1, tasks: 1 })
  expect(JSON.stringify(page)).not.toMatch(/Ana|Rui/)
  expect(posts.some(p => p.includes(`/v1/days?from=${at(3, 3)}&to=${at(8, 15)}&tz=`))).toBe(true)
  expect(runs.at(-1)!.argv.at(-1)).toBe('/work/app/.pigment/sprints/sprint-23.html')
  const md = files.get('/work/app/.pigment/sprints/sprint-23.md') ?? ''
  expect(md).toMatch(/\*\*On its tasks:\*\* \$12\.50\. \*\*Outside them:\*\* \$2\.50/)
  expect(md).toMatch(/\*\*Tasks:\*\* 1, 1 done/)
  expect(md).toMatch(/\| Person \| Cost .*\| Tasks \| Done \| Models \|/)
  expect(md).toMatch(/\| Ana \| \$12\.50 .*\| 1 \| 1 \|/)

  const who = await $.command.run({ command: 'pigment', args: 'sprint 23 people' } as never) as { text?: string }
  expect(who.text).toMatch(/^Cost by person for Sprint 23 is open in your browser\. It's saved in \/home\/t\/\.pigment\/reports\/app-sprint-23-people\.html\.$/)
  const saved = runs.find(x => x.argv.at(-1)!.endsWith('/app-sprint-23-people.html'))!
  expect(saved.argv[2]).toMatch(/^umask 077;/)
  expect(saved.stdin).toMatch(/"name":"Ana"/)
  expect([...files.keys()].some(k => k.startsWith('/work/app') && /people/.test(k))).toBe(false)

  const month = await $.command.run({ command: 'pigment', args: 'month' } as never) as { text?: string }
  expect(month.text).toMatch(/^December 2026 so far is open in your browser/)
  const missing = await $.command.run({ command: 'pigment', args: 'sprint 7' } as never) as { text?: string }
  expect(missing.text).toBe("I can't find Sprint 7 in Jira.")
})

test('/pigment evolution is the team; people is one private page for every developer; no command takes a name', async ($, on) => {
  const files = REPORT_FILES()
  const runs: { argv: string[]; stdin?: string }[] = []
  let first: number | undefined = at(2, 1)
  engine(on, 'KAN-55-invite', { usd: 0, percent: 10 }, files, [], {
    now: at(15, 12), runs, mcp: { server: 'atl', call: jira23 },
    fetch: url => url.includes('/v1/days') ? days23 : url.endsWith('/v1/tasks') ? [{ ticket: 'KAN-55', usd: 1, prompts: 1, lastAt: 1, firstAt: first }] : [],
  })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  const ask = async (args: string) => (await $.command.run({ command: 'pigment', args } as never) as { text?: string }).text
  expect(await ask('evolution')).toBe("The team's evolution is open in your browser. It's saved in /work/app/.pigment/sprints/evolution.html.")
  const page = files.get('/work/app/.pigment/sprints/evolution.html') ?? ''
  expect(page).toMatch(/"name":"Sprint 23".*"name":"Sprint 24"/)
  expect(page).not.toMatch(/Ana|Rui/)

  expect(await ask('evolution people')).toBe("Each developer's evolution is open in your browser. It's saved in /home/t/.pigment/reports/app-evolution-people.html.")
  const saved = runs.find(x => x.argv.at(-1)!.endsWith('/app-evolution-people.html'))!
  expect(saved.argv[2]).toMatch(/^umask 077;/)
  expect(saved.stdin).toMatch(/"name":"Ana".*"name":"Rui"/)
  expect([...files.keys()].some(k => k.startsWith('/work/app') && /people/.test(k))).toBe(false)

  expect(await ask('evolution ana')).toMatch(/^There are two: /)
  first = at(14, 1)
  expect(await ask('evolution')).toMatch(/^No sprint has been counted from its first day yet/)
  first = undefined
  expect(await ask('evolution')).toBe("I haven't counted anything in this project yet.")
})

test('an out-of-date team server: the report says so, and the panel updates it in one press', async ($, on) => {
  let isOld = true
  const ran: string[][] = []
  engine(on, 'KAN-55-invite', { usd: 0, percent: 10 }, REPORT_FILES(), [], {
    now: at(15, 12), mcp: { server: 'atl', call: jira23 }, fetch: url => (url.includes('/v1/days') && isOld ? 404 : []),
    setup: argv => { ran.push(argv); return tries++ === 0 ? { exitCode: 1, stderr: 'Logging in…\nYou are not logged in to the Cloudflare account this server is on.\n' } : (isOld = false, { exitCode: 0 }) },
  })
  let tries = 0
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  const r = await $.command.run({ command: 'pigment', args: 'sprint 23' } as never) as { text?: string }
  expect(r.text).toBe("Your team server is out of date, so I can't make this report yet. Pigment's panel has a button to update it.")

  const ui = await $.ui.mount({ ...pane('Pigment · app · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^Your team server needs an update$/ })).toBeTruthy()
  await ui.press({ key: 'server-update' })
  expect(ran[0]!.slice(2)).toEqual(['--project', '/work/app'])
  expect(await ui.find({ type: 'Text', text: /^I couldn't update the server$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^You are not logged in to the Cloudflare account this server is on\.$/ })).toBeTruthy()
  await ui.press({ key: 'server-update' })
  expect(ran.length).toBe(2)
  expect(await ui.find({ type: 'Text', text: /^Your team server is up to date$/ })).toBeTruthy()
  await ui.press({ key: 'server-done' })
  expect(await ui.find({ type: 'Text', text: /team server/ })).toBeFalsy()
  await ui.unmount()
  const again = await $.command.run({ command: 'pigment', args: 'sprint 23' } as never) as { text?: string }
  expect(again.text).not.toMatch(/out of date/)
})

test('"Not now" puts the server update away until a report needs it again', async ($, on) => {
  engine(on, 'KAN-55-invite', { usd: 0, percent: 10 }, REPORT_FILES(), [], {
    now: at(15, 12), mcp: { server: 'atl', call: jira23 }, fetch: url => (url.includes('/v1/days') ? 404 : []),
  })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'pigment', args: 'sprint 23' } as never)
  const ui = await $.ui.mount({ ...pane('Pigment · app · Your work'), surface: 'desktop' })
  await ui.press({ key: 'server-later' })
  expect(await ui.find({ type: 'Text', text: /^Your team server needs an update$/ })).toBeFalsy()
  await $.command.run({ command: 'pigment', args: 'sprint 23' } as never)
  expect(await ui.find({ type: 'Text', text: /^Your team server needs an update$/ })).toBeTruthy()
  await ui.unmount()
})

test('the sprint view: No ticket counts from the sprint\'s start, and the reports are always there', { options: { role: 'manager' } }, async ($, on) => {
  engine(on, 'KAN-60-share', { usd: 0, percent: 10 }, REPORT_FILES(), [], {
    now: at(15, 12), mcp: { server: 'atl', call: jira23 },
    fetch: url => url.includes('/v1/days') ? [{ ...days23[0]!, ticket: 'KAN-60', usd: 8 }, days23[1]!]
      : url.endsWith('/v1/tasks') ? [{ ticket: 'KAN-60', usd: 8, prompts: 1, lastAt: 1 }, { ticket: 'No ticket', usd: 96.08, prompts: 119, lastAt: 1 }] : [],
  })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'pigment', args: '' } as never)
  const ui = await $.ui.mount({ ...pane('Pigment · app · Sprint 24'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^\$10\.50$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /96\.08|104\.08/ })).toBeFalsy()
  for (const key of ['report-now', 'report-last', 'report-month', 'report-people', 'report-evolution', 'report-evolution-people']) expect(await ui.find({ type: 'Button', key })).toBeTruthy()
  await ui.unmount()
})

test('the title names the project, then the view', () => {
  expect(paneTitle('developer', '/Users/ana/Brush')).toBe('Pigment · Brush · Your work')
  expect(paneTitle('manager', '/Users/ana/Brush/', 'Sprint 22')).toBe('Pigment · Brush · Sprint 22')
  expect(paneTitle('manager', '/Users/ana/brush-frame')).toBe('Pigment · brush-frame · The sprint')
  expect(paneTitle('developer', '')).toBe('Pigment · Your work')
})

test('cost per person over the sprint\'s tasks, in the summary', () => {
  const H = 3_600_000
  const line = (person: string, ticket: string, usd: number, model = 'claude-opus-5-5') => ({ at: 0, session: 's', person, ticket, usd, input: 100, output: 50, cacheRead: 800, cacheWrite: 50, activeMs: H, model })
  const rows = peopleFrom([line('Ana', 'KAN-55', 4), line('Ana', 'KAN-55', 6), line('Ana', 'KAN-88', 1, 'claude-sonnet-5-5'), line('Rui', 'KAN-88', 20), line('Rui', 'KAN-1', 99)])
  expect(rows.find(r => r.person === 'Ana' && r.ticket === 'KAN-55')).toEqual({ person: 'Ana', ticket: 'KAN-55', model: 'claude-opus-5-5', usd: 10, prompts: 2, input: 200, output: 100, cacheRead: 1600, cacheWrite: 100, activeMs: 2 * H })
  // KAN-1 is not in this sprint, so Rui's $99 on it doesn't count.
  const people = peopleCost(rows, ['KAN-55', 'KAN-88'])
  expect(people.map(p => [p.person, p.usd, p.prompts, p.tasks, p.tokens, p.cacheRead])).toEqual([
    ['Ana', 11, 3, 2, 3000, 2400],
    ['Rui', 20, 1, 1, 1000, 800],
  ])
  const tasks = [{ ticket: 'KAN-55', usd: 10, prompts: 2, lastAt: 0 }, { ticket: 'KAN-88', usd: 21, prompts: 2, lastAt: 0 }]
  const opts = { hasEnded: true, writtenAt: 0 }
  const sum = summaryMarkdown('Sprint 21', tasks, { ...opts, people })
  expect(sum.text).toMatch(/## By person/)
  expect(sum.text).toMatch(/\| Rui \| \$20\.00 \| 1k \| 80% \| 1 \| 1h \| 1 \| Opus 5\.5 \|/)
  expect(sum.text).toMatch(/\| Ana \| \$11\.00 \| 3k \| 80% \| 3 \| 3h \| 2 \| Opus 5\.5 91% · Sonnet 5\.5 9% \|/)
  expect(sum.text.indexOf('| Ana')).toBeLessThan(sum.text.indexOf('| Rui'))
  expect(summaryMarkdown('Sprint 21', tasks, { ...opts, people: null }).text).toMatch(/couldn't get the cost per person/)
  expect(summaryMarkdown('Sprint 21', tasks, opts).text).not.toMatch(/By person/)
})

test('people are listed by name, whoever cost, worked or did the most', () => {
  const H = 3_600_000, now = 100 * H
  // Each number puts them in another order than their names do.
  const people = [{ person: 'Rui', usd: 90, n: 3 }, { person: 'Ana', usd: 5, n: 1 }, { person: 'Zé', usd: 200, n: 5 }, { person: 'Eva', usd: 40, n: 4 }]
  const names = ['Ana', 'Eva', 'Rui', 'Zé']
  const lines = people.flatMap(p => Array.from({ length: p.n }, (_, i) => ({ at: 1, session: p.person, person: p.person, ticket: `KAN-${i}`, usd: p.usd / p.n, input: 1, output: 1, cacheRead: 0, cacheWrite: 0, activeMs: p.n * H, model: 'claude-opus-5-5' })))
  const cost = peopleCost(peopleFrom(lines), ['KAN-0', 'KAN-1', 'KAN-2', 'KAN-3', 'KAN-4'])
  expect(cost.map(p => p.person)).toEqual(names)
  const { text } = summaryMarkdown('Sprint 23', [], { hasEnded: true, writtenAt: 0, people: cost })
  expect(text.split('\n').map(l => /^\| (Ana|Eva|Rui|Zé) \|/.exec(l)?.[1]).filter(Boolean)).toEqual(names)

  const open = (minutes: number) => people.map(p => ({ session: p.person, person: p.person, ticket: 'KAN-1', usd: p.usd, lastAt: now - minutes * 60_000 - p.n * 60_000 }))
  expect(liveFrom(open(0), now).map(s => s.person)).toEqual(names)
  expect(teamNow(open(0)).map(s => s.person)).toEqual(names)
  expect(quietFrom(open(60), now).map(s => s.person)).toEqual(names)
  // One person's own sessions: the latest first at work, the longest quiet first.
  const two = (a: number, b: number) => [a, b].map(m => ({ session: String(m), person: 'Ana', ticket: 'KAN-1', usd: 1, lastAt: now - m * 60_000 }))
  expect(liveFrom(two(5, 2), now).map(s => s.session)).toEqual(['2', '5'])
  expect(quietFrom(two(60, 90), now).map(s => s.session)).toEqual(['90', '60'])
})

test('a task in Testing: offer to log the worked time, then log it in Jira', {
  options: { jiraSite: 'team.atlassian.net', jiraEmail: 'ana@example.com', jiraToken: 't' },
}, async ($, on) => {
  const posts: string[] = []
  const store = engine(on, 'KAN-55-invite', { usd: 0, percent: 10 }, new Map(), posts, {
    now: Date.UTC(2026, 10, 20, 18),
    fetch: url => (url.endsWith('/issue/KAN-55?fields=status') ? { fields: { status: { name: 'Testing', statusCategory: { key: 'indeterminate' } } } } : {}),
  })
  store.set('migrated:/work/app', true)
  store.set('ledger:/work/app', { tasks: { 'KAN-55': { ticket: 'KAN-55', usd: 4, prompts: 10, lastAt: 0, activeMs: 5 * 3_600_000 + 10 * 60_000 } }, sessions: {} })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^KAN-55 is in Testing$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^Log the 5h 10m you worked on it in Jira\?$/ })).toBeTruthy()
  await ui.press({ key: 'log-it' })
  const log = posts.find(p => p.includes('/rest/api/3/issue/KAN-55/worklog '))
  expect(log).toBeTruthy()
  const body = JSON.parse(log!.slice(log!.indexOf(' ') + 1))
  expect(body.timeSpentSeconds).toBe(18_600)
  expect(store.get('logged:/work/app:KAN-55')).toBe(5 * 3_600_000 + 10 * 60_000)
  expect(await ui.find({ type: 'Text', text: /is in Testing/ })).toBeFalsy()
  await ui.unmount()
})

test('a manager doing a task gets the offer to log the time too', {
  options: { role: 'manager', jiraSite: 'team.atlassian.net', jiraEmail: 'ana@example.com', jiraToken: 't' },
}, async ($, on) => {
  const posts: string[] = []
  const store = engine(on, 'KAN-55-invite', { usd: 0, percent: 10 }, new Map(), posts, {
    now: Date.UTC(2026, 10, 20, 18),
    fetch: url => (url.endsWith('/issue/KAN-55?fields=status') ? { fields: { status: { name: 'Testing', statusCategory: { key: 'indeterminate' } } } } : {}),
  })
  store.set('migrated:/work/app', true)
  store.set('ledger:/work/app', { tasks: { 'KAN-55': { ticket: 'KAN-55', usd: 4, prompts: 10, lastAt: 0, activeMs: 40 * 60_000 } }, sessions: {} })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...pane('Pigment · app · The sprint'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^The team now$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^KAN-55 is in Testing$/ })).toBeTruthy()
  await ui.press({ key: 'log-it' })
  expect(posts.some(p => p.includes('/rest/api/3/issue/KAN-55/worklog '))).toBe(true)
  await ui.unmount()
})

test('Not now is remembered; the offer is only for the task this session is on', {
  options: { jiraSite: 'team.atlassian.net', jiraEmail: 'ana@example.com', jiraToken: 't' },
}, async ($, on) => {
  const M = 60_000
  expect(logOfferMs(27 * M, 0, undefined)).toBe(27 * M)
  expect(logOfferMs(27 * M, 25 * M, undefined)).toBeUndefined() // under 5m left to log
  expect(logOfferMs(27 * M, 0, 27 * M)).toBeUndefined()         // declined at this much
  expect(logOfferMs(31 * M, 0, 27 * M)).toBeUndefined()
  expect(logOfferMs(32 * M, 0, 27 * M)).toBe(32 * M)              // 5m more since: ask again

  const branch = { name: 'KAN-55-invite' }
  const store = engine(on, branch, { usd: 0, percent: 10 }, new Map(), [], {
    now: Date.UTC(2026, 10, 20, 18),
    fetch: url => (url.includes('/issue/KAN-55?fields=status') ? { fields: { status: { name: 'Done', statusCategory: { key: 'done' } } } } : { fields: { status: { name: 'In Development', statusCategory: { key: 'indeterminate' } } } }),
  })
  store.set('migrated:/work/app', true)
  store.set('ledger:/work/app', { tasks: { 'KAN-55': { ticket: 'KAN-55', usd: 4, prompts: 10, lastAt: 0, activeMs: 27 * M } }, sessions: {} })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  let ui = await $.ui.mount({ ...pane('Pigment · app · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^KAN-55 is in Done$/ })).toBeTruthy()
  await ui.press({ key: 'log-later' })
  expect(store.get('logDeclined:/work/app:KAN-55')).toBe(27 * M)
  await ui.unmount()
  // Pigment reloads: the same session starts again, and the offer stays away.
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  ui = await $.ui.mount({ ...pane('Pigment · app · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /is in Done/ })).toBeFalsy()
  await ui.unmount()
})

test('between tasks the offer to log a finished task stays; starting another task moves it on', {
  options: { jiraSite: 'team.atlassian.net', jiraEmail: 'ana@example.com', jiraToken: 't' },
}, async ($, on) => {
  const branch = { name: 'KAN-55-invite' }
  const store = engine(on, branch, { usd: 0, percent: 10 }, new Map(), [], {
    now: Date.UTC(2026, 10, 20, 18),
    fetch: url => (url.includes('/issue/KAN-55?fields=status') ? { fields: { status: { name: 'Done', statusCategory: { key: 'done' } } } } : { fields: { status: { name: 'In Development', statusCategory: { key: 'indeterminate' } } } }),
  })
  let moveTo: string | undefined
  on('tool.run', () => { if (moveTo) branch.name = moveTo; return { result: '' } as never })
  store.set('migrated:/work/app', true)
  store.set('ledger:/work/app', { tasks: { 'KAN-55': { ticket: 'KAN-55', usd: 4, prompts: 10, lastAt: 0, activeMs: 27 * 60_000 } }, sessions: {} })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  const offer = async () => {
    const ui = await $.ui.mount({ ...pane('Pigment · app · Your work'), surface: 'desktop' })
    const found = await ui.find({ type: 'Text', text: /^KAN-55 is in Done$/ })
    await ui.unmount()
    return found
  }
  expect(await offer()).toBeTruthy()
  // Back to develop: no task now, so the finished one's time can still be logged.
  moveTo = 'develop'
  await $.tool.call({ tool: 'Bash', command: 'git switch develop' } as never)
  await $.prompt.submit({ text: 'Between tasks' } as never)
  expect(await offer()).toBeTruthy()
  // A reload between tasks keeps it too.
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  expect(await offer()).toBeTruthy()
  // The next task starts: the offer moves on.
  moveTo = 'KAN-77-next'
  await $.tool.call({ tool: 'Bash', command: 'git switch -c KAN-77-next' } as never)
  expect(await offer()).toBeFalsy()
})

test('when the open sprint changes, the ended one gets its summary file', {
  options: { role: 'manager', jiraSite: 'team.atlassian.net', jiraProject: 'KAN', jiraEmail: 'm@example.com', jiraToken: 't' },
}, async ($, on) => {
  const files = new Map<string, string>()
  const store = engine(on, 'develop', { usd: 0, percent: 10 }, files, [], {
    now: Date.UTC(2026, 10, 18, 9),
    fetch: url => url.includes('/board?') ? { values: [{ id: 7 }] }
      : url.includes('/sprint?state=active') ? { values: [{ id: 22, name: 'Sprint 22' }] }
      : url.includes('/sprint/21/issue') ? { issues: [{ key: 'KAN-55', fields: { summary: 'Invite link', status: { statusCategory: { key: 'done' } }, resolutiondate: '2026-11-15T10:00:00.000Z' } }] }
      : { issues: [] },
  })
  store.set('migrated:/work/app', true)
  store.set('ledger:/work/app', { tasks: { 'KAN-55': { ticket: 'KAN-55', usd: 10, prompts: 30, lastAt: 0, activeMs: 5 * 3_600_000 } }, sessions: {} })
  store.set('sprintSeen:/work/app', { id: 21, name: 'Sprint 21', startDate: '2026-11-03T09:00:00.000Z', endDate: '2026-11-17T18:00:00.000Z' })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'pigment', args: '' } as never)

  const md = files.get('/work/app/.pigment/sprints/sprint-21.md') ?? ''
  expect(md).toMatch(/^# Sprint 21\n/)
  expect(md).toMatch(/\$10\.00/)
  expect(store.get('summarized:/work/app:21')).toBe(true)
  const ui = await $.ui.mount({ ...pane('Pigment · The sprint'), surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^Sprint 21 has ended$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^\$10\.00 · 30 prompts · 5h worked$/ })).toBeTruthy()
  await ui.unmount()
})


test('long lists show three rows, then Show more', { options: { role: 'manager' } }, async ($, on) => {
  const store = engine(on, 'develop', { usd: 0, percent: 10 })
  store.set('migrated:/work/app', true)
  const tasks = Object.fromEntries([1, 2, 3, 4, 5].map(n => [`KAN-${n}`, { ticket: `KAN-${n}`, usd: n, prompts: 1, lastAt: 1_000_000, activeMs: 60_000 * n }]))
  store.set('ledger:/work/app', { tasks, sessions: {} })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'pigment', args: '' } as never)
  const ui = await $.ui.mount({ ...pane('Pigment · The sprint'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^KAN-1$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^\$5\.00$/ })).toBeFalsy()  // By task shows three
  expect(await ui.find({ type: 'Button', key: 'fold-tasks' })).toBeTruthy()
  await ui.press({ key: 'fold-tasks' })
  expect(await ui.find({ type: 'Text', text: /^\$5\.00$/ })).toBeTruthy()
  await ui.unmount()
})

test('a manager without the key sees Connect to the team server, not Developer setup', { options: { role: 'manager' } }, async ($, on) => {
  const files = new Map([['/work/app/.pigment/config.json', JSON.stringify({ version: 1, storage: 'cloud', serverUrl: 'https://pigment.team.example' })]])
  engine(on, 'develop', { usd: 0, percent: 10 }, files)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'pigment', args: '' } as never)
  const ui = await $.ui.mount({ ...pane('Pigment · The sprint'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^Connect to the team server$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^Developer setup$/ })).toBeFalsy()
  await ui.unmount()
})

test('the manager view also offers a fresh start when its own conversation grows long', { options: { role: 'manager' } }, async ($, on) => {
  const cost = { usd: 0.5, percent: 30 }
  const store = engine(on, 'KAN-88-share', cost)
  store.set('migrated:/work/app', true)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'Plan the sprint' } as never)
  cost.usd = 0.9
  cost.percent = 72
  await $.turn.complete(finish)
  await $.command.run({ command: 'pigment', args: '' } as never)
  const ui = await $.ui.mount({ ...pane('Pigment · The sprint'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /grown long/ })).toBeTruthy()
  expect(await ui.find({ type: 'Button', key: 'optimize' })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^This session$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^\$0\.90$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^Conversation 72% full/ })).toBeTruthy()
  await ui.unmount()
})

test('Start fresh with a summary is always there once there is a prompt, in both views', async ($, on) => {
  const cost = { usd: 0.1, percent: 20 }
  const store = engine(on, 'KAN-88-share', cost)
  store.set('migrated:/work/app', true)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  const ui0 = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'desktop' })
  expect(await ui0.find({ type: 'Button', key: 'optimize-anyway' })).toBeTruthy() // there from the start
  await ui0.unmount()
  await $.prompt.submit({ text: 'Hi' } as never)
  cost.usd = 0.2
  await $.turn.complete(finish)
  const ui = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'terminal' })
  expect(await ui.find({ type: 'Button', key: 'optimize-anyway' })).toBeTruthy()
  expect(await ui.find({ type: 'Button', key: 'optimize' })).toBeFalsy()
  await ui.unmount()
})

test('each view opens with its figure and name', { options: { role: 'manager' } }, async ($, on) => {
  const svg = figureSvg('manager')
  expect(svg.startsWith('<svg')).toBe(true)
  expect(svg).toMatch(/fill="#5b7fd4"/) // the magnifying glass
  expect(figureSvg('developer')).toMatch(/fill="#f2f0ea"/) // the laptop
  const t = figureCells('developer')
  expect([t.columns, t.rows]).toEqual([18, 7])
  expect(atob(t.cells).length).toBe(18 * 7 * 12)

  const store = engine(on, 'develop', { usd: 0, percent: 10 })
  store.set('migrated:/work/app', true)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'pigment', args: '' } as never)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...pane('Pigment · The sprint'), surface })
    expect(await ui.find({ type: 'Text', text: /^The sprint$/ })).toBeTruthy()   // the figure, then the view's title
    expect(await ui.find({ type: surface === 'desktop' ? 'Svg' : 'Raster' } as never)).toBeTruthy()
    await ui.unmount()
  }
})

test('under the manager, one developer figure per person working on the project, the manager too', { options: { role: 'manager' } }, async ($, on) => {
  const NOW = 50_000_000
  const M = 60_000
  expect(teamNow([
    { session: 'a', person: 'Ana', ticket: 'KAN-1', usd: 1, lastAt: NOW },
    { session: 'r1', person: 'Rui', ticket: 'KAN-2', usd: 1, lastAt: NOW - 5 * M, model: 'claude-opus-5-5' },
    { session: 'r2', person: 'Rui', ticket: 'KAN-3', usd: 1, lastAt: NOW - M },
    { session: 'me', person: 'Olegário', ticket: 'KAN-9', usd: 1, lastAt: NOW },
    { session: 'me2', person: 'Olegário', ticket: NO_TICKET, usd: 1, lastAt: NOW },
    { session: 'b', person: 'Bia', ticket: NO_TICKET, usd: 1, lastAt: NOW },
  ]).map(d => `${d.person} ${d.tickets.join(',')} ${d.model ?? ''}`.trim())).toEqual([
    'Ana KAN-1', `Bia ${NO_TICKET}`, 'Olegário KAN-9', 'Rui KAN-3,KAN-2 claude-opus-5-5',
  ])

  const store = engine(on, 'develop', { usd: 0, percent: 10 }, new Map(), [], { now: NOW })
  store.set('migrated:/work/app', true)
  store.set('ledger:/work/app', { tasks: {}, sessions: {
    a: { session: 'a', person: 'Ana', ticket: 'KAN-1', usd: 1, lastAt: NOW - 2 * M },
    r: { session: 'r', person: 'Rui', ticket: 'KAN-2', usd: 2, lastAt: NOW - M },
    gone: { session: 'gone', person: 'Bia', ticket: 'KAN-4', usd: 3, lastAt: NOW - 30 * M },
    closed: { session: 'closed', person: 'Leo', ticket: 'KAN-5', usd: 3, lastAt: NOW - M, endedAt: NOW - M },
  } })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'pigment', args: '' } as never)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...pane('Pigment · The sprint'), surface })
    expect(await ui.find({ type: 'Text', text: /^Ana$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^Rui$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^Bia$/ })).toBeFalsy()  // stopped working a while ago
    expect(await ui.find({ type: 'Text', text: /^The team now$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^Leo$/ })).toBeFalsy()  // closed the session
    expect(await ui.find({ type: 'Text', text: /^KAN-2$/ })).toBeTruthy()
    await ui.unmount()
  }
})


const CLOUD = JSON.stringify({ version: 1, storage: 'cloud', serverUrl: 'https://pigment-brush.team.workers.dev' })

test('the key the setup saved on this computer connects by itself, no card', { options: { role: 'manager' } }, async ($, on) => {
  const files = new Map([['/work/app/.pigment/config.json', CLOUD], ['/home/t/.pigment/keys/pigment-brush.team.workers.dev.txt', 'k3y-0123456789abcdef\n']])
  const posts: string[] = []
  engine(on, 'develop', { usd: 0, percent: 10 }, files, posts)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'pigment', args: '' } as never)
  const ui = await $.ui.mount({ ...pane('Pigment · The sprint'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^Connect to the team server$/ })).toBeFalsy()
  await ui.unmount()
})

test('a developer pastes the team key: checked, saved on this computer, connected', async ($, on) => {
  const files = new Map([['/work/app/.pigment/config.json', CLOUD]])
  const runs: { argv: string[]; stdin?: string }[] = []
  const posts: string[] = []
  engine(on, 'KAN-9-x', { usd: 0, percent: 10 }, files, posts, { fetch: () => [], runs })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^Developer setup$/ })).toBeTruthy()
  await ui.input({ key: 'team-key', text: '  k3y-0123456789abcdef  ' } as never)
  expect(runs.length).toBe(1)
  expect(runs[0]!.stdin).toBe('k3y-0123456789abcdef')       // the key goes in on stdin,
  expect(runs[0]!.argv.join(' ')).not.toMatch(/k3y-/)        // never on the command line
  expect(runs[0]!.argv.at(-1)).toBe('/home/t/.pigment/keys/pigment-brush.team.workers.dev.txt')
  expect(await ui.find({ type: 'Text', text: /^Developer setup$/ })).toBeFalsy()
  await ui.unmount()
})

test('on Windows: the key and a report are kept without a shell, and the page opens', async ($, on) => {
  const files = new Map([...REPORT_FILES(), ['/work/app/.pigment/config.json', CLOUD]])
  for (const k of [...files.keys()]) if (k.startsWith('/home/')) files.delete(k)
  const ran: string[][] = []
  engine(on, 'KAN-9-x', { usd: 0, percent: 10 }, files, [], {
    isWindows: true, now: at(15, 12), mcp: { server: 'atl', call: jira23 }, run: argv => { ran.push(argv); return undefined },
    fetch: url => (url.includes('/v1/days') ? days23 : []),
  })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'desktop' })
  await ui.input({ key: 'team-key', text: 'k3y-0123456789abcdef' } as never)
  // Tried on a Mac or Linux, whose engine takes C:\ for a name in the project: only where it was put matters here.
  const kept = (end: string) => files.get([...files.keys()].find(k => k.endsWith(`C:/Users/t/.pigment/${end}`)) ?? '')
  expect(kept('keys/pigment-brush.team.workers.dev.txt')).toBe('k3y-0123456789abcdef')
  await $.command.run({ command: 'pigment', args: 'sprint 23 people' } as never)
  expect(kept('reports/app-sprint-23-people.html')).toMatch(/"name":"Ana"/)
  expect(ran.some(a => a[0] === 'sh')).toBe(false)
  expect(ran.at(-1)![0]).toBe('powershell.exe')
  expect(ran.at(-1)!.at(-1)).toContain("Invoke-Item -LiteralPath ([Uri]::UnescapeDataString('C%3A%5CUsers%5Ct%2F.pigment%2Freports%2Fapp-sprint-23-people.html'))")
  await ui.unmount()
})

test('"Not now" holds after a reload', async ($, on) => {
  const files = new Map([['/work/app/.pigment/config.json', CLOUD]])
  engine(on, 'KAN-9-x', { usd: 0, percent: 10 }, files)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  let ui = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'desktop' })
  await ui.press({ key: 'storage-later' })
  await ui.unmount()
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true }) // what a reload runs again
  ui = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^Developer setup$/ })).toBeFalsy()
  await ui.unmount()
})

test('a reload keeps the session numbers, so Start fresh stays', async ($, on) => {
  const cost = { usd: 0.1, percent: 20 }
  const store = engine(on, 'KAN-88-share', cost)
  store.set('migrated:/work/app', true)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'Hi' } as never)
  cost.usd = 0.2
  await $.turn.complete(finish)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true }) // the reload runs session.start again
  const ui = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Button', key: 'optimize-anyway' })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /(^| · )1 prompt\b/ })).toBeTruthy()
  await ui.unmount()
})


test('Start fresh: the press returns at once; a continuation is copied to paste, and nothing goes in this box', async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 10, 20, 19, 28) })
  const files = new Map<string, string>()
  let forkPrompt = ''
  let filled = ''
  let copied = ''
  const cost = { usd: 0.1, percent: 20 }
  const store = engine(on, 'KAN-88-share', cost, files, [], { ownClock: true })
  store.set('migrated:/work/app', true)
  on('model.fork', (_, e) => { forkPrompt = (e as unknown as { prompt: string }).prompt; return { value: { isAnswered: true, text: '## Working on\nKAN-88', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } } })
  on('ui.copy', (_, e) => { copied = (e as unknown as { text: string }).text; return { value: { isCopied: true } } })
  on('prompt.fill', (_, e) => { filled = (e as unknown as { text: string }).text; return { isFilled: true } as never })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'Hi' } as never)
  cost.usd = 0.2
  await $.turn.complete(finish)

  const ui = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'desktop' })
  await ui.press({ key: 'optimize-anyway' })
  expect(copied).toBe('')            // the press only started it
  await clock.advance(1)
  expect(forkPrompt).toMatch(/resumed in a new one with nothing lost/)
  expect(forkPrompt).toMatch(/## Also open in this session — every other open topic/)   // nothing dropped
  expect(forkPrompt).toMatch(/not to be started on their own/)                          // nor started by itself
  expect(forkPrompt).toMatch(/## Where things are — repositories, branches, pull requests, tickets/)
  expect(forkPrompt).toMatch(/any key, token or password/)
  expect(files.get('/work/app/.claude/handoffs/2026-11-20-19-28.md')).toBe('## Working on\nKAN-88')
  // The clipboard points at the saved file by its full path; it doesn't carry the summary itself.
  expect(copied).toBe(resumePrompt('/work/app/.claude/handoffs/2026-11-20-19-28.md'))
  expect(copied).toBe("Let's pick up where we left off. Everything is in /work/app/.claude/handoffs/2026-11-20-19-28.md: read it and carry on with the work in progress. The other open topics can wait until I bring them up.")
  expect(copied).not.toMatch(/KAN-88/)
  expect(filled).toBe('')            // never sent into this session
  // Still there for the next time, with the last one named.
  expect(await ui.find({ type: 'Button', key: 'optimize-anyway' })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /last one: \.claude\/handoffs\/2026-11-20-19-28\.md/ })).toBeTruthy()
  await ui.unmount()
})


test('the pane reads the conversation live: a long session shows as long even right after a reload', async ($, on) => {
  const cost = { usd: 57.43, percent: 81 }
  const store = engine(on, 'KAN-461-osm', cost, new Map(), [], { turns: 140 })
  store.set('migrated:/work/app', true)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true }) // nothing counted by this copy yet
  const ui = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^\$57\.43$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /(^| · )140 prompts/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /grown long/ })).toBeTruthy()
  expect(await ui.find({ type: 'Button', key: 'optimize' })).toBeTruthy()
  await ui.unmount()
})

test('pressing Optimize now keeps the card; Not now hides it until the conversation grows', async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 10, 20, 20) })
  const cost = { usd: 30, percent: 81 }
  const store = engine(on, 'KAN-461-osm', cost, new Map(), [], { ownClock: true, turns: 120 })
  store.set('migrated:/work/app', true)
  on('model.fork', () => ({ value: { isAnswered: true, text: '## Working on', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }))
  on('ui.copy', () => ({ value: { isCopied: true } }))
  on('prompt.fill', () => ({ isFilled: true }) as never)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'desktop' })
  await ui.press({ key: 'optimize' })
  await clock.advance(1)
  expect(await ui.find({ type: 'Text', text: /grown long/ })).toBeTruthy() // still there after a press
  await ui.press({ key: 'snooze' })
  expect(await ui.find({ type: 'Text', text: /grown long/ })).toBeFalsy()  // "Not now"
  await ui.unmount()

  cost.percent = 92 // the conversation kept growing
  const again = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'desktop' })
  expect(await again.find({ type: 'Text', text: /grown long/ })).toBeTruthy()
  await again.unmount()
})

test('the climb is measured: the last three prompts against the first three', () => {
  const p = (usd: number) => ({ at: 0, label: 'x', ticket: 'KAN-1', usd, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }) as PromptCost
  expect(climbRatio([p(1), p(1), p(1), p(2)])).toBe(0)                       // too few to say
  expect(climbRatio([p(1), p(1), p(1), p(2), p(2), p(2)])).toBe(2)
  expect(climbRatio([p(0), p(0), p(0), p(2), p(2), p(2)])).toBe(0)           // nothing to compare against
})

test('Jira through the Atlassian connector: no settings, the open sprint and the worklog', { options: { role: 'manager' } }, async ($, on) => {
  const NOW = Date.UTC(2026, 10, 21, 12)
  const H = 3_600_000
  const posts: string[] = []
  const sprint = [{ id: 34, name: 'Sprint 22', state: 'active', startDate: '2026-11-19T12:23:17.794Z', endDate: '2026-11-28T10:41:00.000Z' }]
  const store = engine(on, 'KAN-045-invite', { usd: 0, percent: 10 }, new Map(), posts, { now: NOW, mcp: {
    server: 'claude.ai Atlassian',
    call: (tool, args) => {
      if (tool === 'getAccessibleAtlassianResources') return [{ id: 'cloud-1', url: 'https://team.atlassian.net' }]
      if (tool === 'addWorklogToJiraIssue') return { id: '1' }
      if (tool !== 'searchJiraIssuesUsingJql') return undefined
      if (args.jql === 'project = "KAN"') return { issues: { nodes: [], pageInfo: { hasNextPage: false } } }
      if (args.jql === 'key = KAN-045') return { issues: { nodes: [{ key: 'KAN-045', fields: { status: { name: 'Testing', statusCategory: { key: 'indeterminate' } } } }] } }
      return { issues: { nodes: [
        { key: 'KAN-045', fields: { summary: 'Invite link', status: { statusCategory: { key: 'indeterminate' } }, timeoriginalestimate: 6 * 3600,
          statuscategorychangedate: new Date(NOW - 5 * H).toISOString(), customfield_10020: sprint } },
        { key: 'KAN-10', fields: { summary: 'Later', status: { statusCategory: { key: 'new' } }, customfield_10020: sprint } },
      ], pageInfo: { hasNextPage: false, endCursor: null } } }
    },
  } })
  store.set('migrated:/work/app', true)
  store.set('ledger:/work/app', { tasks: { 'KAN-045': { ticket: 'KAN-045', usd: 10, prompts: 9, lastAt: NOW, activeMs: 5 * H } }, sessions: {} })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'pigment', args: '' } as never)

  const ui = await $.ui.mount({ ...pane('Pigment · Sprint 22'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^Sprint 22 so far$/ })).toBeTruthy()      // the sprint, from the connector
  expect(await ui.find({ type: 'Text', text: /^KAN-045 has used 5h of its 6h\.$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^5h of 6h$/ })).toBeTruthy()
  expect(posts.some(p => p.includes('sprint in openSprints()') && p.includes('"cloudId":"cloud-1"'))).toBe(true)
  expect(posts.some(p => p.includes('/rest/'))).toBe(false)                            // no token, no REST
  expect(store.get('jiraProject:/work/app')).toBe('KAN')                               // from the branch's ticket
  await ui.unmount()
})

test('without the connector or settings, Jira is simply not there', { options: { role: 'manager' } }, async ($, on) => {
  const posts: string[] = []
  const store = engine(on, 'KAN-045-invite', { usd: 0, percent: 10 }, new Map(), posts)
  store.set('migrated:/work/app', true)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'pigment', args: '' } as never)
  const ui = await $.ui.mount({ ...pane('Pigment · The sprint'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^The last two weeks$/ })).toBeTruthy()
  expect(posts.some(p => p.startsWith('mcp '))).toBe(false)
  await ui.unmount()
})

test('connector helpers: find the server, read the reply, the sprint and the project', () => {
  expect(jiraServerFrom([{ name: 'mcp__a__fetch', serverName: 'a' }, { name: 'mcp__061c__searchJiraIssuesUsingJql', serverName: '061c' }])).toBe('061c')
  expect(jiraServerFrom([{ name: 'mcp__a__fetch', serverName: 'a' }])).toBeUndefined()
  expect(mcpJson({ content: [{ type: 'text', text: '{"a":1}' }] })).toEqual({ a: 1 })
  expect(() => mcpJson({ isError: true, content: [{ type: 'text', text: 'no' }] })).toThrow()
  expect(mcpJson({ content: [{ type: 'text', text: '{"a":' }, { type: 'text', text: '1}' }] })).toEqual({ a: 1 })   // a long reply in pieces
  expect(mcpJson({ content: [{ type: 'resource', resource: { text: '{"b":2}' } }] })).toEqual({ b: 2 })
  expect(issuesFrom({ issues: { nodes: [{ key: 'K-1' }], pageInfo: { hasNextPage: true, endCursor: 'c2' } } })).toEqual({ issues: [{ key: 'K-1' }], next: 'c2' })
  expect(issuesFrom({ issues: [{ key: 'K-2' }] }).issues[0]?.key).toBe('K-2')
  expect(openSprintFrom([{ key: 'K-1', fields: { customfield_10020: [{ id: 3, name: 'Sprint 21', state: 'closed' }, { id: 4, name: 'Sprint 22', state: 'active' }] } }])?.name).toBe('Sprint 22')
  expect(projectFrom('KAN-461')).toBe('KAN')
  expect(projectFrom('No ticket')).toBeUndefined()
  expect(timeSpentText(18_600)).toBe('5h 10m')
  expect(timeSpentText(3_600)).toBe('1h')
  expect(timeSpentText(10)).toBe('1m')
})

test('a task in Testing, through the connector: offer, then log the time with no token', async ($, on) => {
  const posts: string[] = []
  const store = engine(on, 'KAN-045-invite', { usd: 0, percent: 10 }, new Map(), posts, { now: Date.UTC(2026, 10, 21, 18), mcp: {
    server: 'claude.ai Atlassian',
    call: (tool, args) => tool === 'getAccessibleAtlassianResources' ? [{ id: 'cloud-1', url: 'https://team.atlassian.net' }]
      : tool === 'addWorklogToJiraIssue' ? { id: '1' }
      : args.jql === 'key = KAN-045' ? { issues: { nodes: [{ key: 'KAN-045', fields: { status: { name: 'Testing', statusCategory: { key: 'indeterminate' } } } }] } }
      : { issues: { nodes: [] } },
  } })
  store.set('migrated:/work/app', true)
  store.set('ledger:/work/app', { tasks: { 'KAN-045': { ticket: 'KAN-045', usd: 4, prompts: 10, lastAt: 0, activeMs: 5 * 3_600_000 } }, sessions: {} })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^KAN-045 is in Testing$/ })).toBeTruthy()
  await ui.press({ key: 'log-it' })
  const log = posts.find(p => p.startsWith('mcp claude.ai Atlassian addWorklogToJiraIssue '))
  expect(log).toBeTruthy()
  expect(JSON.parse(log!.slice(log!.indexOf('{')))).toMatchObject({ cloudId: 'cloud-1', issueIdOrKey: 'KAN-045', timeSpent: '5h' })
  expect(store.get('logged:/work/app:KAN-045')).toBe(5 * 3_600_000)
  await ui.unmount()
})

test('once its task reaches Testing, prompts count apart: to build it, in Testing, and the total', async ($, on) => {
  const cost = { usd: 0, percent: 10 }
  const posts: string[] = []
  const store = engine(on, 'KAN-045-invite', cost, new Map(), posts, { now: Date.UTC(2026, 10, 21, 18), mcp: {
    server: 'claude.ai Atlassian',
    call: (tool, args) => tool === 'getAccessibleAtlassianResources' ? [{ id: 'cloud-1', url: 'https://team.atlassian.net' }]
      : args.jql === 'key = KAN-045' ? { issues: { nodes: [{ key: 'KAN-045', fields: { status: { name: 'Testing', statusCategory: { key: 'indeterminate' } } } }] } }
      : { issues: { nodes: [] } },
  } })
  store.set('migrated:/work/app', true)
  store.set('ledger:/work/app', { tasks: { 'KAN-045': { ticket: 'KAN-045', usd: 4, prompts: 10, lastAt: 0, activeMs: 3_600_000 } }, sessions: {} })
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  const first = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'desktop' })
  expect(await first.find({ type: 'Text', text: /^KAN-045 is in Testing$/ })).toBeTruthy()
  expect(await first.find({ type: 'Text', text: /^In Testing$/ })).toBeFalsy()
  await first.unmount()
  expect(store.get('testing:/work/app:KAN-045')).toBeTruthy()
  await $.prompt.submit({ text: 'The invite link opens the wrong screen' } as never)
  cost.usd = 1.5
  await $.turn.complete(finish)

  const t = (store.get('ledger:/work/app') as Ledger).tasks['KAN-045']!
  expect([t.usd, t.prompts, t.testingUsd, t.testingPrompts]).toEqual([5.5, 11, 1.5, 1])
  const ui = await $.ui.mount({ ...pane('Pigment · Your work'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^Opus 5\.5 · 11 prompts$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^To build it$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^10 prompts · \$4\.00$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^In Testing$/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^1 prompt · \$1\.50$/ })).toBeTruthy()
  await ui.unmount()
})

test('prompts by model; the Testing part reaches the files and the report rows', () => {
  expect(modelLines([
    { ticket: 'A-1', usd: 9, prompts: 4, lastAt: 0, models: { 'claude-opus-5-5': 8, 'claude-sonnet-5-5': 1 }, modelPrompts: { 'claude-opus-5-5': 3, 'claude-sonnet-5-5': 1 } },
    { ticket: 'A-2', usd: 2, prompts: 2, lastAt: 0, models: { 'claude-opus-5-5': 2 }, modelPrompts: { 'claude-opus-5-5': 2 } },
  ])).toEqual(['Opus 5.5 · 5 prompts · $10.00', 'Sonnet 5.5 · 1 prompt · $1.00'])
  const base = { session: 's', person: 'Ana', ticket: 'A-1', input: 0, output: 0, cacheRead: 0, cacheWrite: 0, activeMs: 0, model: 'claude-opus-5-5' }
  const lines = [{ ...base, at: 1, usd: 2 }, { ...base, at: 2, usd: 3, testing: true as const }]
  const task = fromLines(lines).tasks[0]!
  expect([task.prompts, task.testingPrompts, task.testingUsd]).toEqual([2, 1, 3])
  const rows = daysFrom(lines, { from: 0, to: 10, isOpen: false })
  expect(rows.reduce((n, r) => n + (r.testingPrompts ?? 0), 0)).toBe(1)
  expect(costsFrom(rows)[0]).toMatchObject({ prompts: 2, testingPrompts: 1, testingUsd: 3, modelPrompts: { 'claude-opus-5-5': 2 } })
})
