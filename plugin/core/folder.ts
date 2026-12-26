// The numbers in a folder the team already shares: OneDrive, Google Drive, Dropbox or a network drive. The project's
// shared file names the folder Pigment made there; where that is differs from computer to computer, so each keeps its
// own path. Every computer writes only files of its own, so a sync never has two versions of one to settle.
import type { Line } from './lib'
import type { Tool } from './types'
// @ts-ignore plain Node needs the extension; the types come through all the same
import { isFolderId, slug } from './lib.ts'
// @ts-ignore the same
import { inFolder, lastName } from './system.ts'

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

// ── Choosing it: the same from both tools, on every system ────────

/** The files of this computer, as the tool reaches them. */
export type Disk = {
  home: string
  isFolder(path: string): Promise<boolean>
  /** Null when it isn't there. */
  read(path: string): Promise<string | null>
  /** Makes the folders it needs; throws when it couldn't write. */
  write(path: string, text: string): Promise<unknown>
  /** Whether files may be added to a folder. */
  canAddTo(folder: string): Promise<boolean>
}
export type Found = { id: string; path: string; why?: undefined } | { why: string }

const random = (letters: number) => crypto.randomUUID().replace(/-/g, '').slice(0, letters)
const about = "Pigment keeps what this project's AI work costs here: a file per person, month and computer. Only numbers, never what was written."

/**
 * The project's folder, in the one chosen or as the one chosen, remembered on this computer: found by its name, or
 * made there for a project that has none (`id` left out). Or why not, in a sentence.
 */
export async function connectFolder(disk: Disk, chosen: string, project: string, id?: string): Promise<Found> {
  const at = chosen.trim().replace(/^~(?=[\\/])/, () => disk.home)
  if (at === '' || !(await disk.isFolder(at))) return { why: "I can't find that folder on this computer. Nothing changed." }
  const isMarked = async (path: string) => (await disk.read(inFolder(path, FOLDER_MARK))) !== null
  const closed = { why: "I can't write in that folder. Check that you may add files to it, then choose it again." }
  let path = at.replace(/(?<=[^\\/:])[\\/]+$/, ''), name = id ?? ''
  if (!id && (await isMarked(path))) name = lastName(path)
  else if (!id) {
    name = `pigment-${slug(project)}-${random(4)}`
    path = inFolder(path, name)
    try { await disk.write(inFolder(path, FOLDER_MARK), JSON.stringify({ project: name, about }) + '\n') } catch { return closed }
  } else if (await isMarked(inFolder(path, name))) path = inFolder(path, name)
  if (!isFolderId(name) || lastName(path) !== name || !(await isMarked(path))) {
    return { why: `I don't see ${id ?? "the project's folder"} in that folder. Check that it has finished syncing, or ask whoever set up the project which folder it is.` }
  }
  const kept = folderFile(disk.home, name)!
  const computer = parseFolder(await disk.read(kept))?.computer ?? random(6)
  if (!(await disk.canAddTo(path))) return closed
  try { await disk.write(kept, `${path}\n${computer}\n`) } catch { return { why: "I couldn't set up that folder just now. Nothing changed; try again in a moment." } }
  return { id: name, path }
}

/** This computer's own file for lines of one person, month and tool. */
export const sharedPath = (folder: SharedFolder, lines: Line[]): string => inFolder(folder.path, sharedFile(lines[0]!.person, lines[0]!.at, lines[0]!.tool, folder.computer))
