// The numbers in a folder the team already shares: OneDrive, Google Drive, Dropbox or a network drive. The project's
// shared file names the folder Pigment made there; where that is differs from computer to computer, so each keeps its
// own path. Every computer writes only files of its own, so a sync never has two versions of one to settle.
import type { Line } from './lib'
import type { Tool } from './types'
// @ts-ignore plain Node needs the extension; the types come through all the same
import { isFolderId, slug } from './lib.ts'

/** In the project's folder: how a folder is known to be the right one, and to be there at all. */
export const FOLDER_MARK = 'pigment.json'

export type SharedFolder = {
  path: string
  /** Six letters that tell this computer's files from another's of the same person. */
  computer: string
}

/** Where this computer keeps the path, for both tools and every checkout of the project. */
export const folderFile = (home: string | undefined, id: string | undefined): string | null => (home && id ? `${home}/.pigment/folders/${id}.txt` : null)

export function parseFolder(text: string | null): SharedFolder | null {
  const [path = '', computer = ''] = (text ?? '').split('\n').map(l => l.trim())
  return path && /^[0-9a-f]{6}$/.test(computer) ? { path, computer } : null
}

/** This computer's file for a person, a month and a tool. */
export function sharedFile(person: string, at: number, tool: Tool | undefined, computer: string): string {
  return `${slug(person)}-${new Date(at).toISOString().slice(0, 7)}.${computer}${tool === 'codex' ? '.codex' : ''}.jsonl`
}
/** One of Pigment's own files, and not a second copy a sync made beside it, which would count everything twice. */
export const isSharedFile = (name: string): boolean => /^[a-z0-9-]+-\d{4}-\d{2}\.[0-9a-f]{6}(\.codex)?\.jsonl$/.test(name)

// ── What is run on the computer, the same from both tools ─────────

const PROMPT = "Choose the folder your team shares"

/** The computer's own window to choose a folder. Prints the path, or nothing when it was closed; fails where there is none. */
export const PICK_FOLDER = ['sh', '-c', `
if command -v osascript >/dev/null 2>&1; then
  exec osascript -e 'try' -e 'tell me to activate' -e 'POSIX path of (choose folder with prompt "${PROMPT}")' -e 'on error number -128' -e 'return ""' -e 'end try'
elif command -v zenity >/dev/null 2>&1; then
  zenity --file-selection --directory --title='${PROMPT}' 2>/dev/null; [ $? -le 1 ]
else exit 3; fi`]

const FIND = `
random() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \\n'; }
at=$1; name=$2; kind=$3
case "$at" in '~/'*) at="$HOME/\${at#??}" ;; esac
[ "$at" = / ] || at=\${at%/}
[ -d "$at" ] || { echo missing; exit 0; }
if [ "$kind" = new ]; then
  if [ -f "$at/${FOLDER_MARK}" ]; then name=$(basename "$at")
  else
    name="pigment-$name-$(random 2)"
    mkdir "$at/$name" 2>/dev/null || { echo closed; exit 0; }
    printf '{ "project": "%s", "about": "Pigment keeps what this project'"'"'s AI work costs here: a file per person, month and computer. Only numbers, never what was written." }\\n' "$name" > "$at/$name/${FOLDER_MARK}" || { echo closed; exit 0; }
  fi
fi
if [ -f "$at/$name/${FOLDER_MARK}" ]; then at="$at/$name"; fi
[ -f "$at/${FOLDER_MARK}" ] && [ "$(basename "$at")" = "$name" ] || { echo other; exit 0; }
[ -w "$at" ] || { echo closed; exit 0; }
umask 077
kept="$HOME/.pigment/folders/$name.txt"
mkdir -p "$HOME/.pigment/folders"
computer=$(sed -n 2p "$kept" 2>/dev/null)
[ -n "$computer" ] || computer=$(random 3)
printf '%s\\n%s\\n' "$at" "$computer" > "$kept" || exit 1
printf 'ok\\n%s\\n%s\\n' "$name" "$at"`

/** Makes the project's folder inside the one chosen, and remembers it on this computer. */
export const newFolder = (chosen: string, project: string): string[] => ['sh', '-c', FIND, 'sh', chosen.trim(), slug(project), 'new']
/** Finds the project's folder in the one chosen, or as the one chosen. */
export const findFolder = (chosen: string, id: string): string[] => ['sh', '-c', FIND, 'sh', chosen.trim(), id, 'find']

/** What came of it: the folder's name and place, or why not, in a sentence. */
export function folderAnswer(out: string | null, id?: string): { id: string; path: string; why?: undefined } | { why: string } {
  const [said, name = '', path = ''] = (out ?? '').split('\n')
  if (said === 'ok' && isFolderId(name) && path) return { id: name, path }
  if (said === 'missing') return { why: "I can't find that folder on this computer. Nothing changed." }
  if (said === 'closed') return { why: "I can't write in that folder. Check that you may add files to it, then choose it again." }
  if (said === 'other') return { why: `I don't see ${id} in that folder. Check that it has finished syncing, or ask whoever set up the project which folder it is.` }
  return { why: "I couldn't set up that folder just now. Nothing changed; try again in a moment." }
}

/** Adds lines, given as its input, at the end of a file; never where the folder isn't there, as when its drive is off. */
export const addTo = (folder: SharedFolder, lines: Line[]): { argv: string[]; stdin: string } => ({
  argv: ['sh', '-c', `[ -f "$1/${FOLDER_MARK}" ] || exit 1
if [ -s "$1/$2" ] && [ -n "$(tail -c 1 "$1/$2")" ]; then echo >> "$1/$2" || exit 1; fi
cat >> "$1/$2"`, 'sh', folder.path, sharedFile(lines[0]!.person, lines[0]!.at, lines[0]!.tool, folder.computer)],
  stdin: lines.map(l => JSON.stringify(l)).join('\n') + '\n',
})
