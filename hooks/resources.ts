import { AT, clock, stripProse } from './logic'

// Resources, disks and the classification of commands: pure logic, no engine calls.

/** The resources that are not disks. A disk is `disk-<id>` per physical disk (or one `disk` when detection failed). */
export const BASE_RESOURCES = ['cpu', 'ram', 'gpu', 'vram', 'device'] as const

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

// ---- classification ---------------------------------------------------------------------------------------------

export type Rule = { pattern: string; resources: string[]; label: string; kind?: 'build'; /** A command of this rule that also matches this (listing, dry run, help) needs nothing. */ unless?: string }
/** `re` has the g flag: it is matched with matchAll, which works on a copy and leaves this one untouched. */
type Compiled = { re: RegExp; resources: string[]; label: string; kind?: 'build'; unless?: RegExp }

const R = (pattern: string, resources: string[], label: string, kind?: 'build', unless?: string): Rule => ({ pattern, resources, label, kind, unless })

/** Forms that only list or print: never a job, whatever the tool. */
const NOOP = /(?:^|\s)(?:--help|--version)(?:\s|$)/i
const GPU_JOB = ['gpu', 'vram', 'ram']

/**
 * The built-in table: a pattern, the resources a command that matches it needs, and a label. `disk` means the physical
 * disk(s) of the paths in the command, else of the session's directory. A command may match several rules: it needs the
 * union. Quick commands match nothing and need no lock.
 */
