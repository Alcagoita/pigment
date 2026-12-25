// What only the Claude Code side needs: how it names a prompt. Pure, like the core.

/** A prompt's title in the list: the person's own words, or who sent it when it wasn't them. Never the raw message. */
export function promptTitle(text: string, origin?: { kind: string; server?: string }, isMeta?: boolean): string {
  const kind = origin?.kind ?? ''
  if (kind === 'task-notification' || /^\s*<task-notification\b/.test(text)) return 'News from a background task'
  if (kind === 'channel') return `A message from ${origin?.server ?? 'a channel'}`
  if (/^(peer|peer-send-message|projects-relay|coordinator|observer|observer-activity)$/.test(kind) || /^\s*<agent-message\b/.test(text)) return 'A message from another agent'
  if (isMeta && kind === 'unclassified') return 'A note from Claude Code'
  return text.replace(/\s+/g, ' ').trim().slice(0, 60) || '(no text)'
}
