import { BASE_RESOURCES, sortIds } from './rules'
import { runFolders } from './destination'

// Disks: the paths a command names, the physical disk each lives on, parsing disk detection output, and resource names. Pure.

/** The prefix of a resource name that names a disk by a drive or path: `disk:D:`, `disk:/mnt/x`. */
const DISK_PREFIX = 'disk:'

/** One physical disk as detected: its lock id, a label for people, and its drive letters or mount points. */
export type Disk = {
  /** The lock id: `disk-1`, `disk-sda`, or `disk` for the fallback. */
  id: string
  /** What the person reads: `D: E: (HDD, Example HDD)`. */
  label: string
  /** Windows drive letters on this physical disk (upper case, no colon). */
  letters: string[]
  /** POSIX mount points on this physical disk. */
  mounts: string[]
  media: string
  /** Windows: the bus (NVMe, SATA, ...), when detected: an NVMe disk's load is measured by throughput. */
  bus?: string
}

// ---- paths and disks --------------------------------------------------------------------------------------------

/** A Windows path without its \\?\ or \\.\ prefix; \\?\UNC\server\share becomes a UNC path. */
const plainPath = (p: string): string => p.replace(/^\\\\[?.]\\UNC\\/i, '\\\\').replace(/^\\\\[?.]\\/, '')

/** `/e/y`, `/e/zb`: switches run together (xcopy /e/y, robocopy /e/zb), not the path `E:\y`. A path has a name longer than two letters or a digit, or ends in a slash. */
const isSwitchRun = (token: string): boolean => /^\/[A-Za-z](?:\/[A-Za-z]{1,2})+$/.test(token)

