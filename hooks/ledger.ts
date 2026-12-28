import { capacityIn, mostOf } from './capacity'
import type { Capacity } from './capacity'
import type { Lease } from './records'

// Lease mode's ledger: what the active leases hold, whether a request fits beside them, and the live clause against
// measured use. Pure. Every active lease counts its full amount for its whole life (docs/semaphores.md section 2a).

/** An amount per resource id. */
export type Usage = Record<string, number>

/** What a request asks: an amount per resource id, and the ids it wants whole. */
export type Request = { amounts: Usage; exclusive: readonly string[]; /** The unscaled priors of learned amounts, kept on the lease. */ priors?: Usage }

/** One measured resource as the live clause sees it: its total (physical or ceiling), what is used now, the outside baseline and the margin kept free. */
export type LiveReading = {
  total: number; used: number; baseline: number; margin: number
  /** CPU: measured outside use up to this much is noise and counts as none (load averages and instantaneous CPU % are noisy). */
  noise?: number
  /** RAM: what an active owner's reserve asks to stay free instead of the margin; it gives way to a request that could not run beside it even alone. */
  reserve?: number
  /**
   * A load (cpu, disk, GPU compute) rather than memory: outside use is what the fresh reading shows beyond the active
   * grants, with no sticky baseline (overcommit there only slows jobs, so a lease's past overuse must not hold waiters out).
   */
  load?: boolean
}

/** Why a resource refused a request. */
export type Shortfall = { id: string; reason: 'ledger' | 'live' | 'exclusive' | 'owner'; need: number; free: number; /** `owner`: the rule of the owner's switch that refused it, in words. */ why?: string; /** `owner`: the lease id of the job that has the machine's one place. */ holder?: string }

/** Whether a request fits: yes, or the resources that refused it. */
export type Fit = { ok: true } | { ok: false; short: Shortfall[] }

/** The sum of a usage map over its ids, added to another. */
export const addUsage = (a: Readonly<Usage>, b: Readonly<Usage>): Usage =>
  Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map(id => [id, (a[id] ?? 0) + (b[id] ?? 0)]))

/** What one lease holds of each resource: its amounts, an exclusive resource at its full capacity. */
export const leaseUsage = (lease: Lease, caps: Readonly<Record<string, Capacity>>): Usage => Object.fromEntries(
  Object.entries(lease.amounts).map(([id, n]) => [id, lease.exclusive.includes(id) ? Math.max(capacityIn(caps, id).cap, n) : n]))

/**
 * What the ledger holds of each resource: the full amounts of every active lease (capacity where one is exclusive), and
 * the whole of every resource a live 0.3 lock (not a bridge) holds.
 */
export const ledgerUsed = (leases: readonly Lease[], caps: Readonly<Record<string, Capacity>>, lockedWhole: readonly string[]): Usage => {
  const sums = leases.map(l => leaseUsage(l, caps)).reduce(addUsage, {})
  return { ...sums, ...Object.fromEntries(lockedWhole.map(id => [id, capacityIn(caps, id).cap])) }
}

/**
 * The outside use of a measured resource, estimated (not bounded). Memory: what is used beyond the active grants, or the
 * outside baseline, whichever is larger (outside growth during a lease is booked to the leases until it shows above the
 * baseline: section 2a's residual risk). A load: what the fresh reading shows beyond the active grants, never below 0.
 */
export const outsideOf = (r: LiveReading, activeGrants: number): number =>
  r.load ? Math.max(r.used - activeGrants, 0) : Math.max(r.baseline, r.used - activeGrants)

/** What the active leases are estimated to use now, at most their grants: measured use above the baseline (memory) or the measured use (a load). */
export const realizedOf = (r: LiveReading, activeGrants: number): number =>
  Math.min(Math.max(r.load ? r.used : r.used - r.baseline, 0), activeGrants)

/** Everything one fit is judged against. */
export type FitInput = {
  req: Request
  /** The ledger's sums of the active leases (and 0.3 locks held whole). */
  used: Readonly<Usage>
  /** What waiters ahead of the requester claim. */
  claimed: Readonly<Usage>
  caps: Readonly<Record<string, Capacity>>
  /** Readings of the measured resources that have one; a resource without one is judged on the ledger alone. */
  live: Readonly<Record<string, LiveReading>>
  /**
   * The grants of the active leases that were already active when the readings were taken: a load subtracts only these
   * from its reading (a grant committed after it is not in it, and counts in full on top). Absent: none.
   */
  sampled?: Readonly<Usage>
  /** The reserve does not give way: a smaller request would do. */
  firmReserve?: boolean
}

