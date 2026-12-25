// The panel beside a Codex chat: a small MCP server with one page, "Your work". Both tools are for the page only, so
// the model never sees them, and Codex says which chat each call comes from.
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { figureSvg } from '../core/figures.ts'
import { chooseLocal, closeSetup, readChat, send, settle, startSetup, useCopiedKey } from './store.mjs'
import { handoffRequest, viewFor } from './view.mjs'

const URI = 'ui://pigment/your-work'
const MIME = 'text/html;profile=mcp-app'
const { version } = JSON.parse(readFileSync(new URL('../.codex-plugin/plugin.json', import.meta.url), 'utf8'))
const page = () => readFileSync(new URL('./panel.html', import.meta.url), 'utf8').replace('<!--FIGURE-->', figureSvg('developer', 3))

const TOOLS = [
  {
    name: 'pigment', title: 'Pigment',
    description: 'What this chat, its task and its prompts cost. Opened by the person, beside the chat.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { resourceUri: URI, visibility: ['app'] }, 'openai/ui': { entrypoints: [{ type: 'thread' }] } },
  },
  {
    name: 'pigment_press', title: 'Pigment',
    description: "A button of Pigment's own panel.",
    inputSchema: { type: 'object', properties: { button: { type: 'string', enum: ['local', 'cloud', 'cloud-close', 'key', 'claim', 'optimize'] } }, required: ['button'] },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { visibility: ['app'] } },
  },
]

/** What a button did: a sentence for the person when there is something to say, then the panel as it is now. */
async function press(session, button) {
  const chat = readChat(session)
  if (!chat?.root) return {}
  const place = { root: chat.root, folder: chat.folder }
  if (button === 'local') { chooseLocal(place.root); await send(place); return { said: "Done. I'll keep the numbers in .pigment/ in this project, out of git." } }
  if (button === 'cloud') return { said: startSetup(place.root) }
  if (button === 'cloud-close') { closeSetup(place.root); return {} }
  if (button === 'key') {
    const why = await useCopiedKey(place)
    if (why) return { said: why }
    await send(place)
    return { said: 'Connected.' }
  }
  if (button === 'claim') { settle(session, place, { now: Date.now(), when: 'claim', claim: true }); return {} }
  if (button === 'optimize') return { ask: handoffRequest(place.root, Date.now()) }
  return {}
}

async function answer(method, params) {
  if (method === 'initialize') {
    return {
      protocolVersion: params?.protocolVersion ?? '2025-06-18', serverInfo: { name: 'pigment', title: 'Pigment', version },
      capabilities: { tools: {}, resources: {}, extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [MIME] } } },
    }
  }
  if (method === 'ping') return {}
  if (method === 'tools/list') return { tools: TOOLS }
  if (method === 'resources/list') return { resources: [{ uri: URI, name: 'Pigment', mimeType: MIME }] }
  if (method === 'resources/templates/list') return { resourceTemplates: [] }
  if (method === 'resources/read') return { contents: [{ uri: URI, mimeType: MIME, text: page(), _meta: { 'openai/ui': { availableDisplayModes: ['fullscreen'] } } }] }
  if (method === 'tools/call') {
    const session = params?._meta?.threadId ?? params?._meta?.thread_id
    const did = params?.name === 'pigment_press' ? await press(session, params.arguments?.button) : {}
    let view = await viewFor(session)
    // The server is there: what was waiting for it goes now, not with the next prompt.
    if (view.setup?.is === 'done' && view.waiting > 0) { await send(view.place); view = await viewFor(session) }
    return { content: [{ type: 'text', text: view.isCounted ? `This chat: ${view.chat.usd}` : 'Nothing counted in this chat yet.' }], structuredContent: { ...view, ...did } }
  }
  return null
}

const say = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
createInterface({ input: process.stdin }).on('line', async line => {
  let m
  try { m = JSON.parse(line) } catch { return }
  if (m.id === undefined || !m.method) return
  try {
    const result = await answer(m.method, m.params)
    say(result ? { id: m.id, result } : { id: m.id, error: { code: -32601, message: 'Method not found' } })
  } catch (err) { say({ id: m.id, error: { code: -32603, message: String(err?.message ?? err) } }) }
})