/** Absolute paths named in a command (raw text: a path in quotes counts). */
export const extractPaths = (command: string, isWindows: boolean): string[] => {
  const found = (re: RegExp): string[] => [...command.matchAll(re)].map(m => m[1] as string)
  const drives = found(/(?:^|[\s"'=(])((?:\\\\[?.]\\)?[A-Za-z]:[\\/][^\s"'|;&<>]*)/g)
  const others = isWindows
    ? [
        ...found(/(?:^|[\s"'=(])(\/[A-Za-z]\/[^\s"'|;&<>]*)/g).filter(p => !isSwitchRun(p)),
        ...found(/(?:^|[\s"'=(])(\\\\[^\s"'|;&<>?.\\][^\s"'|;&<>]*)/g),
        ...found(/(?:^|[\s"'=(])(\\\\[?.]\\UNC\\[^\s"'|;&<>]*)/gi),
      ]
    : found(/(?:^|[\s"'=(])((?:\/[^\s"'|;&<>/]+)+)/g)
  return [...new Set([...drives, ...others])]
}

/** The lock id of the physical disk a path lives on: a drive letter no disk lists locks `disk-<LETTER>`, a network path or drive `disk-net`. */
export const diskOfPath = (path: string, disks: readonly Disk[], isWindows: boolean): string | undefined => {
  const only = disks.length === 1 ? disks[0] : undefined
  if (only?.id === 'disk') return 'disk'
  if (isWindows) {
    const p = plainPath(path)
    if (/^(?:\\\\|\/\/)[^\\/]/.test(p)) return NET_DISK_ID
    const m = /^([A-Za-z]):[\\/]?/.exec(p) ?? /^\/([A-Za-z])(?:\/|$)/.exec(p)
    const letter = m?.[1]?.toUpperCase()
    if (!letter) return undefined
    return disks.find(d => d.letters.includes(letter))?.id ?? `disk-${letter}`
  }
  const p = /^\/+$/.test(path) ? '/' : path.replace(/\/+$/, '') // '' is no path, not the root
  // The longest mount point the path is under; the first listed wins a tie.
  const best = disks
    .flatMap(d => d.mounts.map(mount => ({ id: d.id, mp: mount.replace(/\/+$/, '') || '/' })))
    .filter(({ mp }) => (mp === '/' ? p.startsWith('/') : p === mp || p.startsWith(`${mp}/`)))
    .reduce<{ id: string; len: number } | undefined>((b, x) => (!b || x.mp.length > b.len ? { id: x.id, len: x.mp.length } : b), undefined)
  // An absolute path under no listed mount (an overlay, ZFS or NFS root: lsblk lists block devices only) still needs a lock.
  return best?.id ?? (p.startsWith('/') && disks.length > 0 ? UNMAPPED_DISK_ID : undefined)
}

/** The one lock for every network drive and share (Windows). */
export const NET_DISK_ID = 'disk-net'
/** The one lock for every path that no listed disk mounts. */
export const UNMAPPED_DISK_ID = 'disk-unmapped'

/** The disks a command uses and, for each, why it is counted. */
export type DiskUse = { ids: string[]; why: Record<string, string> }

/**
 * The disks of the absolute paths a command names; with no path, or for a build (`withCwd`), also the disks of the folders
 * it runs in (`cwd` is the shell's folder, moved by the `cd`s of the line). When those folders cannot be told, the disk of
 * `cwd` counts, and `why` says that it was assumed.
 */
export const diskUse = (command: string, cwd: string, disks: readonly Disk[], isWindows: boolean, withCwd = false): DiskUse => {
  const why: Record<string, string> = {}
  const count = (path: string, reason: string) => {
    const id = diskOfPath(path, disks, isWindows)
    if (id) why[id] ??= reason
    return id
  }
  let named = false
  for (const p of extractPaths(command, isWindows)) if (count(p, `the path ${p}`)) named = true
  if (!named || withCwd) {
    const folders = runFolders(command, cwd, isWindows)
    if (folders?.every(f => diskOfPath(f, disks, isWindows) !== undefined)) for (const f of folders) count(f, `the command runs in ${f}`)
    else if (cwd) count(cwd, `the session's folder ${cwd}, assumed: the folder the command runs in cannot be told from it`)
  }
  return { ids: sortIds(Object.keys(why)), why }
}

export const resolveDisks = (command: string, cwd: string, disks: readonly Disk[], isWindows: boolean, withCwd = false): string[] =>
  diskUse(command, cwd, disks, isWindows, withCwd).ids

// ---- disk detection output --------------------------------------------------------------------------------------

/** Windows: the physical disks with their drive letters, and the letters of mapped network drives (see parseWindowsDisks). */
export const DETECT_WINDOWS =
  '$ok = $true; ' +
  '$d = @(Get-PhysicalDisk | ForEach-Object { $p = $_; $l = @(try { Get-Partition -DiskNumber $p.DeviceId -ErrorAction Stop | Where-Object { $_.DriveLetter } | ForEach-Object { [string]$_.DriveLetter } } catch { $ok = $false }); ' +
  '[pscustomobject]@{ number = [int]$p.DeviceId; name = [string]$p.FriendlyName; media = [string]$p.MediaType; bus = [string]$p.BusType; letters = $l } }); ' +
  '$n = @(try { Get-PSDrive -PSProvider FileSystem -ErrorAction Stop | Where-Object { $_.DisplayRoot } | ForEach-Object { [string]$_.Name } } catch { $ok = $false }); ' +
  'ConvertTo-Json -InputObject ([pscustomobject]@{ disks = $d; network = $n; complete = $ok }) -Compress -Depth 5'

/** A disk's media type for people: HDD, SSD or SCM from Windows' codes or names, else what was given, else 'unknown media'. */
export const mediaName = (v: unknown): string => {
  const s = String(v ?? '').trim()
  if (s === '3' || /^hdd$/i.test(s)) return 'HDD'
  if (s === '4' || /^ssd$/i.test(s)) return 'SSD'
  if (s === '5' || /^scm$/i.test(s)) return 'SCM'
  return s && !/^unspecified$/i.test(s) ? s : 'unknown media'
}

const lettersOf = (v: unknown): string[] =>
  (Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : []).map(x => String(x).replace(/:.*/, '').toUpperCase()).filter(x => /^[A-Z]$/.test(x))

/** The JSON value of `text`, or undefined when it is not JSON. */
const jsonOf = (text: string): { value: unknown } | undefined => {
  try { return { value: JSON.parse(text) } } catch { return undefined }
}

/** One disk of DETECT_WINDOWS output (its number is checked by the caller), or null when it has no drive letter. */
const windowsDisk = (o: { number: number; name?: unknown; media?: unknown; bus?: unknown; letters?: unknown }): Disk | null => {
  const letters = lettersOf(o.letters)
  if (letters.length === 0) return null
  const media = mediaName(o.media)
  return {
    id: `disk-${o.number}`, letters, mounts: [], media, ...(typeof o.bus === 'string' && o.bus ? { bus: o.bus } : {}),
    label: `${letters.map(l => `${l}:`).join(' ')} (${media}${typeof o.name === 'string' && o.name ? `, ${o.name.trim()}` : ''})`,
  }
}

/** Parses DETECT_WINDOWS output; null when it is not what was asked for or a query failed part way (`complete` false: the caller falls back to one lock for every disk). Disks with no drive letter are left out. */
export const parseWindowsDisks = (stdout: string): Disk[] | null => {
  const parsed = jsonOf(stdout.trim())
  if (!parsed) return null
  const wrapped = parsed.value as { disks?: unknown; network?: unknown; complete?: unknown } | null
  const isWrapped = Boolean(wrapped && !Array.isArray(wrapped) && typeof wrapped === 'object' && 'disks' in wrapped)
  if (isWrapped && wrapped?.complete === false) return null
  const network = isWrapped ? lettersOf(wrapped?.network) : []
  const data = isWrapped ? wrapped?.disks : parsed.value
  const list: unknown[] | null = Array.isArray(data) ? data : data && typeof data === 'object' ? [data] : null
  if (!list) return null
  const items = list as ({ number?: unknown; name?: unknown; media?: unknown; bus?: unknown; letters?: unknown } | null | undefined)[]
  if (items.some(o => typeof o?.number !== 'number')) return null
  const disks = items
    .flatMap(o => (o && typeof o.number === 'number' ? windowsDisk({ ...o, number: o.number }) ?? [] : []))
    .sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }))
  if (disks.length === 0) return null
  return network.length > 0
    ? [...disks, { id: NET_DISK_ID, letters: network, mounts: [], media: 'network', label: `${network.map(l => `${l}:`).join(' ')} (network drives, one shared lock)` }]
    : disks
}

/** POSIX: `lsblk -J -o NAME,TYPE,ROTA,MOUNTPOINTS`. */
export const DETECT_LSBLK = ['lsblk', '-J', '-o', 'NAME,TYPE,ROTA,MOUNTPOINTS']

type Block = { name?: string; type?: string; rota?: boolean | string | number | null; mountpoints?: (string | null)[]; mountpoint?: string | null; children?: Block[] }

const mountsOf = (b: Block): string[] => {
  const own = [...(b.mountpoints ?? []), b.mountpoint ?? null].filter((m): m is string => typeof m === 'string' && m.startsWith('/'))
  return [...own, ...(b.children ?? []).flatMap(mountsOf)]
}

/** lsblk's ROTA: 1 spins (HDD), 0 does not (SSD); a missing or odd value is not guessed. */
const mediaOfRota = (rota: Block['rota']): string => {
  if (rota === true || rota === 1 || rota === '1') return 'HDD'
  if (rota === false || rota === 0 || rota === '0') return 'SSD'
  return 'unknown media'
}

/** One whole disk of lsblk output with its mount points, or null when it is no disk or mounts nothing. */
const lsblkDisk = (b: Block | null): Disk | null => {
  if (b === null || typeof b !== 'object' || b.type !== 'disk' || !b.name) return null
  const mounts = [...new Set(mountsOf(b))]
  if (mounts.length === 0) return null
  const media = mediaOfRota(b.rota)
  return { id: `disk-${b.name}`, letters: [], mounts, media, label: `${mounts.join(' ')} (${media}, ${b.name})` }
}

/** Parses lsblk JSON: each whole disk with the mount points of its partitions (and of volumes stacked on them). */
export const parseLsblk = (stdout: string): Disk[] | null => {
  const parsed = jsonOf(stdout)
  const data = parsed?.value as { blockdevices?: Block[] } | null | undefined
  if (!parsed || !Array.isArray(data?.blockdevices)) return null
  const disks = data.blockdevices.flatMap(b => lsblkDisk(b) ?? [])
  return disks.length > 0 ? disks : null
}

/** One lock for every disk, when detection failed. */
export const FALLBACK_DISK: Disk = { id: 'disk', label: 'all disks (detection failed: one shared lock)', letters: [], mounts: [], media: 'unknown media' }

// ---- resource names -------------------------------------------------------------------------------------------

/** Resource names resolved: the lock ids, sorted, and the names that matched none. */
export type ResolveResult = { ids: string[]; unknown: string[] }

/** The lock ids one name stands for, or the name itself when it stands for none (see resolveResources). */
const resolveName = (raw: string, disks: readonly Disk[], cwd: string, isWindows: boolean): { ids: string[] } | { unknown: string } => {
  const t = raw.trim()
  const lower = t.toLowerCase()
  if ((BASE_RESOURCES as readonly string[]).includes(lower)) return { ids: [lower] }
  if (lower === 'all') return { ids: [...BASE_RESOURCES, ...disks.map(d => d.id)] }
  if (lower === 'disks') return { ids: disks.map(d => d.id) }
  if (lower === 'disk') {
    const id = diskOfPath(cwd, disks, isWindows) ?? (disks.length === 1 ? disks[0]?.id : undefined)
    return id ? { ids: [id] } : { unknown: t }
  }
  const exact = disks.find(d => d.id.toLowerCase() === lower)
  if (exact) return { ids: [exact.id] }
  if (lower.startsWith(DISK_PREFIX)) {
    const where = t.slice(DISK_PREFIX.length)
    const path = /^[A-Za-z]:?$/.test(where) ? `${where[0]}:\\` : where
    const id = diskOfPath(path, disks, isWindows)
    if (id) return { ids: [id] }
  }
  return { unknown: t }
}

/**
 * Turns what the model wrote into lock ids: `cpu`, `ram`, `gpu`, `vram`, `device`, `disk-1`, `disk:D:` or `disk:D` (the
 * disk of that drive), `disk:/mnt/x` (the disk of a path), `disk` (the disk of the session's directory), `disks` (every
 * disk) and `all`.
 */
export const resolveResources = (tokens: readonly string[], disks: readonly Disk[], cwd: string, isWindows: boolean): ResolveResult => {
  const names = tokens.map(raw => resolveName(raw, disks, cwd, isWindows))
  return {
    ids: sortIds(names.flatMap(n => ('ids' in n ? n.ids : []))),
    unknown: names.flatMap(n => ('unknown' in n ? [n.unknown] : [])),
  }
}

/** Whether a whole word (or one of its plurals) of `words` is in `text`: "download" has no "load" in it, "respond" no "esp". Digits and letters bound a word; - and _ do not. */
const hasWord = (text: string, words: string): boolean => new RegExp(`(?<![a-z0-9])(?:${words})s?(?![a-z0-9])`).test(text)

/** The words of a 0.1.x label, and the resources a label with one of them stood for, in this order. */
const LEGACY_WORDS: readonly (readonly [string, readonly string[]])[] = [
  ['gpu|cuda|nvidia|train(?:ing)?|inference|llm', ['gpu', 'vram']],
  ['emulator|avd|simulator', ['cpu', 'ram', 'device']],
  ['flash(?:ing)?|device|board|usb|phone|adb|esp\\d*|serial', ['device']],
  ['bench(?:mark(?:ing)?)?|cpu|timing|perf|stress|soak|load(?:ing)?', ['cpu']],
  ['ram|memory', ['ram']],
  ['disk|drive|ssd|hdd|storage', ['disk']],
]

/** The `hardware` label of 0.1.x as resources: what that old lock stood for, spelled in the new ones. */
export const legacyResources = (label: string): string[] => {
  const l = label.toLowerCase()
  const out = new Set(LEGACY_WORDS.flatMap(([words, ids]) => (hasWord(l, words) ? ids : [])))
  return out.size > 0 ? [...out] : [...BASE_RESOURCES]
}
