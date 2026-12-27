import type { EngineInterface } from 'claude-code'

import { diskOfPath } from './disks'
import { ancestors, writtenPaths } from './destination'
import type { Where, Written } from './destination'
import { runOut } from './io'
import type { KnownCounts } from './adjust'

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

/** A Cargo configuration file; `text` is null when it cannot be read. */
type CargoConfig = { file: string; text: string | null }

/** The Cargo configurations that count in `project`, the nearest first and CARGO_HOME's last; null when CARGO_HOME cannot be told. */
async function cargoConfigs($: EngineInterface, project: string): Promise<CargoConfig[] | null> {
  const user = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  const home = (await $.env.get('CARGO_HOME')) || (user ? `${user}/.cargo` : '')
  if (!home) return null
  // Cargo reads `config` before `config.toml` where a folder has both.
  const files = [...ancestors(project).map(d => `${d.replace(/\/$/, '')}/.cargo`), home].flatMap(folder => [`${folder}/config`, `${folder}/config.toml`])
  const read = await Promise.all(files.map(async file => {
    try { return { file, text: String(await $.fs.read(file)) } } catch { return { file, text: (await $.fs.exists(file)) ? null : '' } }
  }))
  return read.filter(x => x.text !== '')
}

/** Whether a Cargo configuration of `project` or of CARGO_HOME may set another target folder, or cannot be read. */
async function configured($: EngineInterface, project: string): Promise<boolean> {
  return (await cargoConfigs($, project))?.some(x => x.text === null || MOVES_TARGET.test(x.text)) ?? true
}

/** The forms of `build.jobs` that are read: dotted or in an inline table before any table, and a key of the `[build]` table. */
const JOBS_AT_TOP = /^[ \t]*build[ \t]*(?:\.[ \t]*jobs[ \t]*=[ \t]*["']?(-?\d+|default)["']?\s*$|=[ \t]*\{[^{}"'\n]*\bjobs[ \t]*=[ \t]*(-?\d+)[ \t]*[,}])/m
const JOBS_IN_BUILD = /^[ \t]*\[[ \t]*build[ \t]*\][^\n]*\n(?:[^\n]*\n)*?[ \t]*jobs[ \t]*=[ \t]*["']?(-?\d+|default)["']?\s*$/m

/**
 * `build.jobs` in a Cargo configuration; undefined when it names none, null when it may name one in a form not read here
 * (or in a file it includes): the word `jobs` anywhere else but in the one place that was understood.
 */
const jobsIn = (text: string): string | undefined | null => {
  // Without comments; a # inside a quoted value is none.
  const bare = text.replace(/("(?:\\.|[^"\\\n])*"|'[^'\n]*')|#[^\n]*/g, '$1')
  const named = bare.match(/\bjobs\b/g)?.length ?? 0
  if (named === 0) return /^[ \t]*include\b/m.test(bare) ? null : undefined
  // Split before each line that starts with `[`, the first included: a table, or a line of an array, which hides what follows.
  const [root = '', ...tables] = `\n${bare}`.split(/\n(?=[ \t]*\[)/)
  const top = JOBS_AT_TOP.exec(root)
  const found = top?.[1] ?? top?.[2] ?? tables.map(t => JOBS_IN_BUILD.exec(t)?.[1]).find(x => x !== undefined)
  return named === 1 ? found ?? null : null
}

/** A job count as Cargo reads it on `cores` cores: a number, or below 0 all cores but that many; undefined for `default` and text. */
const cargoCount = (text: string | undefined, cores: number): number | undefined => {
  const n = Number(text || undefined)
  return !Number.isInteger(n) || n === 0 ? undefined : n > 0 ? n : Math.max(cores + n, 1)
}

/**
 * The counts already set for the Cargo builds of a command that run in `folders`: its jobs (CARGO_BUILD_JOBS, else
 * `build.jobs` of the configurations) and test threads; `unread` says why that cannot be told.
 */
export async function cargoCounts($: EngineInterface, folders: readonly string[] | undefined, isWindows: boolean, cores: number): Promise<KnownCounts | { unread: string }> {
  const threads = cargoCount(await $.env.get('RUST_TEST_THREADS'), cores)
  const known = (jobs: number | undefined): KnownCounts => ({ ...(jobs !== undefined ? { jobs } : {}), ...(threads !== undefined ? { threads } : {}) })
  const fromEnv = cargoCount(await $.env.get('CARGO_BUILD_JOBS'), cores)
  if (fromEnv !== undefined) return known(fromEnv)
  if (!folders || folders.length === 0) return { unread: 'the folder it runs in cannot be told' }
  const all = await Promise.all(folders.map(f => cargoConfigs($, nativePath(f, isWindows))))
  if (all.some(files => files === null)) return { unread: 'the folder of Cargo\'s own configuration cannot be told' }
  // Per folder the nearest file that names a count, or that may.
  const named = all.map(files => files?.map(x => ({ file: x.file, jobs: x.text === null ? null : jobsIn(x.text) })).find(x => x.jobs !== undefined))
  const unclear = named.find(x => x?.jobs === null)
  if (unclear) return { unread: `${unclear.file} may set a job count in a form that is not read here` }
  const jobs = named.map(x => cargoCount(x?.jobs ?? undefined, cores))
  // Folders that disagree: a limit for the whole line could raise one of them.
  if (new Set(jobs).size > 1) return { unread: 'its folders have different job counts in Cargo\'s configuration' }
  return known(jobs[0])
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
