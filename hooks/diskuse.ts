import { capacityIn } from './capacity'
import type { Capacity } from './capacity'
import { kindOfId } from './demand'
import { MIN_DELTA_S, byThroughput, decayedPeak, diskDelta, priorPeak } from './diskload'
import type { Peak, RawDisk, RawDisks } from './diskload'
import type { Disk } from './disks'
import type { Lease } from './records'

// What a disk really did over the last minutes, and how much of an old disk lease an admission still counts
// (docs/semaphores.md, 0.4.10). Only disks, and only solid-state ones: a job that overbooks one for a moment runs slower,
// while a mechanical disk collapses under parallel access and memory cannot be given back at all. Pure.
//
// The evidence is built from cumulative counters: each span runs from the last reading kept to the next, so a sample that
// was missed, failed or overwritten by another session leaves a longer span, never a hole that reads as idle.

/**
 * A lease younger than this counts in full, and so does a tool lease inside which a command started less than this ago. Five minutes is also when a waiter at the head starts to reserve (AGING_MS),
 * and it leaves the whole of USE_WINDOW_MS inside the lease's own life after the couple of minutes a build may take to
 * get to its compile.
 */
export const IDLE_AFTER_MS = 5 * 60_000
/**
 * The same age on a disk measured by throughput (NVMe). Such a disk does many jobs' work side by side, and one that is
 * overbooked for a moment only slows down. The age leaves at least one reading (every 8 s, at most 10 s old when it is
 * used) within the lease's own life. A SATA disk keeps the 5 minutes: it has one short command queue and a tenth of the speed.
 */
export const NVME_IDLE_AFTER_MS = 20_000
/** The evidence must cover this long without a gap; its busiest span counts. */
export const USE_WINDOW_MS = 3 * 60_000
/** A span longer than this averages a burst away: the evidence starts again. Three sampler ticks and a slow probe fit. */
export const MAX_SPAN_MS = 30_000
/** The evidence must reach to within this of the decision (as old as a live reading may be). */
const USE_FRESH_MS = 10_000
/** Load units every old lease keeps counting, whatever was measured: at most 19 of them stand on one disk. */
export const IDLE_FLOOR = 5
/** Load units kept free above the busiest span measured. */
export const IDLE_MARGIN = 10
const PERCENT = 100

/** What a disk did from `from` to `to` (epoch ms): the larger of its busy share and its throughput share, 0-100. */
export type UseSpan = { from: number; to: number; load: number }

/** One disk's evidence: the counters read last, when, and the gapless spans before them (oldest first). */
export type DiskEvidence = { at: number; raw: RawDisk; spans: UseSpan[] }

/** The evidence per disk id. */
export type DiskUse = Record<string, DiskEvidence>

/** How far the counters' clock may run from ours over one span: each of its two readings is stamped after a probe of at most 5 s. */
const CLOCK_SLACK_S = 10

/** Whether the counters moved as working ones do: forwards, the disk's own clock with ours, and something was ever counted. */
const isSound = (prev: RawDisk, cur: RawDisk, elapsedMs: number): boolean => {
  const dt = cur.ti - prev.ti
  const idle = cur.idle !== undefined && prev.idle !== undefined ? cur.idle - prev.idle : undefined
  const busy = cur.busy !== undefined && prev.busy !== undefined ? cur.busy - prev.busy : undefined
  return cur.read + cur.write > 0 && cur.read >= prev.read && cur.write >= prev.write
    && Math.abs(dt - elapsedMs / 1000) <= CLOCK_SLACK_S
    && (idle ?? busy ?? -1) >= 0 && (idle ?? busy ?? 0) <= dt * 1.1
}

/** One disk's evidence after a reading at `at`: a span more, unchanged when nothing new was read, or begun again when the span would not be evidence. */
const advanced = (prev: DiskEvidence | undefined, raw: RawDisk, at: number, disk: Disk | undefined, peak: Peak | undefined): DiskEvidence => {
  const anew: DiskEvidence = { at, raw, spans: [] }
  if (!prev) return anew
  const elapsed = at - prev.at
  if (elapsed < MIN_DELTA_S * 1000) return elapsed < -MAX_SPAN_MS ? anew : prev
  if (elapsed > MAX_SPAN_MS || !isSound(prev.raw, raw, elapsed)) return anew
  const bps = Math.max(peak ? decayedPeak(peak, at) : 0, priorPeak(disk))
  const d = diskDelta(prev.raw, raw, disk, bps)
  if (!d) return anew
  const load = Math.min(Math.max(d.busy, (d.bps / bps) * PERCENT), PERCENT)
  const kept = prev.spans.filter(s => s.to > at - USE_WINDOW_MS - MAX_SPAN_MS)
  return { at, raw, spans: [...kept, { from: prev.at, to: at, load }] }
}