/** One resource's shortfall under the ledger clause, or null when it fits. */
const ledgerShort = (id: string, f: FitInput): Shortfall | null => {
  const cap = capacityIn(f.caps, id).cap
  const taken = (f.used[id] ?? 0) + (f.claimed[id] ?? 0)
  if (f.req.exclusive.includes(id)) return taken === 0 ? null : { id, reason: 'exclusive', need: cap, free: Math.max(cap - taken, 0) }
  const need = f.req.amounts[id] ?? 0
  // Cores: the owner's reserve gives way only as far as this request needs with nothing else granted.
  return taken + need <= Math.max(cap, Math.min(need, mostOf(capacityIn(f.caps, id)))) ? null : { id, reason: 'ledger', need, free: Math.max(cap - taken, 0) }
}

/**
 * One measured resource's shortfall under the live clause, or null when it fits: outside + the grants of the active
 * leases and claims + the request + the margin must stay within the total. An exclusive request is judged by the ledger
 * alone (nothing else may hold the resource while it does).
 */
const liveShort = (id: string, f: FitInput): Shortfall | null => {
  const r = f.live[id]
  if (!r || f.req.exclusive.includes(id)) return null
  const active = f.used[id] ?? 0
  const sum = active + (f.claimed[id] ?? 0)
  const need = f.req.amounts[id] ?? 0
  // A job that needs the reserved cores too shares them with the owner's own programs: their use up to the reserve does not hold it out.
  const cap = capacityIn(f.caps, id)
  const ignored = Math.max(r.noise ?? 0, need > cap.cap ? mostOf(cap) - cap.cap : 0)
  const outside = Math.max(outsideOf(r, r.load ? Math.min(f.sampled?.[id] ?? 0, active) : active) - ignored, 0)
  // The reserve gives way only as far as this request needs with nothing else granted: beside others it waits for them.
  const margin = Math.max(r.margin, f.firmReserve ? r.reserve ?? 0 : Math.min(r.reserve ?? 0, r.total - outside - need))
  const room = r.total - margin - outside - sum
  return need <= room ? null : { id, reason: 'live', need, free: Math.max(Math.floor(room), 0) }
}

/** Whether a request fits on every resource it names: the ledger clause for all, and the live clause for measured ones. */
export const fits = (f: FitInput): Fit => {
  const ids = [...new Set([...Object.keys(f.req.amounts), ...f.req.exclusive])].sort()
  const short = ids.flatMap(id => {
    const s = ledgerShort(id, f) ?? liveShort(id, f)
    return s ? [s] : []
  })
  return short.length === 0 ? { ok: true } : { ok: false, short }
}

/** The largest `j` in [lo, hi] whose request fits, or null when none does (tried from the top). */
export const largestFit = (lo: number, hi: number, fitsAt: (j: number) => boolean): number | null => {
  for (let j = hi; j >= lo; j--) if (fitsAt(j)) return j
  return null
}

/** How fast the outside baseline follows use beyond the active grants, sample by sample. */
export const BASELINE_ALPHA = 0.3

/**
 * The next outside baseline of a measured resource: raised at once whenever use beyond the active grants exceeds it,
 * else moved by EWMA toward that use (never below `floor`), also while leases are active: a lease that once used beyond
 * its grant must not keep the baseline up for as long as any lease runs. Memory passes its idle floor (see nextFloor), so
 * a lease using less than its grant cannot pull the baseline under the outside use measured with no lease (A4).
 */
export const nextBaseline = (prev: number | undefined, used: number, activeGrants: number, floor = 0): number => {
  const beyond = Math.max(used - activeGrants, 0)
  if (prev === undefined || beyond > prev) return beyond
  return prev + BASELINE_ALPHA * (Math.max(beyond, floor) - prev)
}

/**
 * The next idle floor of a memory resource: the outside use measured with no active lease on it (EWMA), unchanged while
 * one is active (use beyond the grants then mixes outside use with the leases' under- or overuse), and never above the
 * measured use.
 */
export const nextFloor = (prev: number | undefined, used: number, activeGrants: number): number | undefined => {
  const next = activeGrants > 0 ? prev : prev === undefined ? Math.max(used, 0) : prev + BASELINE_ALPHA * (used - prev)
  // Outside use can never exceed what is used in all: shrunk outside use cannot hold waiters out while leases run.
  return next === undefined ? undefined : Math.min(next, Math.max(used, 0))
}

/**
 * The next idle floor of a load: like memory's, but it falls at once to a lower idle reading, since a load comes in
 * bursts and a high floor would teach that a job uses nothing.
 */
export const nextLoadFloor = (prev: number | undefined, used: number, activeGrants: number): number | undefined =>
  activeGrants > 0 || prev === undefined || used > prev ? nextFloor(prev, used, activeGrants) : Math.max(used, 0)