export const BUILTIN_RULES: readonly Rule[] = [
  // benchmarks and timing: the cpu alone
  R(String.raw`\bcargo\s+(?:\+\S+\s+)?bench\b`, ['cpu'], 'cargo bench'),
  R(String.raw`--benchmark(?!-(?:disable|skip)\b)\b`, ['cpu'], 'benchmark'),
  R(String.raw`\bhyperfine\b`, ['cpu'], 'hyperfine'),
  R(String.raw`\bcargo\s+(?:\+\S+\s+)?criterion\b`, ['cpu'], 'cargo criterion'),
  R(String.raw`${AT}(?:(?:npx|yarn|bunx)\s+|pnpm\s+(?:exec\s+)?)?vitest\s+bench\b`, ['cpu'], 'vitest bench'),
  R(String.raw`\bgo\s+test\b.*-bench`, ['cpu'], 'go test -bench'),
  R(String.raw`\b(npm|pnpm|yarn|bun)\s+(run\s+)?bench(mark)?s?\b`, ['cpu'], 'bench script'),
  // gpu training, inference and serving: the gpu, its memory and ram
  R(String.raw`(?:(?<![\w.-])python[\d.]*(?:\.exe)?|(?<![\w.-])py|\buv\s+run|\bpoetry\s+run(?:\s+python[\d.]*)?)\s+(?:-\S+\s+)*\S*train[\w-]*\.py\b`, GPU_JOB, 'training script'),
  R(String.raw`(?:^|[\s;&|(])\./\S*train[\w-]*\.py\b`, GPU_JOB, 'training script'),
  R(String.raw`\btorchrun\b`, GPU_JOB, 'torchrun'),
  R(String.raw`\baccelerate\s+launch\b`, GPU_JOB, 'accelerate launch'),
  R(String.raw`${AT}deepspeed\b`, GPU_JOB, 'deepspeed'),
  R(String.raw`${AT}(?:\S*[\\/]|[^\s;&|"']*[\\/])?llama-bench(?:\.exe)?\b`, GPU_JOB, 'llama-bench'),
  R(String.raw`${AT}vllm\s+serve\b`, GPU_JOB, 'vllm serve'),
  R(String.raw`\bdocker\s+(?:container\s+)?run\b[^;&|]*--gpus\b`, GPU_JOB, 'docker --gpus'),
  R(String.raw`\bpython[\d.]*(?:\.exe)?\s+-m\s+torch\.distributed\.(?:run|launch)\b`, GPU_JOB, 'torch.distributed'),
  R(String.raw`\bnvidia-smi\s+(-lgc|-pl|-ac)\b`, ['gpu'], 'nvidia-smi clocks'),
  // stress and load: cpu (and memory for the memory stressors)
  R(String.raw`${AT}(?:stress-ng|stress)(?![\w-])`, ['cpu', 'ram'], 'stress'),
  R(String.raw`${AT}(?:locust|wrk|ab\s+-n|(?:k6|artillery)\s+run|vegeta\s+attack)(?![\w-])`, ['cpu'], 'load generator'),
  R(String.raw`\b(?:npm\s+run|pnpm(?:\s+run)?|yarn(?:\s+run)?|bun\s+run)\s+(?:stress|soak|load)[-:]?tests?\b`, ['cpu'], 'stress script'),
  R(String.raw`(?:(?<![\w.-])(?:python[\d.]*(?:\.exe)?|py|bash|sh|zsh|pwsh|powershell(?:\.exe)?|node|tsx|bun|uv\s+run)\s+(?:-\S+\s+)*|(?:^|[\s;&|(])\./)\S*(?:stress|soak|load)[-_]test\.(?:py|sh|ps1|js|ts)\b`, ['cpu'], 'stress script'),
  // emulators and simulators
  R(String.raw`\bemulator(\.exe)?\s+(-avd|@)`, ['cpu', 'ram', 'device'], 'emulator'),
  R(String.raw`\bflutter\s+run\b`, ['cpu', 'ram', 'device'], 'flutter run'),
  R(String.raw`\bxcrun\s+simctl\s+boot\b`, ['cpu', 'ram', 'device'], 'simulator'),
  // flashing and attached devices
  R(String.raw`\bespflash\b`, ['device'], 'espflash'),
  R(String.raw`${AT}(?:python[\d.]*(?:\.exe)?\s+(?:-m\s+)?)?esptool(?:\.py)?\b`, ['device'], 'esptool'),
  R(String.raw`\bavrdude\b`, ['device'], 'avrdude'),
  R(String.raw`\bopenocd\b`, ['device'], 'openocd'),
  R(String.raw`\bdfu-util\b`, ['device'], 'dfu-util'),
  R(String.raw`\bprobe-rs\b`, ['device'], 'probe-rs'),
  R(String.raw`\bcargo\s+(?:\+\S+\s+)?flash\b`, ['device'], 'cargo flash'),
  R(String.raw`\bfastboot\s+flash\b`, ['device'], 'fastboot flash'),
  R(String.raw`\bflash\s+\S*\.(bin|hex|elf|uf2|img)\b`, ['device'], 'flash image'),
  // disk-heavy jobs: the physical disk(s) of the paths involved
  R(String.raw`${AT}(?:robocopy|xcopy|rsync|fio|diskspd)(?:\.exe)?(?![\w-])`, ['disk'], 'bulk copy or disk benchmark'),
  R(String.raw`\bdd\s+(?:\S+\s+)*(?:if|of)=`, ['disk'], 'dd'),
  R(String.raw`${AT}cp\s+(?:-\S+\s+)*-[A-Za-z]*[rRa]`, ['disk'], 'recursive copy'),
  R(String.raw`${AT}(?:tar|7z|7za|unzip)(?:\.exe)?\s`, ['disk'], 'archive', undefined, String.raw`\btar\s+(?:-[A-Za-z]*t[A-Za-z]*|t[A-Za-z]*)(?:\s|$)|\btar\b.*--list|\bunzip\s+(?:-\S+\s+)*-[A-Za-z]*[lvZ]|\b7za?\s+(?:l|t)\b`),
  R(String.raw`${AT}zip\s+(?:-\S+\s+)*-[A-Za-z]*r`, ['disk'], 'archive'),
  R(String.raw`\bCopy-Item\b[^;&|]*-Recurse|\b(?:Compress|Expand)-Archive\b`, ['disk'], 'PowerShell copy or archive'),
  R(String.raw`\bdocker\s+build\b`, ['disk'], 'docker build'),
  R(String.raw`\bgit\s+clone\b`, ['disk'], 'git clone'),
  // builds and full test suites: the cpu and the disk of the project
  R(String.raw`\bcargo\s+(?:\+\S+\s+)?(?:build|test)\b`, ['cpu', 'disk'], 'cargo', 'build'),
  R(String.raw`\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:build|test)\b`, ['cpu', 'disk'], 'npm build or test', 'build'),
  R(String.raw`${AT}(?:python[\d.]*\s+-m\s+)?pytest\b(?![^;&|]*(?:\s-k\b|\s\S+\.py\b|::))`, ['cpu', 'disk'], 'pytest', 'build'),
  R(String.raw`\bdotnet\s+(?:build|test)\b`, ['cpu', 'disk'], 'dotnet', 'build'),
  R(String.raw`${AT}(?:\S*[\\/])?(?:gradlew?|mvnw?)(?:\.bat|\.cmd)?(?![\w-])`, ['cpu', 'disk'], 'gradle or maven', 'build'),
  R(String.raw`\bmsbuild(?:\.exe)?\b`, ['cpu', 'disk'], 'msbuild', 'build'),
  R(String.raw`${AT}make(?![\w-])`, ['cpu', 'disk'], 'make', 'build', String.raw`\bmake\s+(?:-\S+\s+)*(?:help|clean|distclean|-n|--dry-run|--just-print|-p|-q)(?:\s|$)|\bmake\s+-[A-Za-z]*[npq]\b`),
  R(String.raw`\bcmake\s+--build\b`, ['cpu', 'disk'], 'cmake --build', 'build'),
  R(String.raw`\bgo\s+test\s+\./\.\.\.`, ['cpu', 'disk'], 'go test ./...', 'build'),
]

