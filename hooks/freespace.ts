import type { EngineInterface } from 'claude-code'

import { AT, stripProse } from './logic'
import { diskOfPath, extractPaths } from './disks'
import { runOut } from './io'

// Free space per volume, asked of the file system (no folder is scanned, which would load a full disk further), and the
// limit under which builds, archives and large copies are refused.

const GIB = 1024 ** 3
/** Disks smaller than this (bytes) are held to SMALL_SHARE of their size, when that is less than the option. */
const SMALL_DISK = 300e9
const SMALL_SHARE = 0.1
const QUERY_TIMEOUT_MS = 3_000

/** A command line with a part that frees space is never refused: deleting, cleaning, pruning or moving away. */
const FREES_SPACE = new RegExp(
  [
    String.raw`${AT}(?:rm|rmdir|rd|del|erase|unlink|Remove-Item|ri|Clear-RecycleBin)(?=\s|$)`,
    String.raw`(?:\bxargs|\s-exec)\s+(?:-\S+\s+)*rm\b`,
    String.raw`(?<=\s|:)(?:dist)?clean(?=\s|$|[;&|)])`,
    String.raw`(?<![\w-])prune(?![\w-])`,
    String.raw`\b(?:docker|podman)\s+(?:\S+\s+)?(?:rm|rmi)\b`,
    String.raw`\s(?:-delete|--remove-files|--remove-source-files|\/MOVE?)(?=\s|$)`,
  ].join('|'),
  'i',
)

/** One volume (a drive letter or mount point); without `free` and `total` (bytes) its space could not be read. */
export type Volume = { name: string; free?: number; total?: number }

/** The free space (bytes) a volume of `total` bytes must keep; `minGiB` 0 turns the check off. */
const limitOf = (total: number, minGiB: number): number =>
  total < SMALL_DISK ? Math.min(minGiB * GIB, total * SMALL_SHARE) : minGiB * GIB

const gib = (bytes: number): string => `${(bytes / GIB).toFixed(1)} GiB`

/** Windows: the volumes of the drive letters in `paths`, asked in one call. A network share without a letter has none. */
async function windowsVolumes($: EngineInterface, paths: readonly string[]): Promise<Volume[]> {
  const letters = [...new Set(paths.flatMap(p => /^disk-([A-Z])$/.exec(diskOfPath(p, [], true) ?? '')?.[1] ?? []))].sort()
  if (letters.length === 0) return []
  const script = `ConvertTo-Json -Compress -InputObject @(foreach ($n in ${letters.map(l => `'${l}'`).join(',')}) { ` +
    'try { $d = [IO.DriveInfo]::new($n); [pscustomobject]@{ name = $n; free = [double]$d.AvailableFreeSpace; total = [double]$d.TotalSize } } catch {} })'
  const text = await runOut($, ['powershell', '-NoProfile', '-NonInteractive', '-Command', script], QUERY_TIMEOUT_MS)
  let read: { name?: unknown; free?: unknown; total?: unknown }[] = []
  try { const v: unknown = JSON.parse(text ?? '[]'); if (Array.isArray(v)) read = v } catch { /* unknown */ }
  return letters.map(letter => {
    const d = read.find(x => x?.name === letter)
    return typeof d?.free === 'number' && typeof d.total === 'number' && d.total > 0
      ? { name: `${letter}:`, free: d.free, total: d.total }
      : { name: `${letter}:` }
  })
}

/** POSIX: the mounted volumes `paths` are on, from one `df -kP`. */
async function posixVolumes($: EngineInterface, paths: readonly string[]): Promise<Volume[]> {
  const text = await runOut($, ['df', '-kP'], QUERY_TIMEOUT_MS)
  const mounted = (text ?? '').split('\n').flatMap(line => {
    const m = /^.+?\s+(\d+)\s+\d+\s+(\d+)\s+\d+%\s+(\/.*?)\s*$/.exec(line)
    return m ? [{ name: m[3] as string, total: Number(m[1]) * 1024, free: Number(m[2]) * 1024 }] : []
  })
  const of = (path: string): Volume => mounted
    .filter(v => v.name === '/' || path === v.name || path.startsWith(`${v.name}/`))
    .sort((a, b) => b.name.length - a.name.length)[0] ?? { name: path }
  return [...new Map(paths.map(of).map(v => [v.name, v])).values()]
}

/** The volumes `paths` are on, with their free space. Never throws. */
export function volumesOf($: EngineInterface, isWindows: boolean, paths: readonly string[]): Promise<Volume[]> {
  return isWindows ? windowsVolumes($, paths) : posixVolumes($, paths)
}

/** What a command writes to: the paths it names; the session's directory too for a build, or when it names none. */
export type Writes = { command: string; cwd: string; cwdToo: boolean }

/**
 * The volumes of a command below their limit, for people; empty when there is none, when the command frees space, when
 * the check is off (`minGiB` 0), or when free space cannot be read.
 */
export async function lowVolumes($: EngineInterface, isWindows: boolean, w: Writes, minGiB: number): Promise<string> {
  if (minGiB <= 0 || FREES_SPACE.test(stripProse(w.command))) return ''
  const named = extractPaths(w.command, isWindows)
  const paths = w.cwd && (w.cwdToo || named.length === 0) ? [...named, w.cwd] : named
  const volumes = await volumesOf($, isWindows, paths)
  return volumes.flatMap(v => (v.free !== undefined && v.total !== undefined && v.free < limitOf(v.total, minGiB)
    ? [`${v.name} has ${gib(v.free)} free (limit ${gib(limitOf(v.total, minGiB))})`]
    : [])).join('; ')
}

/** A volume's line in /hwlock status. */
export const volumeText = (v: Volume, minGiB: number): string => {
  if (v.free === undefined || v.total === undefined) return `${v.name} unknown (nothing is refused for it)`
  const limit = limitOf(v.total, minGiB)
  return `${v.name} ${gib(v.free)} free of ${Math.round(v.total / GIB)} GiB (limit ${gib(limit)}${v.free < limit ? ': LOW' : ''})`
}

/** A volume in the tool's status answer. */
export const volumeView = (v: Volume, minGiB: number) => {
  const tenths = (bytes: number): number => Math.round((bytes / GIB) * 10) / 10
  return v.free === undefined || v.total === undefined
    ? { volume: v.name, free: 'unknown' }
    : { volume: v.name, freeGiB: tenths(v.free), totalGiB: Math.round(v.total / GIB), limitGiB: tenths(limitOf(v.total, minGiB)) }
}
