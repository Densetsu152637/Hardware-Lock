import type { EngineInterface } from 'claude-code'

import type { Layout } from './logic'
import {
  BASE_RESOURCES, DETECT_LSBLK, DETECT_WINDOWS, FALLBACK_DISK, NET_DISK_ID, NVIDIA_SMI, READ_WINDOWS, UNMAPPED_DISK_ID,
  loadWarnings, parseLsblk, parseNvidiaSmi, parseProc, parseWindowsDisks, parseWindowsReadings, diskUse,
} from './resources'
import type { Disk, DiskUse, Readings } from './resources'
import { TOAST_WARN_MS, fieldsOf, listDir, runOut, toast } from './io'
import { layout } from './lockfs'
import type { Ctx } from './state'

// What the machine has: its physical disks (detected, cached, and placeholders for letters not seen yet), the resource
// ids that follow from them, and live load readings.

const DISK_CACHE_MS = 12 * 3_600_000
const READING_CACHE_MS = 60_000
/** A letter no detection knows is looked up again at most this often. */
const REDETECT_MS = 5 * 60_000
const READING_TIMEOUT_MS = 3_000
/** How long a disk detection may take: the PowerShell query on Windows, lsblk elsewhere. */
const DETECT_WINDOWS_TIMEOUT_MS = 20_000
const DETECT_LSBLK_TIMEOUT_MS = 10_000

/** How a detection treats the 12-hour cache in the store: used when fresh enough, or skipped to look again. */
export type DetectMode = 'cached' | 'fresh'

/** The resource ids this session holds or waits for now. */
const idsInUse = (c: Ctx): Set<string> => new Set([...[...c.s.holds.values()].map(h => h.id), ...[...c.s.leases.values()].flatMap(h => Object.keys(h.lease.amounts)), ...[...c.s.waits.values()].flatMap(w => w.resources)])

/**
 * Puts a detection in place. A disk this session holds or waits for keeps its id while it does, ahead of the detected
 * ones (a letter first known by its placeholder keeps locking as it), so its own commands never key one disk two ways.
 */
const applyDisks = (c: Ctx, found: Disk[]) => {
  const inUse = idsInUse(c)
  const kept = c.s.disks.filter(d => inUse.has(d.id) && !found.some(f => f.id === d.id))
  c.s.disks = [...kept, ...found]
}

const isDisk = (v: unknown): v is Disk => {
  if (typeof v !== 'object' || v === null) return false
  const f = fieldsOf(v)
  const id = f.get('id')
  const letters = f.get('letters')
  const mounts = f.get('mounts')
  return typeof id === 'string' && id !== '' && typeof f.get('label') === 'string' && typeof f.get('media') === 'string' &&
    Array.isArray(letters) && letters.every(x => typeof x === 'string') && Array.isArray(mounts) && mounts.every(x => typeof x === 'string')
}

/** A disk detection kept in the store by an earlier session, when it has the shape this version writes; else null. */
const cachedDisks = (v: unknown): { at: number; disks: Disk[]; failed: boolean } | null => {
  if (typeof v !== 'object' || v === null) return null
  const f = fieldsOf(v)
  const at = f.get('at')
  const disks = f.get('disks')
  if (typeof at !== 'number' || !Array.isArray(disks) || disks.length === 0 || !disks.every(isDisk)) return null
  return { at, disks, failed: f.get('failed') === true }
}

/** Detects the physical disks (cached 12 hours in the store; `force` looks again). A failure leaves one lock for all disks. */
async function loadDisks(c: Ctx, $: EngineInterface, l: Layout, mode: DetectMode): Promise<void> {
  const now = await $.clock.now()
  c.s.lastDetect = now
  if (mode === 'cached') {
    try {
      const cached = cachedDisks(await $.store.get('disks'))
      if (cached && now - cached.at < DISK_CACHE_MS) {
        applyDisks(c, cached.disks)
        c.s.disksFailed = cached.failed
        return
      }
    } catch { /* no store: detect */ }
  }
  const out = l.isWindows
    ? await runOut($, ['powershell', '-NoProfile', '-NonInteractive', '-Command', DETECT_WINDOWS], DETECT_WINDOWS_TIMEOUT_MS)
    : await runOut($, DETECT_LSBLK, DETECT_LSBLK_TIMEOUT_MS)
  const found = out === null ? null : l.isWindows ? parseWindowsDisks(out) : parseLsblk(out)
  c.s.disksFailed = found === null
  // Network shares have no physical disk to look at: one lock stands for all of them.
  const detected = found && l.isWindows && !found.some(d => d.id === NET_DISK_ID)
    ? [...found, { id: NET_DISK_ID, label: 'network drives and shares (one shared lock)', letters: [], mounts: [], media: 'network' }]
    : found ?? [FALLBACK_DISK]
  applyDisks(c, detected)
  try { await $.store.set('disks', { at: now, disks: detected, failed: c.s.disksFailed }) } catch { /* not cached */ }
  if (c.s.disksFailed) toast($, 'Hardware Lock could not detect the disks: all disk jobs share one lock (Hardware Lock).', TOAST_WARN_MS)
}

/**
 * Runs a disk detection ('fresh' skips the 12-hour cache), or joins the one running: never two at once, so their results
 * cannot swap ids under each other. Never rejects. Side effects: replaces the session's disks, writes the cache, toasts a failure.
 */
export function detectDisks(c: Ctx, $: EngineInterface, l: Layout, mode: DetectMode): Promise<void> {
  if (c.s.detection) return c.s.detection
  const state = c.s
  const job: Promise<void> = loadDisks(c, $, l, mode).catch(() => undefined).finally(() => { if (state.detection === job) state.detection = null })
  c.s.detection = job
  return job
}

