import type { Jiffies, Memory } from './resources'
import type { Peak, RawDisks } from './diskload'
import { nextBaseline, nextFloor, nextLoadFloor } from './ledger'
import type { LiveReading, Usage } from './ledger'
import { kindOfId } from './demand'
import { parseDiskUse } from './diskuse'
import type { DiskUse } from './diskuse'

// The machine-wide samples file (`v2/samples.json`) and what the live clause reads from it: measured memory per
// resource, measured load per disk and GPU, the outside baselines, and which probes answered. Pure.

/** A reading for the live clause must be at most this old where a probe works. */
export const READING_GATE_MS = 10_000

/** The probes a sample may carry: busy cores, RAM, GPU memory, GPU compute, disk load. */
export type Probe = 'cpu' | 'ram' | 'vram' | 'gpu' | 'disk'

/** What one sample measured, per resource id: memory (MiB used and total) and load (0-100 units). */
export type Derived = { mem: Record<string, Memory>; load: Record<string, number>; /** Disks: the share of bytes read in the interval. */ readShare?: Record<string, number> }

/** The samples file: when it was taken, what it measured, the outside baselines, the probes that answered, and raw counters for deltas. */
export type Samples = {
  at: number
  derived: Derived
  baseline: Record<string, number>
  /** The outside use measured with no lease on it. Memory: the baseline never decays under it. A load (0.5.3): only learning subtracts it. */
  floor?: Record<string, number>
  probes: Probe[]
  /** Raw disk counters for the next delta. */
  raw?: RawDisks
  /** When `raw` was read. */
  rawAt?: number
  /** Linux: /proc/stat jiffies at `at`, for the next sample's busy cores. */
  cpuRaw?: Jiffies
  /** Each disk's peak throughput, for the NVMe throughput share. */
  peaks?: Record<string, Peak>
  /** The previous sample's time, for the attribution interval. */
  prevAt?: number
  /** Lease ids released in the interval: attribution skips it. */
  released?: string[]
  /** The lease ids active at `at`, to tell the next sample which were released. */
  leaseIds?: string[]
  /** The disks the last host query that answered listed (carried forward): a disk it did not list has no probe. */
  listed?: string[]
  /** What each disk did over the last minutes (diskuse.ts). A session before 0.4.10 writes the file without it. */
  diskUse?: DiskUse
  /** When mouse or keyboard were last used (epoch ms), 0 where the system does not say. A session before 0.5.1 writes the file without it. */
  inputAt?: number
}

const PROBES: readonly string[] = ['cpu', 'ram', 'vram', 'gpu', 'disk']

/** The strings of an array. */
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

/** The finite numbers of an object, by key. */
const numbers = (v: unknown): Record<string, number> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter((e): e is [string, number] => typeof e[1] === 'number' && Number.isFinite(e[1]))) : {}

/** The memory readings of an object, by key. */
const memories = (v: unknown): Record<string, Memory> => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return {}
  return Object.fromEntries(Object.entries(v).flatMap(([k, m]) => {
    const n = numbers(m)
    return n.used !== undefined && n.total !== undefined && n.total > 0 ? [[k, { used: n.used, total: n.total }]] : []
  }))
}

/** The raw disk counters of an object: each entry with numeric time bases and byte counts. */
const rawOf = (v: unknown): RawDisks | undefined => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined
  const out: RawDisks = Object.fromEntries(Object.entries(v).flatMap(([k, r]) => {
    const n = numbers(r)
    if (n.ti === undefined || n.tb === undefined || n.read === undefined || n.write === undefined || (n.idle === undefined && n.busy === undefined)) return []
    return [[k, { ti: n.ti, tb: n.tb, read: n.read, write: n.write, ...(n.idle !== undefined ? { idle: n.idle } : {}), ...(n.busy !== undefined ? { busy: n.busy } : {}) }]]
  }))
  return Object.keys(out).length > 0 ? out : undefined
}

/** Jiffies of an object, or undefined. */
const jiffiesOf = (v: unknown): Jiffies | undefined => {
  const n = numbers(v)
  return n.busy !== undefined && n.total !== undefined ? { busy: n.busy, total: n.total } : undefined
}

/** The disk peaks of an object. */
const peaksOf = (v: unknown): Record<string, Peak> => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return {}
  return Object.fromEntries(Object.entries(v).flatMap(([k, p]) => { const n = numbers(p); return n.bps !== undefined && n.at !== undefined ? [[k, { bps: n.bps, at: n.at }]] : [] }))
}