/** The evidence moved on by a sample's raw counters; a disk the reading left out keeps what it had and so grows too old to count. */
export const advanceUse = (prev: Readonly<DiskUse>, s: { raw?: RawDisks; rawAt?: number; peaks?: Readonly<Record<string, Peak>> }, disks: readonly Disk[]): DiskUse => {
  const { raw, rawAt } = s
  if (!raw || rawAt === undefined) return { ...prev }
  return { ...prev, ...Object.fromEntries(Object.entries(raw).map(([id, r]) => [id, advanced(prev[id], r, rawAt, disks.find(d => d.id === id), s.peaks?.[id])])) }
}

/** How far back a record's gapless spans reach. */
const reachOf = (e: DiskEvidence): number => e.spans[0]?.from ?? e.at

/**
 * Of two records of one disk, the one that reaches back further, moved on by the other's counters when those were read
 * later: a session that has just started writes a new but empty record, which must not wipe what others watched. A burst
 * the later record saw within the span that joins them is kept. The later record itself, when they cannot be joined.
 */
const joined = (a: DiskEvidence, b: DiskEvidence, disk: Disk | undefined, peak: Peak | undefined): DiskEvidence => {
  const [old, late] = a.at <= b.at ? [a, b] : [b, a]
  if (reachOf(old) >= reachOf(late)) return late
  const on = advanced(old, late.raw, late.at, disk, peak)
  const seen = Math.max(0, ...late.spans.filter(s => s.to > old.at).map(s => s.load))
  const last = on.spans.at(-1)
  // Read at nearly the same moment: nothing to join, unless the later one saw something in between.
  if (on === old) return seen > 0 ? late : old
  return last ? { ...on, spans: [...on.spans.slice(0, -1), { ...last, load: Math.max(last.load, seen) }] } : late
}

/** Two records of the evidence as one, disk by disk (see `joined`). */
export const mergeUse = (a: Readonly<DiskUse>, b: Readonly<DiskUse>, disks: readonly Disk[], peaks: Readonly<Record<string, Peak>> = {}): DiskUse => ({
  ...a, ...Object.fromEntries(Object.entries(b).map(([id, e]) => { const mine = a[id]; return [id, mine ? joined(mine, e, disks.find(d => d.id === id), peaks[id]) : e] })),
})

/** The busiest span of `id` in the USE_WINDOW_MS before `now`; undefined when the evidence is missing, too old or does not reach back that far. */
export const busiestOf = (use: Readonly<DiskUse>, id: string, now: number): number | undefined => {
  const e = use[id]
  if (!e || Math.abs(now - e.at) > USE_FRESH_MS) return undefined
  const first = e.spans[0]
  if (!first || first.from > now - USE_WINDOW_MS) return undefined
  return Math.max(...e.spans.filter(s => s.to > now - USE_WINDOW_MS).map(s => s.load))
}

/** Everything the count is judged against. */
export type CountInput = {
  use: Readonly<DiskUse>
  /** The fresh measured load per resource: a disk without one counts in full. */
  measured: Readonly<Record<string, number | undefined>>
  caps: Readonly<Record<string, Capacity>>
  disks: readonly Disk[]
  now: number
  /** Disks whose leases all count in full: an older session's waiter, who sees nothing but full grants, has the claim (queueclaims.ts). */
  inFull?: 'all' | readonly string[]
  /** Disks whose leases count in full for IDLE_AFTER_MS whatever the disk is: a waiter of 0.4.10 or 0.4.11, which counts them so, has the claim. */
  slowOn?: readonly string[]
}

/** Whether a disk is known to be solid-state; an unknown one is treated as mechanical. */
export const isSolid = (d: Disk | undefined): boolean => d !== undefined && d.media !== 'HDD' && (d.media === 'SSD' || byThroughput(d))

/** How old a lease must be before its share of disk `id` may count less than granted. */
const idleAfter = (id: string, f: CountInput): number =>
  byThroughput(f.disks.find(d => d.id === id)) && !f.slowOn?.includes(id) ? NVME_IDLE_AFTER_MS : IDLE_AFTER_MS

/** Whether `l`'s share of disk `id` can ever count less than granted: a job's or the tool's, and not the whole disk. */
const isShare = (l: Lease, id: string, caps: Readonly<Record<string, Capacity>>): boolean =>
  (l.kind === 'command' || l.kind === 'background' || l.kind === 'tool') && !l.exclusive.includes(id) && (l.amounts[id] ?? 0) < capacityIn(caps, id).cap

