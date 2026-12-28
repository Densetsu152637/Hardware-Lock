import { isCargoClass, kindOfId } from './demand'
import type { Lease } from './records'

// Learned per-workload profiles (docs/semaphores.md section 5): attribution of measured use to leases per sample interval
// (solo: full samples; shared: raise-only), the run value at release (the peak for RAM, the p90 otherwise), the EWMA
// factor over the static prior, the estimate with its floor, and the bounded store. Pure.

/** One profile entry: the factor over the prior (EWMA), how many runs it has learned from, when, and the disk read share. */
export type Entry = { f: number; n: number; at: number; r?: number }

/** The store (`v2/profiles.json`). */
export type Profiles = { v: 1; entries: Record<string, Entry> }

/** How fast a factor follows new runs. */
export const PROFILE_ALPHA = 0.3
/** Runs before an estimate follows the measurement. */
export const MIN_RUNS = 3
/** Headroom over the learned factor. */
export const HEADROOM = 1.2
/** The most entries kept; the least recently updated go first. */
export const MAX_ENTRIES = 256
/** A shared interval records only when measured use exceeds the estimates by this much. */
export const SHARED_RAISE = 1.1
/** The samples a lease needs before its run counts. */
export const MIN_SAMPLES = 2
const P90 = 0.9

/** An empty store. */
export const emptyProfiles = (): Profiles => ({ v: 1, entries: {} })

/**
 * Whether a resource learns from a run's peak rather than its p90: RAM, the owner's decision. A build's RAM comes in
 * short link-phase peaks (a cargo test link wave reached 21 GB against a 14.7 GB lease learned from the p90); the p90
 * of a run skips them, and running out of RAM is the failure leases exist to prevent.
 */
export const learnsPeak = (id: string): boolean => kindOfId(id) === 'ram'

/** Suffix of a key learned from peaks (0.4.3): `cargo|ram@peak`. A 0.4.2 session keeps such entries but never reads them. */
const PEAK_SUFFIX = '@peak'

/** Suffix of a key learned on a solid-state disk, whose prior differs from a mechanical one's (0.5.3): older sessions keep such entries and never read them. */
const SOLID_SUFFIX = '@ssd'

/** The key of a class on a resource: `class|id`, with `@peak` for a resource that learns peaks and `@ssd` for a solid-state disk. */
export const profileKey = (cls: string, id: string, solid = false): string => `${cls}|${id}${learnsPeak(id) ? PEAK_SUFFIX : solid ? SOLID_SUFFIX : ''}`

/** Whether a stored key is current: a peak-learning resource's key without `@peak` was learned from the p90 (before 0.4.3). */
const isCurrentKey = (key: string): boolean => {
  const id = key.slice(key.lastIndexOf('|') + 1)
  return id.endsWith(PEAK_SUFFIX) || !learnsPeak(id)
}

/** Reads the store's text; a corrupt or foreign file reads as empty (and is rewritten by the next update). Never throws. */
export const parseProfiles = (text: string): Profiles => {
  try {
    const o: unknown = JSON.parse(text)
    if (o === null || typeof o !== 'object') return emptyProfiles()
    const f = new Map(Object.entries(o))
    const entries = f.get('entries')
    if (f.get('v') !== 1 || entries === null || typeof entries !== 'object') return emptyProfiles()
    return { v: 1, entries: Object.fromEntries(Object.entries(entries).flatMap(([k, e]) => {
      if (e === null || typeof e !== 'object') return []
      const m = new Map(Object.entries(e))
      const fv = m.get('f'), n = m.get('n'), at = m.get('at'), r = m.get('r')
      if (typeof fv !== 'number' || !(fv > 0) || typeof n !== 'number' || typeof at !== 'number') return []
      // A RAM entry learned from the p90 (before 0.4.3) is dropped: its class starts again from the prior.
      if (!isCurrentKey(k)) return []
      return [[k, { f: fv, n, at, ...(typeof r === 'number' ? { r } : {}) }]]
    })) }
  } catch { return emptyProfiles() }
}

/** The floor of a learned factor: 0.5 for memory (an under-estimate risks OOM), 0.25 for cpu, disk and GPU compute; a solid-state disk's prior is as small as it gets. */
export const floorOf = (id: string, solid = false): number => {
  if (solid) return 1
  const kind = kindOfId(id)
  return kind === 'ram' || kind === 'vram' ? 0.5 : 0.25
}

/** The class whose factor stands in until `cls` has learned its own: `cargo` for Cargo's test runs, which it covered before 0.5.3, and for a line of both. */
const standInOf = (cls: string): string | undefined => (cls !== 'cargo' && cls.split('+').every(isCargoClass) ? 'cargo' : undefined)