/** Reads the samples file's text; null when it is not one. Never throws. */
export const parseSamples = (text: string): Samples | null => {
  try {
    const o: unknown = JSON.parse(text)
    if (o === null || typeof o !== 'object' || Array.isArray(o)) return null
    const f = new Map(Object.entries(o))
    const at = f.get('at'), derived = f.get('derived'), probes = f.get('probes'), released = f.get('released'), prevAt = f.get('prevAt'), rawAt = f.get('rawAt'), inputAt = f.get('inputAt')
    if (typeof at !== 'number') return null
    const d = derived !== null && typeof derived === 'object' ? new Map(Object.entries(derived)) : new Map<string, unknown>()
    return {
      at,
      derived: { mem: memories(d.get('mem')), load: numbers(d.get('load')), readShare: numbers(d.get('readShare')) },
      baseline: numbers(f.get('baseline')),
      ...(f.has('floor') ? { floor: numbers(f.get('floor')) } : {}),
      probes: Array.isArray(probes) ? probes.filter((p): p is Probe => typeof p === 'string' && PROBES.includes(p)) : [],
      ...(rawOf(f.get('raw')) ? { raw: rawOf(f.get('raw')) } : {}),
      ...(typeof rawAt === 'number' ? { rawAt } : {}),
      ...(jiffiesOf(f.get('cpuRaw')) ? { cpuRaw: jiffiesOf(f.get('cpuRaw')) } : {}),
      peaks: peaksOf(f.get('peaks')),
      ...(typeof prevAt === 'number' ? { prevAt } : {}),
      ...(Array.isArray(released) ? { released: released.filter((x): x is string => typeof x === 'string') } : {}),
      ...(Array.isArray(f.get('leaseIds')) ? { leaseIds: strings(f.get('leaseIds')) } : {}),
      ...(Array.isArray(f.get('listed')) ? { listed: strings(f.get('listed')) } : {}),
      ...(f.has('diskUse') ? { diskUse: parseDiskUse(f.get('diskUse'), rawOf) } : {}),
      ...(typeof inputAt === 'number' ? { inputAt } : {}),
    }
  } catch { return null }
}

/** The probe that measures resource `id`, or undefined for one nothing measures (device). */
export const probeOf = (id: string): Probe | undefined => {
  const kind = kindOfId(id)
  return kind === 'cpu' || kind === 'ram' || kind === 'vram' || kind === 'gpu' || kind === 'disk' ? kind : undefined
}

/** The measured use of `id` in a sample: memory used (MiB) or load (units); undefined when not measured. */
export const usedIn = (d: Derived, id: string): number | undefined => d.mem[id]?.used ?? d.load[id]

/** The baselines after a sample: each measured resource's moved by its use and the active grants on it, memory never under its idle floor. */
export const baselinesAfter = (prev: Readonly<Record<string, number>>, d: Derived, grants: Readonly<Usage>, floors: Readonly<Record<string, number>> = {}): Record<string, number> => {
  const ids = [...new Set([...Object.keys(d.mem), ...Object.keys(d.load)])]
  return { ...prev, ...Object.fromEntries(ids.flatMap(id => {
    const used = usedIn(d, id)
    return used === undefined ? [] : [[id, nextBaseline(prev[id], used, grants[id] ?? 0, d.mem[id] ? floors[id] ?? 0 : 0)]]
  })) }
}

/** The idle floors after a sample: raised only where no lease is active (nextFloor, nextLoadFloor). */
export const floorsAfter = (prev: Readonly<Record<string, number>>, d: Derived, grants: Readonly<Usage>): Record<string, number> => ({
  ...prev, ...Object.fromEntries([...Object.keys(d.mem), ...Object.keys(d.load)].flatMap(id => {
    const next = (d.mem[id] ? nextFloor : nextLoadFloor)(prev[id], usedIn(d, id) ?? 0, grants[id] ?? 0)
    return next === undefined ? [] : [[id, next]]
  })),
})

/** What the live clause needs of one resource beyond the sample: its total (memory) or ceiling (load) and its margin. */
export type Bound = { total: number; margin: number; /** RAM: the owner's reserve (MiB). */ reserve?: number; /** CPU: outside use up to this counts as none (noisy readings). */ noise?: number }

/** The live reading of `id` from a sample, or undefined when it holds none. */
export const liveReading = (s: Samples, id: string, bound: Bound): LiveReading | undefined => {
  const used = usedIn(s.derived, id)
  if (used === undefined) return undefined
  return {
    total: bound.total, used, baseline: s.baseline[id] ?? Math.max(used, 0), margin: bound.margin,
    ...(bound.noise !== undefined ? { noise: bound.noise } : {}), ...(bound.reserve !== undefined ? { reserve: bound.reserve } : {}), ...(s.derived.mem[id] === undefined ? { load: true } : {}),
  }
}

/** Whether a sample taken at `at` is fresh enough for the live clause at `now`. */
export const isFresh = (at: number, now: number): boolean => now - at <= READING_GATE_MS && at <= now + READING_GATE_MS
