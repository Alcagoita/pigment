// What differs between a Mac, Windows and Linux, for both tools. Pure: paths, and what to run.

/** A path as Windows writes it: a drive's letter, or a computer on the network. */
export const isWindowsPath = (path: string): boolean => /^[A-Za-z]:([\\/]|$)/.test(path) || path.startsWith('\\\\')

const cutEnd = (path: string) => (isWindowsPath(path) ? path.replace(/[\\/]+$/, '') : path.replace(/\/+$/, ''))

/** The last name in a path; nothing for a drive's root. */
export const lastName = (path: string): string => {
  const p = cutEnd(path)
  return isWindowsPath(p) ? p.split(/[\\/]/).slice(1).pop() ?? '' : p.split('/').pop() ?? ''
}

/** A name in a folder, written with the slashes the folder's path has. */
export const inFolder = (folder: string, name: string): string => cutEnd(folder) + (isWindowsPath(folder) && folder.includes('\\') ? '\\' : '/') + name

/** Whether one path is the other or inside it. Windows takes either slash, and capitals for small letters. */
export function isWithin(path: string, folder: string): boolean {
  const same = (p: string) => (isWindowsPath(p) ? cutEnd(p).replace(/\\/g, '/').toLowerCase() : cutEnd(p))
  const [p, f] = [same(path), same(folder)]
  return p === f || p.startsWith(f + '/')
}

/** Windows' own scripting, there on every Windows. What it prints is escaped, so no letter depends on the computer's language. */
export const powershell = (script: string): string[] => ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script]
/** Stops at the first thing that goes wrong, and says so by its exit. */
const STRICT = `$ErrorActionPreference = 'Stop'; `
export const unescaped = (out: string): string => { try { return decodeURIComponent(out.trim()) } catch { return '' } }

const PROMPT = 'Choose the folder your team shares'

/** The computer's own window to choose a folder. Prints the path (`chosenFrom`), or nothing when it was closed; fails where there is none. */
export const pickFolder = (isWindows: boolean): string[] => (isWindows
  ? powershell(`${STRICT}Add-Type -AssemblyName System.Windows.Forms; ` +
    `$top = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }; ` +
    `$ask = New-Object System.Windows.Forms.FolderBrowserDialog -Property @{ Description = '${PROMPT}' }; ` +
    `if ($ask.ShowDialog($top) -eq 'OK') { [Uri]::EscapeDataString($ask.SelectedPath) }`)
  : ['sh', '-c', `
if command -v osascript >/dev/null 2>&1; then
  exec osascript -e 'try' -e 'tell me to activate' -e 'POSIX path of (choose folder with prompt "${PROMPT}")' -e 'on error number -128' -e 'return ""' -e 'end try'
elif command -v zenity >/dev/null 2>&1; then
  zenity --file-selection --directory --title='${PROMPT}' 2>/dev/null; [ $? -le 1 ]
elif command -v kdialog >/dev/null 2>&1; then
  kdialog --title '${PROMPT}' --getexistingdirectory "$HOME" 2>/dev/null; [ $? -le 1 ]
else exit 3; fi`])
export const chosenFrom = (out: string, isWindows: boolean): string => (isWindows ? unescaped(out) : out.trim())

/** Opens a page of this computer in the person's browser. */
export const openPage = (path: string, isWindows: boolean): string[] => (isWindows
  ? powershell(`${STRICT}Start-Process '${fileUrl(path)}'`)
  : ['sh', '-c', 'if command -v open >/dev/null 2>&1; then open "$1"; elif command -v xdg-open >/dev/null 2>&1; then xdg-open "$1"; else exit 1; fi', 'sh', path])

/** A Windows path as an address, with nothing left in it that a quoted text could end at. */
export const fileUrl = (path: string): string =>
  (path.startsWith('\\\\') ? 'file:' : 'file:///') + encodeURI(path.replace(/\\/g, '/')).replace(/[#?']/g, c => '%' + c.charCodeAt(0).toString(16))

/** Any path inside a script of Windows' own, whatever letters it has. */
const literal = (path: string) => `[Uri]::UnescapeDataString('${encodeURIComponent(path).replace(/'/g, '%27')}')`

/** Adds what it is given at the end of a file, on a line of its own; fails where `mark` isn't there, as when the folder's drive is off. */
export const appendTo = (path: string, mark: string, isWindows: boolean): string[] => (isWindows
  ? powershell(`${STRICT}if (-not (Test-Path -LiteralPath (${literal(mark)}))) { exit 1 }; ` +
    `$in = New-Object IO.MemoryStream; [Console]::OpenStandardInput().CopyTo($in); $new = $in.ToArray(); ` +
    `$file = [IO.File]::Open(${literal(path)}, 'OpenOrCreate', 'ReadWrite', 'None'); ` +
    `try { if ($file.Length) { [void]$file.Seek(-1, 'End'); if ($file.ReadByte() -ne 10) { $file.WriteByte(10) } }; $file.Write($new, 0, $new.Length) } finally { $file.Close() }`)
  : ['sh', '-c', `[ -f "$2" ] || exit 1
if [ -s "$1" ] && [ -n "$(tail -c 1 "$1")" ]; then echo >> "$1" || exit 1; fi
cat >> "$1"`, 'sh', path, mark])

/** Whether files may be added to a folder. */
export const canAddTo = (folder: string, isWindows: boolean): string[] => (isWindows
  ? powershell(`${STRICT}[IO.File]::Create([IO.Path]::Combine(${literal(folder)}, [IO.Path]::GetRandomFileName()), 1, 'DeleteOnClose').Close()`)
  : ['sh', '-c', '[ -w "$1" ]', 'sh', folder])