const TOKENS = new Set<string>([...BASE_RESOURCES, 'disk'])

/** User rules from the `resourcePatterns` option: a JSON array of `{ pattern, resources, label? }`; `resources: []` exempts a command. */
export const parseUserRules = (text: string): { rules: Rule[]; invalid: string[] } => {
  const rules: Rule[] = []
  const invalid: string[] = []
  if (!text.trim()) return { rules, invalid }
  let list: unknown
  try { list = JSON.parse(text) } catch { return { rules, invalid: ['resourcePatterns is not valid JSON'] } }
  if (!Array.isArray(list)) return { rules, invalid: ['resourcePatterns must be a JSON array'] }
  for (const item of list) {
    const o = item as { pattern?: unknown; resources?: unknown; label?: unknown } | null
    const ok = o && typeof o.pattern === 'string' && Array.isArray(o.resources) && o.resources.every(r => typeof r === 'string' && TOKENS.has(r))
    let valid = Boolean(ok)
    // A pattern that matches the empty string would match every command (and with `resources: []` exempt them all).
    if (ok) { try { valid = !new RegExp(o.pattern as string, 'i').test('') } catch { valid = false } }
    if (!valid || !o) { invalid.push(JSON.stringify(item)); continue }
    rules.push({ pattern: o.pattern as string, resources: o.resources as string[], label: typeof o.label === 'string' ? o.label : (o.pattern as string) })
  }
  return { rules, invalid }
}

export type Rules = { compiled: Compiled[] }

/** User rules first, then the built-in table. */
export const compileRules = (user: readonly Rule[]): Rules => ({
  compiled: [...user, ...BUILTIN_RULES].map(r => ({ re: new RegExp(r.pattern, 'gi'), resources: r.resources, label: r.label, kind: r.kind, unless: r.unless ? new RegExp(r.unless, 'i') : undefined })),
})

export type Classified = {
  /** The non-disk resources the command needs. */
  resources: string[]
  /** It needs the disk(s) of its paths (or of the session's directory). */
  wantsDisk: boolean
  /** It is a build: the disk of the session's directory counts too, beside the disks of its paths. */
  wantsCwdDisk: boolean
  /** Every rule that matched is a build rule: no load readings are taken for it. */
  buildOnly: boolean
  labels: string[]
  /** A user rule with no resources matched: the command is never locked. */
  isExempt: boolean
}