/** The session's working directory; the one session start saw when the engine cannot tell. Never throws. */
export async function sessionCwd(c: Ctx, $: EngineInterface): Promise<string> {
  try { return await $.session.cwd() } catch { return c.s.cwd }
}

/** Reads free RAM and CPU load from the machine: PowerShell on Windows, /proc elsewhere; {} when they cannot be had. */
async function readSystem($: EngineInterface, l: Layout): Promise<Readings> {
  if (l.isWindows) {
    const text = await runOut($, ['powershell', '-NoProfile', '-NonInteractive', '-Command', READ_WINDOWS], READING_TIMEOUT_MS)
    return text === null ? {} : parseWindowsReadings(text)
  }
  try {
    const cpus = Number((await runOut($, ['nproc'], READING_TIMEOUT_MS)) ?? 0)
    return parseProc(String(await $.fs.read('/proc/meminfo')), String(await $.fs.read('/proc/loadavg')), cpus)
  } catch { return {} }
}

/** The RAM and CPU reading, read again when the cached one is older than READING_CACHE_MS. */
async function systemReading(c: Ctx, $: EngineInterface, l: Layout, now: number): Promise<Readings> {
  if (!c.s.sys || now - c.s.sys.at > READING_CACHE_MS) {
    const data = await readSystem($, l)
    c.s.sys = { at: now, data }
  }
  return c.s.sys.data
}

/** The GPU reading (nvidia-smi), read again when the cached one is older than READING_CACHE_MS. */
async function gpuReading(c: Ctx, $: EngineInterface, now: number): Promise<Readings> {
  if (!c.s.gpu || now - c.s.gpu.at > READING_CACHE_MS) {
    const text = await runOut($, NVIDIA_SMI, READING_TIMEOUT_MS)
    c.s.gpu = { at: now, data: text === null ? {} : parseNvidiaSmi(text) }
  }
  return c.s.gpu.data
}

/** Live readings of what the needs touch, each cached READING_CACHE_MS (a minute); a reading that cannot be had is left out. Never throws. */
export async function readNow(c: Ctx, $: EngineInterface, l: Layout, needs: readonly string[]): Promise<Readings> {
  const now = await $.clock.now()
  const sys = needs.includes('cpu') || needs.includes('ram') ? await systemReading(c, $, l, now) : {}
  const gpu = needs.includes('gpu') || needs.includes('vram') ? await gpuReading(c, $, now) : {}
  return { ...sys, ...gpu }
}

/** The advisory load warnings for a run that needs `ids`, against the configured thresholds; none when the check fails. Never throws. */
export async function loadCheck(c: Ctx, $: EngineInterface, ids: readonly string[]): Promise<string[]> {
  try { return loadWarnings(await readNow(c, $, await layout(c, $), ids), [...ids], c.cfg.th) } catch { return [] }
}

/** Every resource id this session knows: the base resources, the detected disks and `disk-unmapped`. */
export const validIds = (c: Ctx): string[] => {
  const disks = c.s.disks.map(d => d.id)
  return [...BASE_RESOURCES, ...disks, ...(disks.includes(UNMAPPED_DISK_ID) ? [] : [UNMAPPED_DISK_ID])]
}

/** The label of a resource for people: a disk's description, else its id. */
export const labelOf = (c: Ctx, id: string): string =>
  c.s.disks.find(d => d.id === id)?.label ?? (id === UNMAPPED_DISK_ID ? 'paths on no listed disk (one shared lock)' : id)

/** A disk the detection has not listed yet (a letter it did not know): known by its id until the next detection. */
const placeholderDisk = (id: string): Disk => {
  const letter = /^disk-([A-Z])$/.exec(id)?.[1]
  return { id, label: letter ? `${letter}: (not detected yet)` : id, letters: letter ? [letter] : [], mounts: [], media: 'unknown media' }
}

/** The disk locks in the lock folder now: what sessions hold, under whatever ids their detections gave them. */
async function diskLocksPresent($: EngineInterface, l: Layout): Promise<string[]> {
  return (await listDir($, l.locks))?.filter(x => x.kind === 'dir' && (x.name === FALLBACK_DISK.id || x.name.startsWith('disk-'))).map(x => x.name) ?? []
}

/**
 * The disk ids a command needs (`need.withCwd`: the working directory's disk too). A letter no detection listed locks as
 * its own disk, and the detection is run again (not more than every 5 minutes). Sessions whose detection failed lock every disk as one (FALLBACK_DISK) while others lock
 * each disk: so a session without a detection also takes every disk lock present, and a session with one also takes the
 * one-for-all lock when it is present; all or none, as always.
 */
export async function disksFor(c: Ctx, $: EngineInterface, l: Layout, cwd: string, need: { command: string; withCwd: boolean }): Promise<DiskUse> {
  const use = diskUse(need.command, cwd, c.s.disks, l.isWindows, need.withCwd)
  const disks = use.ids
  if (disks.length === 0) return use
  const unknown = disks.filter(id => !c.s.disks.some(d => d.id === id) && id !== FALLBACK_DISK.id && id !== UNMAPPED_DISK_ID)
  if (unknown.length > 0) {
    c.s.disks = [...c.s.disks, ...unknown.map(placeholderDisk)]
    const now = await $.clock.now()
    if (l.isWindows && !c.s.detection && now - c.s.lastDetect > REDETECT_MS) void detectDisks(c, $, l, 'fresh')
  }
  const present = await diskLocksPresent($, l)
  const extra = c.s.disksFailed ? present.filter(id => id !== FALLBACK_DISK.id) : present.filter(id => id === FALLBACK_DISK.id)
  const why = { ...Object.fromEntries(extra.map(id => [id, 'a disk lock another session holds under another id'])), ...use.why }
  return { ids: [...new Set([...disks, ...extra])], why }
}
