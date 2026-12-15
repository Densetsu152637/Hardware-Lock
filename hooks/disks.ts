import { BASE_RESOURCES, sortIds } from './rules'

// Disks: the paths a command names, the physical disk each lives on, parsing disk detection output, and resource names. Pure.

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
}

// ---- paths and disks --------------------------------------------------------------------------------------------

/** A Windows path without its \\?\ or \\.\ prefix; \\?\UNC\server\share becomes a UNC path. */
const plainPath = (p: string): string => p.replace(/^\\\\[?.]\\UNC\\/i, '\\\\').replace(/^\\\\[?.]\\/, '')

/** `/e/y`, `/e/zb`: switches run together (xcopy /e/y, robocopy /e/zb), not the path `E:\y`. A path has a name longer than two letters or a digit, or ends in a slash. */
const isSwitchRun = (token: string): boolean => /^\/[A-Za-z](?:\/[A-Za-z]{1,2})+$/.test(token)

/** Absolute paths named in a command (raw text: a path in quotes counts). */
export const extractPaths = (command: string, isWindows: boolean): string[] => {
  const out = new Set<string>()
  for (const m of command.matchAll(/(?:^|[\s"'=(])((?:\\\\[?.]\\)?[A-Za-z]:[\\/][^\s"'|;&<>]*)/g)) out.add(m[1] as string)
  if (isWindows) {
    for (const m of command.matchAll(/(?:^|[\s"'=(])(\/[A-Za-z]\/[^\s"'|;&<>]*)/g)) if (!isSwitchRun(m[1] as string)) out.add(m[1] as string)
    for (const m of command.matchAll(/(?:^|[\s"'=(])(\\\\[^\s"'|;&<>?.\\][^\s"'|;&<>]*)/g)) out.add(m[1] as string)
    for (const m of command.matchAll(/(?:^|[\s"'=(])(\\\\[?.]\\UNC\\[^\s"'|;&<>]*)/gi)) out.add(m[1] as string)
  } else {
    for (const m of command.matchAll(/(?:^|[\s"'=(])((?:\/[^\s"'|;&<>/]+)+)/g)) out.add(m[1] as string)
  }
  return [...out]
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
  let best: { id: string; len: number } | undefined
  for (const d of disks) {
    for (const mount of d.mounts) {
      const mp = mount.replace(/\/+$/, '') || '/'
      const hit = mp === '/' ? p.startsWith('/') : p === mp || p.startsWith(`${mp}/`)
      if (hit && (!best || mp.length > best.len)) best = { id: d.id, len: mp.length }
    }
  }
  // An absolute path under no listed mount (an overlay, ZFS or NFS root: lsblk lists block devices only) still needs a lock.
  return best?.id ?? (p.startsWith('/') && disks.length > 0 ? UNMAPPED_DISK_ID : undefined)
}

/** The one lock for every network drive and share (Windows). */
export const NET_DISK_ID = 'disk-net'
/** The one lock for every path that no listed disk mounts. */
export const UNMAPPED_DISK_ID = 'disk-unmapped'

/** The disks a command touches: those of the absolute paths in it, else the one of the session's directory; `withCwd` adds that one in any case (builds). */
export const resolveDisks = (command: string, cwd: string, disks: readonly Disk[], isWindows: boolean, withCwd = false): string[] => {
  const ids = new Set<string>()
  for (const p of extractPaths(command, isWindows)) {
    const id = diskOfPath(p, disks, isWindows)
    if (id) ids.add(id)
  }
  if ((ids.size === 0 || withCwd) && cwd) {
    const id = diskOfPath(cwd, disks, isWindows)
    if (id) ids.add(id)
  }
  return sortIds([...ids])
}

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

/** Parses DETECT_WINDOWS output; null when it is not what was asked for or a query failed part way (`complete` false: the caller falls back to one lock for every disk). Disks with no drive letter are left out. */
export const parseWindowsDisks = (stdout: string): Disk[] | null => {
  let data: unknown
  try { data = JSON.parse(stdout.trim()) } catch { return null }
  let network: string[] = []
  const wrapped = data as { disks?: unknown; network?: unknown } | null
  if (wrapped && !Array.isArray(wrapped) && typeof wrapped === 'object' && 'disks' in wrapped) {
    if ((wrapped as { complete?: unknown }).complete === false) return null
    network = lettersOf(wrapped.network)
    data = wrapped.disks
  }
  const list = Array.isArray(data) ? data : data && typeof data === 'object' ? [data] : null
  if (!list) return null
  const disks: Disk[] = []
  for (const item of list) {
    const o = item as { number?: unknown; name?: unknown; media?: unknown; bus?: unknown } & { letters?: unknown }
    if (typeof o?.number !== 'number') return null
    const letters = lettersOf(o.letters)
    if (letters.length === 0) continue
    const media = mediaName(o.media)
    disks.push({
      id: `disk-${o.number}`, letters, mounts: [], media,
      label: `${letters.map(l => `${l}:`).join(' ')} (${media}${typeof o.name === 'string' && o.name ? `, ${o.name.trim()}` : ''})`,
    })
  }
  if (disks.length === 0) return null
  disks.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }))
  if (network.length > 0) disks.push({ id: NET_DISK_ID, letters: network, mounts: [], media: 'network', label: `${network.map(l => `${l}:`).join(' ')} (network drives, one shared lock)` })
  return disks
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

/** Parses lsblk JSON: each whole disk with the mount points of its partitions (and of volumes stacked on them). */
export const parseLsblk = (stdout: string): Disk[] | null => {
  let data: { blockdevices?: Block[] }
  try { data = JSON.parse(stdout) as { blockdevices?: Block[] } } catch { return null }
  if (!Array.isArray(data?.blockdevices)) return null
  const disks: Disk[] = []
  for (const b of data.blockdevices) {
    if (b === null || typeof b !== 'object' || b.type !== 'disk' || !b.name) continue
    const mounts = [...new Set(mountsOf(b))]
    if (mounts.length === 0) continue
    const media = mediaOfRota(b.rota)
    disks.push({ id: `disk-${b.name}`, letters: [], mounts, media, label: `${mounts.join(' ')} (${media}, ${b.name})` })
  }
  return disks.length > 0 ? disks : null
}

/** One lock for every disk, when detection failed. */
export const FALLBACK_DISK: Disk = { id: 'disk', label: 'all disks (detection failed: one shared lock)', letters: [], mounts: [], media: 'unknown media' }

// ---- resource names -------------------------------------------------------------------------------------------

/** Resource names resolved: the lock ids, sorted, and the names that matched none. */
export type ResolveResult = { ids: string[]; unknown: string[] }

/**
 * Turns what the model wrote into lock ids: `cpu`, `ram`, `gpu`, `vram`, `device`, `disk-1`, `disk:D:` or `disk:D` (the
 * disk of that drive), `disk:/mnt/x` (the disk of a path), `disk` (the disk of the session's directory), `disks` (every
 * disk) and `all`.
 */
export const resolveResources = (tokens: readonly string[], disks: readonly Disk[], cwd: string, isWindows: boolean): ResolveResult => {
  const ids = new Set<string>()
  const unknown: string[] = []
  for (const raw of tokens) {
    const t = raw.trim()
    const lower = t.toLowerCase()
    if ((BASE_RESOURCES as readonly string[]).includes(lower)) { ids.add(lower); continue }
    if (lower === 'all') { for (const x of BASE_RESOURCES) ids.add(x); for (const d of disks) ids.add(d.id); continue }
    if (lower === 'disks') { for (const d of disks) ids.add(d.id); continue }
    if (lower === 'disk') {
      const id = diskOfPath(cwd, disks, isWindows) ?? (disks.length === 1 ? disks[0]?.id : undefined)
      if (id) ids.add(id); else unknown.push(t)
      continue
    }
    const exact = disks.find(d => d.id.toLowerCase() === lower)
    if (exact) { ids.add(exact.id); continue }
    if (lower.startsWith('disk:')) {
      const where = t.slice(5)
      const path = /^[A-Za-z]:?$/.test(where) ? `${where[0]}:\\` : where
      const id = diskOfPath(path, disks, isWindows)
      if (id) { ids.add(id); continue }
    }
    unknown.push(t)
  }
  return { ids: sortIds([...ids]), unknown }
}

/** Whether a whole word (or one of its plurals) of `words` is in `text`: "download" has no "load" in it, "respond" no "esp". Digits and letters bound a word; - and _ do not. */
const hasWord = (text: string, words: string): boolean => new RegExp(`(?<![a-z0-9])(?:${words})s?(?![a-z0-9])`).test(text)

/** The `hardware` label of 0.1.x as resources: what that old lock stood for, spelled in the new ones. */
export const legacyResources = (label: string): string[] => {
  const l = label.toLowerCase()
  const out = new Set<string>()
  if (hasWord(l, 'gpu|cuda|nvidia|train(?:ing)?|inference|llm')) { out.add('gpu'); out.add('vram') }
  if (hasWord(l, 'emulator|avd|simulator')) { out.add('cpu'); out.add('ram'); out.add('device') }
  if (hasWord(l, 'flash(?:ing)?|device|board|usb|phone|adb|esp\\d*|serial')) out.add('device')
  if (hasWord(l, 'bench(?:mark(?:ing)?)?|cpu|timing|perf|stress|soak|load(?:ing)?')) out.add('cpu')
  if (hasWord(l, 'ram|memory')) out.add('ram')
  if (hasWord(l, 'disk|drive|ssd|hdd|storage')) out.add('disk')
  return out.size > 0 ? [...out] : [...BASE_RESOURCES]
}
