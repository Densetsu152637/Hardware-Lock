import { amountsAt, booksSolid, defaultJobs, kindOfId, maxAmount, shareOf } from './demand'
import type { Kind, RuleDemand, Shares } from './demand'
import { capacityIn, gpuId, mostOf, vramId } from './capacity'
import type { Capacity } from './capacity'
import type { Amount } from './records'
import type { Request } from './ledger'
import { factorOf } from './profiles'
import type { Profiles } from './profiles'

// Turning what a job wants into the request an admission checks: the demand of its rules (priors, parallelism) or the
// amounts of a tool call (exact, default share, exclusive), mapped onto resource ids and capped at capacity. Pure.

/** What a job wants: the demands of its matched rules, or a tool call's amounts (the rest of its ids at the default share, or all exclusive). */
export type Want =
  | { kind: 'rules'; demands: readonly RuleDemand[]; adjustJobs: boolean; /** The GPU the command names with CUDA_VISIBLE_DEVICES (else GPU 0). */ gpu?: number }
  | { kind: 'tool'; amounts: Readonly<Record<string, Amount>>; exclusive: boolean; shares: Readonly<Shares> }

/** A request ready for the ledger: fixed, or elastic in the parallelism `j` from `lo` to `hi` (the largest that fits wins). */
export type Plan = {
  ids: string[]; cls: string; fixed?: Request; elastic?: { lo: number; hi: number; at: (j: number) => Request }
  /** A build's request at any count (1 to cores), to tell a refused one which -j fits now. */
  jobsAt?: { hi: number; at: (j: number) => Request }
}

/** The ids a demand kind stands for among the command's ids: its disks, its GPU (GPU 0 unless named), or the kind itself. */
export const idsOfKind = (kind: Kind, ids: readonly string[]): string[] => {
  const own = ids.filter(id => kindOfId(id) === kind)
  if (own.length > 0) return own
  return kind === 'disk' ? [] : [kind]
}

/** An amount per id as a ledger request: 'all' and resources degraded to a mutex become exclusive, recorded with all there is, the owner's reserve included; numbers are capped at that. */
export const requestOf = (amounts: Readonly<Record<string, Amount>>, caps: Readonly<Record<string, Capacity>>): Request => {
  const entries = Object.entries(amounts)
  const exclusive = entries.filter(([id, a]) => a === 'all' || capacityIn(caps, id).mutex).map(([id]) => id)
  return {
    exclusive,
    amounts: Object.fromEntries(entries.map(([id, a]) => {
      const most = mostOf(capacityIn(caps, id))
      return [id, a === 'all' || exclusive.includes(id) ? most : Math.min(Math.max(Math.ceil(a), 1), most)]
    })),
  }
}

/** The kinds of resource that are a load: too much of one slows jobs down, where too much memory makes them fail. */
const LOADS: ReadonlySet<Kind | undefined> = new Set<Kind | undefined>(['cpu', 'gpu', 'disk'])

/**
 * A tool call's amounts with every load named at its full capacity asked for whole ('all'): 24 of 24 cores is the cpu to
 * itself. As a plain amount it could never be granted, nor claim anything while it waits: something outside the leases
 * always uses a little of a load, and the live clause adds that to the request. Memory stays an amount, because what
 * others really use of it cannot be shared. A command's own demand is not changed: its job count can be lowered.
 */
export const wholeLoads = (amounts: Readonly<Record<string, Amount>>, caps: Readonly<Record<string, Capacity>>): Record<string, Amount> =>
  Object.fromEntries(Object.entries(amounts).map(([id, a]) => [id, a !== 'all' && LOADS.has(kindOfId(id)) && a >= capacityIn(caps, id).cap ? 'all' : a]))

/**
 * A request scaled by the learned profiles of `cls`: each amount (not an exclusive one) times max(f × 1.2, floor) once
 * learned, capped at capacity, with the unscaled priors kept for learning.
 */
const scaled = (r: Request, cls: string, caps: Readonly<Record<string, Capacity>>, profiles: Profiles | undefined): Request => {
  if (!profiles) return { ...r, priors: r.amounts }
  const amounts = Object.fromEntries(Object.entries(r.amounts).map(([id, n]) =>
    [id, r.exclusive.includes(id) ? n : Math.min(Math.max(Math.ceil(n * factorOf(profiles, cls, id, capacityIn(caps, id).solid && booksSolid(cls))), 1), mostOf(capacityIn(caps, id)))]))
  return { ...r, amounts, priors: r.amounts }
}

/** Whether adjustJobs may choose the count of a demand: on, adjustable, and no count given. */
const choosable = (d: RuleDemand): boolean => d.jobs !== undefined && d.jobs.adjustable && d.jobs.ask.kind === 'default'