/** The factor to apply to a prior: max(f × 1.2, floor) once learned from MIN_RUNS runs, else 1. */
export const factorOf = (p: Profiles, cls: string, id: string, solid = false): number => {
  const e = p.entries[profileKey(cls, id, solid)]
  if (e && e.n >= MIN_RUNS) return Math.max(e.f * HEADROOM, floorOf(id, solid))
  const standIn = standInOf(cls)
  return standIn === undefined ? 1 : factorOf(p, standIn, id, solid)
}

/** The 90th percentile of samples (nearest rank). */
export const p90 = (xs: readonly number[]): number => {
  const sorted = [...xs].sort((a, b) => a - b)
  return sorted[Math.min(Math.ceil(P90 * sorted.length) - 1, sorted.length - 1)] ?? 0
}

/** A lease's samples on one resource: values, and whether each was raise-only (from a shared interval). */
export type Track = { values: number[]; raiseOnly: boolean[]; /** A load: the same samples with only the use beyond the grants taken out. */ upper?: number[] }

/**
 * One interval's attribution to a lease on one resource: solo (the only lease on it the whole interval, no 0.3 lock), a
 * full sample of measured − baseline; shared, a raise-only sample estimate × (measured − baseline) / Σ estimates when
 * measured − baseline exceeds 1.1 × Σ estimates; otherwise none.
 */
export const attribute = (a: { measured: number; baseline: number; estimate: number; sumEstimates: number; solo: boolean }): { value: number; raiseOnly: boolean } | null => {
  const over = a.measured - a.baseline
  if (a.solo) return { value: Math.max(over, 0), raiseOnly: false }
  if (a.sumEstimates <= 0 || over <= SHARED_RAISE * a.sumEstimates) return null
  return { value: (a.estimate * over) / a.sumEstimates, raiseOnly: true }
}

/** What a run teaches one profile entry: the run's factor over its prior, and whether only raise-only samples gave it. */
export type Run = { key: string; factor: number; raiseOnly: boolean; readShare?: number; /** A load: the most the run can have used, where `factor` is the least; what others used is known only to lie between. */ upper?: number }

/**
 * The run of a lease on one resource at release: the peak (RAM) or p90 of its samples over its prior; null with fewer
 * than MIN_SAMPLES or no prior.
 */
export const runOf = (cls: string, id: string, t: Track, prior: number | undefined, readShare?: number, solid = false): Run | null => {
  if (t.values.length < MIN_SAMPLES || !prior || prior <= 0) return null
  const valueOf = (xs: readonly number[]) => (learnsPeak(id) ? Math.max(...xs) : p90(xs))
  return { key: profileKey(cls, id, solid), factor: valueOf(t.values) / prior, raiseOnly: t.raiseOnly.every(Boolean), ...(t.upper ? { upper: valueOf(t.upper) / prior } : {}), ...(readShare !== undefined ? { readShare } : {}) }
}

/**
 * The store after one run: the entry's factor moved by EWMA (a raise-only run never lowers it), bounded to MAX_ENTRIES. A
 * run known only within bounds moves a factor (or the prior's 1) that lies outside them, to the nearer one.
 */
export const learned = (p: Profiles, run: Run, now: number): Profiles => {
  const was = p.entries[run.key]
  if (was && run.raiseOnly && run.factor <= was.f) return p
  const to = run.raiseOnly || run.upper === undefined ? run.factor : Math.max(Math.min(was?.f ?? 1, run.upper), run.factor)
  const f = was ? was.f + PROFILE_ALPHA * (to - was.f) : to
  const r = run.readShare === undefined ? was?.r : was?.r === undefined ? run.readShare : was.r + PROFILE_ALPHA * (run.readShare - was.r)
  const entry: Entry = { f, n: (was?.n ?? 0) + 1, at: now, ...(r !== undefined ? { r } : {}) }
  const all = Object.entries({ ...p.entries, [run.key]: entry }).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_ENTRIES)
  return { v: 1, entries: Object.fromEntries(all) }
}

/** The store with the entries of `cls` (or all of them) removed. */
export const resetProfiles = (p: Profiles, cls?: string): Profiles =>
  ({ v: 1, entries: cls ? Object.fromEntries(Object.entries(p.entries).filter(([k]) => !k.startsWith(`${cls}|`))) : {} })

/** Whether a lease's class is learned on `id`: not when it holds it whole (exclusive classes are never learned down). */
export const isLearned = (lease: Lease, id: string): boolean => !lease.exclusive.includes(id)
