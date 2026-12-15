import type { EngineInterface } from 'claude-code'

import type { Layout } from './logic'
import {
  BASE_RESOURCES, DETECT_LSBLK, DETECT_WINDOWS, FALLBACK_DISK, NET_DISK_ID, NVIDIA_SMI, READ_WINDOWS, UNMAPPED_DISK_ID,
  parseLsblk, parseNvidiaSmi, parseProc, parseWindowsDisks, parseWindowsReadings, resolveDisks,
} from './resources'
import type { Disk, Readings } from './resources'
import { fieldsOf, runOut, toast } from './io'
import type { Ctx } from './state'

// What the machine has: its physical disks (detected, cached, and placeholders for letters not seen yet), the resource
// ids that follow from them, and live load readings.

const DISK_CACHE_MS = 12 * 3_600_000
const READING_CACHE_MS = 60_000
/** A letter no detection knows is looked up again at most this often. */
const REDETECT_MS = 5 * 60_000
const READING_TIMEOUT_MS = 3_000

/** The resource ids this session holds or waits for now. */
const idsInUse = (c: Ctx): Set<string> => new Set([...[...c.s.holds.values()].map(h => h.id), ...[...c.s.waits.values()].flatMap(w => w.resources)])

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
async function loadDisks(c: Ctx, $: EngineInterface, l: Layout, force: boolean): Promise<void> {
  const now = await $.clock.now()
  c.s.lastDetect = now
  if (!force) {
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
    ? await runOut($, ['powershell', '-NoProfile', '-NonInteractive', '-Command', DETECT_WINDOWS], 20_000)
    : await runOut($, DETECT_LSBLK, 10_000)
  const found = out === null ? null : l.isWindows ? parseWindowsDisks(out) : parseLsblk(out)
  c.s.disksFailed = found === null
  let detected = found ?? [FALLBACK_DISK]
  // Network shares have no physical disk to look at: one lock stands for all of them.
  if (found && l.isWindows && !found.some(d => d.id === NET_DISK_ID)) detected = [...found, { id: NET_DISK_ID, label: 'network drives and shares (one shared lock)', letters: [], mounts: [], media: 'network' }]
  applyDisks(c, detected)
  try { await $.store.set('disks', { at: now, disks: detected, failed: c.s.disksFailed }) } catch { /* not cached */ }
  if (c.s.disksFailed) toast($, 'Hardware Lock could not detect the disks: all disk jobs share one lock (Hardware Lock).', 12_000)
}

/**
 * Runs a disk detection (`force` skips the 12-hour cache), or joins the one running: never two at once, so their results
 * cannot swap ids under each other. Never rejects. Side effects: replaces the session's disks, writes the cache, toasts a failure.
 */
export function detectDisks(c: Ctx, $: EngineInterface, l: Layout, force: boolean): Promise<void> {
  if (c.s.detection) return c.s.detection
  const state = c.s
  const job: Promise<void> = loadDisks(c, $, l, force).catch(() => undefined).finally(() => { if (state.detection === job) state.detection = null })
  c.s.detection = job
  return job
}

/** The session's working directory; the one session start saw when the engine cannot tell. Never throws. */
export async function sessionCwd(c: Ctx, $: EngineInterface): Promise<string> {
  try { return await $.session.cwd() } catch { return c.s.cwd }
}

/** Live readings of what the needs touch, each cached READING_CACHE_MS (a minute); a reading that cannot be had is left out. Never throws. */
export async function readNow(c: Ctx, $: EngineInterface, l: Layout, needs: readonly string[]): Promise<Readings> {
  const now = await $.clock.now()
  const out: Readings = {}
  if (needs.includes('cpu') || needs.includes('ram')) {
    if (!c.s.sys || now - c.s.sys.at > READING_CACHE_MS) {
      let data: Readings = {}
      if (l.isWindows) {
        const text = await runOut($, ['powershell', '-NoProfile', '-NonInteractive', '-Command', READ_WINDOWS], READING_TIMEOUT_MS)
        data = text === null ? {} : parseWindowsReadings(text)
      } else {
        try {
          const cpus = Number((await runOut($, ['nproc'], READING_TIMEOUT_MS)) ?? 0)
          data = parseProc(String(await $.fs.read('/proc/meminfo')), String(await $.fs.read('/proc/loadavg')), cpus)
        } catch { data = {} }
      }
      c.s.sys = { at: now, data }
    }
    Object.assign(out, c.s.sys.data)
  }
  if (needs.includes('gpu') || needs.includes('vram')) {
    if (!c.s.gpu || now - c.s.gpu.at > READING_CACHE_MS) {
      const text = await runOut($, NVIDIA_SMI, READING_TIMEOUT_MS)
      c.s.gpu = { at: now, data: text === null ? {} : parseNvidiaSmi(text) }
    }
    Object.assign(out, c.s.gpu.data)
  }
  return out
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
  try { return (await $.fs.list(l.locks)).filter(x => x.kind === 'dir' && (x.name === FALLBACK_DISK.id || x.name.startsWith('disk-'))).map(x => x.name) } catch { return [] }
}

/**
 * The disk ids a command needs (`withCwd`: the working directory's disk too). A letter no detection listed locks as its own disk, and the detection is run again (not
 * more than every 5 minutes). Sessions whose detection failed lock every disk as one (FALLBACK_DISK) while others lock
 * each disk: so a session without a detection also takes every disk lock present, and a session with one also takes the
 * one-for-all lock when it is present; all or none, as always.
 */
export async function disksFor(c: Ctx, $: EngineInterface, l: Layout, command: string, cwd: string, withCwd: boolean): Promise<string[]> {
  const disks = resolveDisks(command, cwd, c.s.disks, l.isWindows, withCwd)
  if (disks.length === 0) return disks
  const unknown = disks.filter(id => !c.s.disks.some(d => d.id === id) && id !== FALLBACK_DISK.id && id !== UNMAPPED_DISK_ID)
  if (unknown.length > 0) {
    for (const id of unknown) c.s.disks.push(placeholderDisk(id))
    const now = await $.clock.now()
    if (l.isWindows && !c.s.detection && now - c.s.lastDetect > REDETECT_MS) void detectDisks(c, $, l, true)
  }
  const present = await diskLocksPresent($, l)
  const extra = c.s.disksFailed ? present.filter(id => id !== FALLBACK_DISK.id) : present.filter(id => id === FALLBACK_DISK.id)
  return [...new Set([...disks, ...extra])]
}
