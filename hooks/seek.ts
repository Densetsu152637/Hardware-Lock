import type { Disk } from './resources'
import type { Lease } from './records'
import type { Request } from './ledger'
import type { Plan } from './plan'
import { profileKey } from './profiles'
import type { Profiles } from './profiles'

// The HDD seek penalty (docs/semaphores.md section 4): on a spinning disk, two jobs that are not both at least 90 %
// reads cost 1.3 × their summed load (est.), so read-only jobs share an HDD while their loads fit. Pure.

/** The penalty on the summed load of mixed jobs on one HDD. */
export const SEEK_PENALTY = 1.3
/** A job reading at least this share of its bytes counts as read-only. */
export const READ_HEAVY = 0.9

/** A class's learned read share on a disk, or undefined when not learned. */
const readShareOf = (profiles: Profiles | undefined, cls: string, id: string): number | undefined => profiles?.entries[profileKey(cls, id)]?.r

/** A request with the seek penalty on each HDD it shares with an active lease, unless both are read-heavy. */
const penalized = (r: Request, cls: string, active: readonly Lease[], hdds: ReadonlySet<string>, profiles: Profiles | undefined): Request => {
  const amounts = Object.fromEntries(Object.entries(r.amounts).map(([id, need]) => {
    if (!hdds.has(id) || r.exclusive.includes(id)) return [id, need]
    const others = active.filter(l => id in l.amounts)
    if (others.length === 0) return [id, need]
    const mine = readShareOf(profiles, cls, id)
    const allRead = mine !== undefined && mine >= READ_HEAVY && others.every(l => (readShareOf(profiles, l.class, id) ?? 0) >= READ_HEAVY)
    if (allRead) return [id, need]
    const used = others.reduce((sum, l) => sum + (l.amounts[id] ?? 0), 0)
    return [id, Math.ceil((used + need) * SEEK_PENALTY - used)]
  }))
  return { ...r, amounts }
}

/** The plan as the ledger judges it on HDDs: each request with the seek penalty applied against the active leases. */
export const seekPenalized = (plan: Plan, active: readonly Lease[], disks: readonly Disk[], profiles: Profiles | undefined): Plan => {
  const hdds = new Set(disks.filter(d => d.media === 'HDD').map(d => d.id))
  if (!plan.ids.some(id => hdds.has(id))) return plan
  return {
    ...plan,
    ...(plan.fixed ? { fixed: penalized(plan.fixed, plan.cls, active, hdds, profiles) } : {}),
    ...(plan.elastic ? { elastic: { ...plan.elastic, at: (j: number) => penalized(plan.elastic?.at(j) ?? { amounts: {}, exclusive: [] }, plan.cls, active, hdds, profiles) } } : {}),
  }
}
