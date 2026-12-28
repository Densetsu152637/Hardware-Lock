import type { Who } from './logic'
import type { Lease } from './records'
import { capacityIn, mostOf } from './capacity'
import type { Capacity } from './capacity'
import type { Shortfall } from './ledger'
import { CARGO_TEST_CLASS, kindOfId } from './demand'
import type { RuleDemand } from './demand'
import { jobsCount } from './jobs'
import type { Want } from './plan'
import { choosableDemand } from './adjust'
import { GPU_REFUSED, ONE_AT_A_TIME, busyFor } from './ownerbusy'
import type { BusySwitch } from './ownerbusy'

// What the owner's switch changes in an admission while it is on (lease mode): the cpu capacity is the core limit, a
// graphics card lease and a build that asks for more jobs than the limit are refused, and one heavy job runs at a
// time. A waiter it bars claims nothing and is given no reservation until the switch lets it run. The switch only ever
// lowers what a command would use. Pure: admit.ts, waiting.ts and leaseguard.ts read the switch and apply these.

/** The switch as an admission meets it: on, with the sentence every refusal carries. */
export type BusyRule = { sw: BusySwitch; note: string }

/** A refusal the switch causes on `id`, in the words of `why`. */
const owner = (id: string, why: string): Shortfall => ({ id, reason: 'owner', need: 0, free: 0, why })

/** The capacities an admission judges by: the cpu no larger than the core limit while the switch is on. */
export const busyCaps = (caps: Readonly<Record<string, Capacity>>, rule: BusyRule | null): Record<string, Capacity> => {
  const cpu = capacityIn(caps, 'cpu')
  return rule && !cpu.mutex ? { ...caps, cpu: { ...cpu, cap: Math.min(cpu.cap, rule.sw.cores), full: Math.min(mostOf(cpu), rule.sw.cores) } } : { ...caps }
}

/** The largest job or test thread count a command's own flags ask for on a machine of `cores` cores (0: none asks for one). */
export const jobsAskedBy = (demands: readonly RuleDemand[], cores: number): number =>
  Math.max(0, ...demands.flatMap(d => (d.jobs ? [d.jobs.ask.kind === 'default' ? 0 : jobsCount(d.jobs.ask, cores, 0), typeof d.jobs.testThreads === 'number' ? d.jobs.testThreads : 0] : [])))

/** Whether a resource id is a graphics card's (its compute or its memory). */
const isCard = (id: string): boolean => kindOfId(id) === 'gpu' || kindOfId(id) === 'vram'

/**
 * What the switch refuses whatever else runs: each graphics card resource of `ids` while the card is blocked, and the
 * cpu of a build whose flags ask for more jobs than the limit (`cores` is the machine's own count, for `-j` alone).
 */
export const barredBy = (sw: BusySwitch, want: Want, ids: readonly string[], cores: number): Shortfall[] => {
  const cards = sw.gpuBlocked ? ids.filter(isCard).map(id => owner(id, GPU_REFUSED)) : []
  const asked = want.kind === 'rules' ? jobsAskedBy(want.demands, cores) : 0
  const jobs = asked > sw.cores ? [owner('cpu', `it asks for ${asked} jobs, and the limit is ${sw.cores} while the owner uses the PC`)] : []
  return [...cards, ...jobs]
}

/** Whether a lease takes the machine's one place for `who`: any job's, except what `who` itself keeps with the tool or as a reservation, and what an outside program holds. */
const takesPlace = (lease: Lease, who: Who): boolean => {
  if (lease.kind === 'external') return false
  const own = lease.sessionId === who.sessionId && lease.agentId === who.agentId
  return !(own && (lease.kind === 'tool' || lease.kind === 'reservation'))
}

/**
 * The refusal of a second heavy job while one runs: named on a resource the job that has had the place longest holds,
 * with that job as its holder, how long it has run, and the way out a person has. None when the place is free.
 */
export const placeTaken = (who: Who, active: readonly Lease[], now: number): Shortfall[] => {
  const running = active.filter(lease => takesPlace(lease, who)).sort((a, b) => a.acquiredAt - b.acquiredAt)[0]
  if (!running) return []
  const ids = Object.keys(running.amounts).sort()
  const why = `${ONE_AT_A_TIME}, running for ${busyFor({ since: running.acquiredAt }, now)}; if it is stuck, the person at the keyboard can clear it with /hwlock break`
  return [{ ...owner(ids.includes('cpu') ? 'cpu' : ids[0] ?? 'cpu', why), holder: running.leaseId }]
}

/** What the switch needs to know of a waiter: the resources it wants and the job count its command asks for. */
export type WaiterAsk = { resources: readonly string[]; amounts?: Readonly<Record<string, unknown>>; jobs?: number }

/**
 * Whether the switch bars a waiter whatever else runs (a graphics card while the card is blocked, more jobs than the
 * limit): such a waiter claims nothing and is given no reservation, and is an ordinary waiter again once it is not.
 */
export const barredWaiter = (sw: BusySwitch, w: WaiterAsk): boolean =>
  (sw.gpuBlocked && [...w.resources, ...Object.keys(w.amounts ?? {})].some(isCard)) || (w.jobs ?? 0) > sw.cores

/** The classes whose tool uses every core by itself when no job count is given: a count the switch sets can only lower them. */
const USES_EVERY_CORE: ReadonlySet<string> = new Set(['cargo', CARGO_TEST_CLASS, 'ninja'])

/**
 * Whether the switch alone may choose a build's job count: only for a tool that would use every core by itself (cargo,
 * ninja). Every other is left as written: make runs one job, and `cmake --build` passes no count on, so with Makefiles
 * it runs one job too and a count would raise it.
 */
export const lowersJobs = (demands: readonly RuleDemand[]): boolean => {
  const cls = choosableDemand(demands)?.cls
  return cls !== undefined && USES_EVERY_CORE.has(cls)
}

/** Whether a refusal is the switch's own (then no job count is advised: none would be admitted). */
export const isOwners = (short: readonly Shortfall[]): boolean => short.some(s => s.reason === 'owner')