/** The command a match belongs to: from the match to the next separator, past the separator that anchors it (AT matches from the one before the command). */
const segmentAt = (text: string, index: number, matched: string): string => {
  const from = /^[;&|(\n]/.test(matched) ? index + 1 : index
  return text.slice(from).split(/[;&|\n]/)[0] ?? ''
}

/** What a command needs, from its text with prose removed (quoted words, heredoc bodies and the like never count). */
export const classify = (command: string, rules: Rules, options: { builds: boolean }): Classified => {
  const text = stripProse(command)
  const found = new Set<string>()
  const labels: string[] = []
  let wantsDisk = false
  let wantsCwdDisk = false
  let isExempt = false
  let others = 0
  for (const r of rules.compiled) {
    if (r.kind === 'build' && !options.builds) continue
    // Each command the rule matches, up to the next separator: a listing or dry-run form of it needs nothing.
    let real = false
    for (const m of text.matchAll(r.re)) {
      const segment = segmentAt(text, m.index, m[0])
      if (!NOOP.test(segment) && !(r.unless && r.unless.test(segment))) { real = true; break }
    }
    if (!real) continue
    if (r.resources.length === 0) isExempt = true
    for (const x of r.resources) { if (x === 'disk') wantsDisk = true; else found.add(x) }
    if (r.kind === 'build') wantsCwdDisk = true; else others++
    if (!labels.includes(r.label)) labels.push(r.label)
  }
  if (isExempt) return { resources: [], wantsDisk: false, wantsCwdDisk: false, buildOnly: false, labels: [], isExempt: true }
  return { resources: sortIds([...found]), wantsDisk: wantsDisk || wantsCwdDisk, wantsCwdDisk, buildOnly: labels.length > 0 && others === 0, labels, isExempt: false }
}

/** Whether a command leaves a job running after it returns: a trailing &, start, Start-Process, nohup, setsid. */
export const isDetached = (command: string): boolean => {
  const text = stripProse(command).trimEnd()
  return /[^&]&$/.test(text) || /(?:^|[\s;&|(])(?:start|Start-Process|nohup|setsid)(?=\s|$)/i.test(text)
}

/** The canonical order of locks: all-or-nothing takes them in this order, so two sessions cannot wait on each other. */
export const sortIds = (ids: readonly string[]): string[] => [...new Set(ids)].sort()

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

// ---- live readings and the advisory load check ----------------------------------------------------------------

export type Readings = { ramFreePercent?: number; cpuPercent?: number; vramFreeMiB?: number; gpuPercent?: number }
export type Thresholds = { minFreeRamPercent: number; minFreeVramMiB: number; maxCpuPercent: number }

/** Windows: one JSON object from a CIM query (see READ_WINDOWS). */
export const READ_WINDOWS =
  '$o = Get-CimInstance Win32_OperatingSystem; $c = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average; ' +
  '[pscustomobject]@{ ramFreeKb = [int64]$o.FreePhysicalMemory; ramTotalKb = [int64]$o.TotalVisibleMemorySize; cpu = $(if ($null -ne $c) { [double]$c } else { $null }) } | ConvertTo-Json -Compress'

export const parseWindowsReadings = (stdout: string): Readings => {
  try {
    const o = JSON.parse(stdout.trim()) as { ramFreeKb?: number; ramTotalKb?: number; cpu?: number }
    const r: Readings = {}
    if (o.ramTotalKb && typeof o.ramFreeKb === 'number') r.ramFreePercent = (o.ramFreeKb / o.ramTotalKb) * 100
    if (typeof o.cpu === 'number' && Number.isFinite(o.cpu)) r.cpuPercent = o.cpu
    return r
  } catch { return {} }
}

/** Linux: /proc/meminfo, and /proc/loadavg with the number of cpus. */
export const parseProc = (meminfo: string, loadavg: string, cpus: number): Readings => {
  const r: Readings = {}
  const total = /MemTotal:\s+(\d+)/.exec(meminfo)?.[1]
  const avail = /MemAvailable:\s+(\d+)/.exec(meminfo)?.[1]
  if (total && avail) r.ramFreePercent = (Number(avail) / Number(total)) * 100
  const load = Number(loadavg.trim().split(/\s+/)[0])
  if (Number.isFinite(load) && cpus > 0) r.cpuPercent = Math.min((load / cpus) * 100, 100)
  return r
}

/** `nvidia-smi --query-gpu=memory.free,utilization.gpu --format=csv,noheader`: the freest-poor gpu (least free memory). */
export const NVIDIA_SMI = ['nvidia-smi', '--query-gpu=memory.free,utilization.gpu', '--format=csv,noheader']
export const parseNvidiaSmi = (stdout: string): Readings => {
  let free: number | undefined
  let util: number | undefined
  for (const line of stdout.split('\n')) {
    const m = /^\s*(\d+)\s*MiB\s*,\s*(\d+)\s*%/.exec(line)
    if (!m) continue
    free = free === undefined ? Number(m[1]) : Math.min(free, Number(m[1]))
    util = util === undefined ? Number(m[2]) : Math.max(util, Number(m[2]))
  }
  return { ...(free !== undefined ? { vramFreeMiB: free } : {}), ...(util !== undefined ? { gpuPercent: util } : {}) }
}

/** Notes for what a command is about to use: a loaded machine skews the run, and a full one may fail it. Advisory only. */
export const loadWarnings = (readings: Readings, needs: readonly string[], th: Thresholds): string[] => {
  const out: string[] = []
  const has = (x: string) => needs.includes(x)
  if (has('ram') && readings.ramFreePercent !== undefined && readings.ramFreePercent < th.minFreeRamPercent) {
    out.push(`RAM is ${readings.ramFreePercent.toFixed(0)}% free (below ${th.minFreeRamPercent}%)`)
  }
  if (has('cpu') && readings.cpuPercent !== undefined && readings.cpuPercent > th.maxCpuPercent) {
    out.push(`CPU is ${readings.cpuPercent.toFixed(0)}% busy (above ${th.maxCpuPercent}%)`)
  }
  if ((has('vram') || has('gpu')) && readings.vramFreeMiB !== undefined && readings.vramFreeMiB < th.minFreeVramMiB) {
    out.push(`GPU memory has ${readings.vramFreeMiB} MiB free (below ${th.minFreeVramMiB} MiB)`)
  }
  return out
}

export const readingsLine = (r: Readings): string => {
  const parts: string[] = []
  if (r.cpuPercent !== undefined) parts.push(`CPU ${r.cpuPercent.toFixed(0)}% busy`)
  if (r.ramFreePercent !== undefined) parts.push(`RAM ${r.ramFreePercent.toFixed(0)}% free`)
  if (r.vramFreeMiB !== undefined) parts.push(`VRAM ${r.vramFreeMiB} MiB free`)
  if (r.gpuPercent !== undefined) parts.push(`GPU ${r.gpuPercent}% busy`)
  return parts.length > 0 ? parts.join(', ') : 'no readings available'
}

/** A short, clock-based "until about" for the notes. */
export const untilAbout = (ms: number): string => clock(ms)