/** The amounts per id of the rules run at `j` (a rule adjustJobs may size at `j`, every other at its own count): the largest per id. */
const rulesAt = (demands: readonly RuleDemand[], ids: readonly string[], caps: Readonly<Record<string, Capacity>>, cores: number, j: number | undefined, force = false): Record<string, Amount> =>
  demands.reduce<Record<string, Amount>>((acc, d) => {
    const at = j !== undefined && (force || choosable(d)) ? j : d.jobs ? defaultJobs(d.jobs, cores) : 1
    const kinds = amountsAt(d, at, cores)
    const out = { ...acc }
    for (const [kind, a] of Object.entries(kinds)) {
      const k = kindOfId(kind)
      if (k === undefined || a === undefined) continue
      const term = d.terms[k]
      const solid = term?.kind === 'fixed' ? term.solid : undefined
      for (const id of idsOfKind(k, ids)) out[id] = maxAmount(out[id], solid !== undefined && capacityIn(caps, id).solid ? solid : a)
    }
    return out
  }, {})

/** The smallest job count worth choosing for a build on `cores` cores. */
export const smallestJobs = (cores: number): number => Math.min(Math.max(2, Math.floor(cores / 4)), cores)

/**
 * The plan of a job that needs `ids`. Rules: each rule's prior at its parallelism; with adjustJobs on and no count given,
 * elastic in [max(2, cores/4), cores]. A tool call: its amounts, the rest of its ids at the default share (or whole
 * when exclusive). Undetected resources (mutexes) are taken whole, as in 0.3. While the owner is
 * active only a count this lock chooses is cut to what the reserve leaves: a command or
 * a tool call that names a larger count, or runs on every core, is recorded with it.
 */
export const planOf = (want: Want, asked: readonly string[], caps: Readonly<Record<string, Capacity>>, profiles?: Profiles): Plan => {
  const gpu = want.kind === 'rules' ? want.gpu ?? 0 : 0
  const ids = gpu === 0 ? asked : asked.map(id => (id === 'gpu' ? gpuId(gpu) : id === 'vram' ? vramId(gpu) : id))
  const cpu = capacityIn(caps, 'cpu')
  const cores = cpu.mutex ? 1 : cpu.cap
  const most = cpu.mutex ? 1 : mostOf(cpu)
  if (want.kind === 'tool') {
    const amounts: Record<string, Amount> = Object.fromEntries([...new Set([...ids, ...Object.keys(want.amounts)])].map(id => {
      return [id, want.amounts[id] ?? (want.exclusive ? 'all' : shareOf(id, capacityIn(caps, id), want.shares))]
    }))
    return { ids: Object.keys(amounts).sort(), cls: '', fixed: requestOf(amounts, caps) }
  }
  const cls = [...new Set(want.demands.map(d => d.cls))].join('+')
  const fixedAmounts = rulesAt(want.demands, ids, caps, most, undefined)
  const all = [...new Set([...ids, ...Object.keys(fixedAmounts)])].sort()
  const withIds = (a: Record<string, Amount>): Record<string, Amount> => ({ ...Object.fromEntries(all.map(id => [id, 'all' as Amount])), ...a })
  const learnt = (a: Record<string, Amount>): Request => scaled(requestOf(withIds(a), caps), cls, caps, profiles)
  if (want.adjustJobs && want.demands.some(choosable) && !cpu.mutex) {
    const lo = smallestJobs(cores)
    return { ids: all, cls, elastic: { lo, hi: cores, at: j => learnt(rulesAt(want.demands, ids, caps, most, j)) } }
  }
  const jobsAt = want.demands.some(d => d.jobs) && !cpu.mutex ? { jobsAt: { hi: most, at: (j: number) => learnt(rulesAt(want.demands, ids, caps, most, j, true)) } } : {}
  return { ids: all, cls, fixed: learnt(fixedAmounts), ...jobsAt }
}

/** Whether a request fits inside what a lease holds: every resource it asks is held, at least as much. Whole where it asks whole: held as such, or by an amount that is all there is (a reservation counts in full, so nobody shares it). */
const inside = (r: Request, held: { amounts: Readonly<Record<string, number>>; exclusive: readonly string[] }): boolean =>
  Object.entries(r.amounts).every(([id, n]) => {
    const has = held.amounts[id]
    return has !== undefined && ((r.exclusive.includes(id) && held.exclusive.includes(id)) || n <= has)
  })

/**
 * The request of a plan that fits inside a reservation, to convert it in place: the fixed request, or the largest elastic
 * count that fits; null when the plan needs more than was reserved (it is then admitted under the guard instead).
 */
export const fitInto = (plan: Plan, held: { amounts: Readonly<Record<string, number>>; exclusive: readonly string[] }): { req: Request; jobs?: number } | null => {
  if (plan.fixed) return inside(plan.fixed, held) ? { req: plan.fixed } : null
  if (!plan.elastic) return null
  for (let j = plan.elastic.hi; j >= plan.elastic.lo; j--) {
    const req = plan.elastic.at(j)
    if (inside(req, held)) return { req, jobs: j }
  }
  return null
}
