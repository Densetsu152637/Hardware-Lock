import type { EngineInterface } from 'claude-code'

import { diskOfPath } from './disks'
import { ancestors, writtenPaths } from './destination'
import type { Where, Written } from './destination'
import { runOut } from './io'

// Free space per volume, asked of the file system (no folder is scanned, which would load a full disk further), and the
// limit under which Cargo builds are refused.

const GIB = 1024 ** 3
/** Disks smaller than this (bytes) are held to SMALL_SHARE of their size, when that is less than the option. */
const SMALL_DISK = 300e9
const SMALL_SHARE = 0.1
const QUERY_TIMEOUT_MS = 3_000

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

/** A Cargo configuration that may move the target folder. */
const MOVES_TARGET = /(?:target|build)[-_]dir/i

/** `p` as the engine's file calls take it: Git Bash's `/e/dir` is `E:/dir` on Windows. */
const nativePath = (p: string, isWindows: boolean): string =>
  isWindows ? p.replace(/^\/([A-Za-z])(?=\/|$)/, (_, drive: string) => `${drive.toUpperCase()}:`) : p

/** Whether `path` or an existing parent of it is a link or junction, or that cannot be told. */
async function linked($: EngineInterface, path: string): Promise<boolean> {
  for (const p of ancestors(path)) {
    try { if ((await $.fs.stat(p)).isLink) return true } catch { if (await $.fs.exists(p)) return true }
  }
  return false
}

/** Whether a Cargo configuration of `project` or of CARGO_HOME may set another target folder, or cannot be read. */
async function configured($: EngineInterface, project: string): Promise<boolean> {
  const user = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  const home = (await $.env.get('CARGO_HOME')) || (user ? `${user}/.cargo` : '')
  if (!home) return true
  for (const folder of [home, ...ancestors(project).map(d => `${d.replace(/\/$/, '')}/.cargo`)]) {
    for (const file of [`${folder}/config.toml`, `${folder}/config`]) {
      try { if (MOVES_TARGET.test(String(await $.fs.read(file)))) return true } catch { if (await $.fs.exists(file)) return true }
    }
  }
  return false
}

/** The folder to measure for one build; none when the disk it writes to is not certain. */
async function certain($: EngineInterface, w: Written, isWindows: boolean): Promise<string[]> {
  const target = nativePath(w.target, isWindows)
  try {
    if (w.project !== undefined && await configured($, nativePath(w.project, isWindows))) return []
    // A workspace member writes to the `target` of the workspace's root, which is one of the folders above it.
    const targets = w.project === undefined ? [target] : ancestors(nativePath(w.project, isWindows)).map(d => `${d.replace(/\/$/, '')}/target`)
    for (const t of targets) if (await linked($, t)) return []
    return [target]
  } catch {
    return []
  }
}

/**
 * The volumes a command's Cargo builds write to that are below their limit, for people; empty when there is none, when the
 * folder cannot be told, when the check is off (`minGiB` 0), or when free space cannot be read.
 */
export async function lowVolumes($: EngineInterface, w: Where, minGiB: number): Promise<string> {
  if (minGiB <= 0) return ''
  const env = { targetDir: (await $.env.get('CARGO_TARGET_DIR')) ?? undefined, buildTargetDir: (await $.env.get('CARGO_BUILD_TARGET_DIR')) ?? undefined }
  const paths = (await Promise.all(writtenPaths(w, env).map(p => certain($, p, w.isWindows)))).flat()
  if (paths.length === 0) return ''
  const volumes = await volumesOf($, w.isWindows, paths)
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
