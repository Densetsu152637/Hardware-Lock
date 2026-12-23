import type { Who } from './logic'
import type { Lease } from './records'
import { capacityIn } from './capacity'
import type { Capacity } from './capacity'
import type { Shortfall } from './ledger'
import { kindOfId } from './demand'
import { jobsCount } from './jobs'
import type { Want } from './plan'
import { GPU_REFUSED, ONE_AT_A_TIME } from './ownerbusy'
import type { BusySwitch } from './ownerbusy'

// What the owner's switch changes in an admission while it is on (lease mode): the cpu capacity is the core limit, a
// graphics card lease and a build that asks for more jobs than the limit are refused, and one heavy job runs at a
// time. Pure: admit.ts reads the switch and applies these.

/** The switch as an admission meets it: on, with the sentence every refusal carries. */
export type BusyRule = { sw: BusySwitch; note: string }

/** A refusal the switch causes on `id`, in the words of `why`. */
const owner = (id: string, why: string): Shortfall => ({ id, reason: 'owner', need: 0, free: 0, why })

/** The capacities an admission judges by: the cpu no larger than the core limit while the switch is on. */
export const busyCaps = (caps: Readonly<Record<string, Capacity>>, rule: BusyRule | null): Record<string, Capacity> => {
  const cpu = capacityIn(caps, 'cpu')
  return rule && !cpu.mutex ? { ...caps, cpu: { ...cpu, cap: Math.min(cpu.cap, rule.sw.cores) } } : { ...caps }
}

/** The largest job count a command's own flags ask for on a machine of `cores` cores (0: none asks for one). */
const jobsAsked = (want: Want, cores: number): number =>
  want.kind === 'rules' ? Math.max(0, ...want.demands.flatMap(d => (d.jobs && d.jobs.ask.kind !== 'default' ? [jobsCount(d.jobs.ask, cores, 0)] : []))) : 0

/**
 * What the switch refuses whatever else runs: each graphics card resource of `ids` while the card is blocked, and the
 * cpu of a build whose flags ask for more jobs than the limit (`cores` is the machine's own count, for `-j` alone).
 */
export const barredBy = (sw: BusySwitch, want: Want, ids: readonly string[], cores: number): Shortfall[] => {
  const cards = sw.gpuBlocked ? ids.filter(id => kindOfId(id) === 'gpu' || kindOfId(id) === 'vram').map(id => owner(id, GPU_REFUSED)) : []
  const asked = jobsAsked(want, cores)
  const jobs = asked > sw.cores ? [owner('cpu', `it asks for ${asked} jobs, and the limit is ${sw.cores} while the owner uses the PC`)] : []
  return [...cards, ...jobs]
}

/** Whether a lease takes the machine's one place for `who`: any job's, except what `who` itself keeps with the tool or as a reservation, and what an outside program holds. */
const takesPlace = (lease: Lease, who: Who): boolean => {
  if (lease.kind === 'external') return false
  const own = lease.sessionId === who.sessionId && lease.agentId === who.agentId
  return !(own && (lease.kind === 'tool' || lease.kind === 'reservation'))
}

/** The refusal of a second heavy job while one runs, named on a resource that job holds; none when the place is free. */
export const placeTaken = (who: Who, active: readonly Lease[]): Shortfall[] => {
  const running = active.find(lease => takesPlace(lease, who))
  if (!running) return []
  const ids = Object.keys(running.amounts).sort()
  return [owner(ids.includes('cpu') ? 'cpu' : ids[0] ?? 'cpu', ONE_AT_A_TIME)]
}

/** Whether a refusal is the switch's own (then no job count is advised: none would be admitted). */
export const isOwners = (short: readonly Shortfall[]): boolean => short.some(s => s.reason === 'owner')