/** The least `l` may come to count for on resource `id`, once it is old and idle: the floor for a share of a solid-state disk, else its grant. */
export const leastCounted = (l: Lease, id: string, caps: Readonly<Record<string, Capacity>>, disks: readonly Disk[]): number => {
  const amount = l.amounts[id] ?? 0
  return kindOfId(id) === 'disk' && isSolid(disks.find(d => d.id === id)) && isShare(l, id, caps) ? Math.min(amount, IDLE_FLOOR) : amount
}

/** Whether `l`'s share of disk `id` may count less than granted now: one that can, and is old enough. */
const mayShrink = (l: Lease, id: string, f: CountInput): boolean =>
  isShare(l, id, f.caps) && f.now - Math.max(l.acquiredAt, l.usedAt ?? 0) > idleAfter(id, f)

/** What the old leases on disk `id` count for, by lease id: together the busiest use measured and a margin, each at least the floor and at most its grant. */
const countedOn = (id: string, leases: readonly Lease[], f: CountInput): Map<string, number> => {
  if (f.inFull === 'all' || f.inFull?.includes(id)) return new Map()
  const now = f.measured[id], busiest = busiestOf(f.use, id, f.now)
  if (now === undefined || busiest === undefined || !isSolid(f.disks.find(d => d.id === id))) return new Map()
  const old = leases.filter(l => id in l.amounts && mayShrink(l, id, f)).map(l => ({ key: l.leaseId, amount: l.amounts[id] ?? 0, floor: Math.min(l.amounts[id] ?? 0, IDLE_FLOOR) }))
  const floors = old.reduce((sum, l) => sum + l.floor, 0)
  // The counters cannot tell whose use it is, so all of it is charged to the old leases: young ones and outside use are
  // then partly counted twice, which only refuses more.
  let rest = Math.max(Math.ceil(Math.max(busiest, now)) + IDLE_MARGIN - floors, 0)
  let room = old.reduce((sum, l) => sum + l.amount - l.floor, 0)
  if (rest >= room) return new Map()
  return new Map(old.map(l => {
    const above = l.amount - l.floor
    const share = room > 0 ? Math.min(Math.ceil((rest * above) / room), above, rest) : 0
    rest -= share
    room -= above
    return [l.key, l.floor + share]
  }))
}

/**
 * The leases as an admission counts them: old, idle shares of solid-state disks at what is still used of them (see the
 * constants above), everything else at the full grant. The records themselves stay as they are: a holder keeps its grant.
 */
export const countedLeases = (leases: readonly Lease[], f: CountInput): Lease[] => {
  const ids = [...new Set(leases.flatMap(l => Object.keys(l.amounts)))].filter(id => kindOfId(id) === 'disk')
  const byDisk = ids.map(id => ({ id, counts: countedOn(id, leases, f) })).filter(d => d.counts.size > 0)
  return leases.map(l => {
    const less = byDisk.flatMap(d => { const n = d.counts.get(l.leaseId); return n === undefined ? [] : [[d.id, n] as const] })
    return less.length > 0 ? { ...l, amounts: { ...l.amounts, ...Object.fromEntries(less) } } : l
  })
}

/** The evidence in a samples file's `diskUse` field; anything that is not evidence is left out. Never throws. */
export const parseDiskUse = (v: unknown, rawOf: (v: unknown) => RawDisks | undefined): DiskUse => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return {}
  return Object.fromEntries(Object.entries(v).flatMap(([id, e]: [string, unknown]) => {
    if (e === null || typeof e !== 'object') return []
    const f = new Map<string, unknown>(Object.entries(e))
    const at = f.get('at'), raw = rawOf({ [id]: f.get('raw') })?.[id], spans = spansOf(f.get('spans'))
    return typeof at === 'number' && raw && spans && (spans.at(-1)?.to ?? at) === at ? [[id, { at, raw, spans }]] : []
  }))
}

/** The spans of an array when every one is whole and they follow each other without a gap; else undefined. */
const spansOf = (v: unknown): UseSpan[] | undefined => {
  if (!Array.isArray(v)) return undefined
  const spans = v.flatMap((x: unknown): UseSpan[] => {
    const f = new Map<string, unknown>(x !== null && typeof x === 'object' ? Object.entries(x) : [])
    const from = f.get('from'), to = f.get('to'), load = f.get('load')
    return typeof from === 'number' && typeof to === 'number' && typeof load === 'number' && to > from && to - from <= MAX_SPAN_MS && load >= 0 ? [{ from, to, load }] : []
  })
  return spans.length === v.length && spans.every((s, i) => i === 0 || spans[i - 1]?.to === s.from) ? spans : undefined
}
