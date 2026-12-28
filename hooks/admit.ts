import type { EngineInterface } from 'claude-code'

import { ownerKeyOf } from './logic'
import type { Layout, Who } from './logic'
import type { Amount, Lease, Owner, Waiter } from './records'
import { readWaitersSettled } from './waiterfs'
import { judgeLedger, ownShareOf } from './queueclaims'
import type { OwnShare } from './queueclaims'
import { resLayout, snapshot } from './lockfs'
import { holderOf, legacyHolder } from './judge'
import { v2Of } from './ledgerguard'
import { sweepV2 } from './leasefs'
import { fits, largestFit, ledgerUsed } from './ledger'
import type { Fit, LiveReading, Request, Shortfall, Usage } from './ledger'
import { admitStep, lookStep } from './admitcore'
import type { Decided, LeaseInfo, LockHeld, StepResult } from './admitcore'
import { STALE_READING } from './admitcore'
import { READING_GATE_MS } from './samples'
import { BRIDGE_SESSION, bridgeIdsFor, ensureBridge } from './bridge'
import type { BridgeRef } from './bridge'
import { capacitiesFor, fullCapacitiesFor } from './machine'
import { liveFor, startSampler } from './sampler'
import { planOf, requestOf } from './plan'
import { readProfiles } from './profilesio'
import { seekPenalized } from './seek'
import { busyRule } from './busylive'
import { barredBy, barredWaiter, busyCaps, isOwners, placeTaken } from './busygate'
import type { BusyRule } from './busygate'
import { capacityIn, mostOf } from './capacity'
import { countedLeases } from './diskuse'
import type { CountInput } from './diskuse'
import type { Plan, Want } from './plan'
import type { Capacity } from './capacity'
import { ownerActive, ownerActiveText } from './owneractive'
import type { Ctx } from './state'

// One admission in lease mode (docs/semaphores.md section 7): outside the guard, the 0.1.x lock, the capacities, fresh
// readings, the 0.3 locks and the absent bridges; then the serial step decides against the ledger and the live clause.
// The owner's switch (busygate.ts) is read first: while it is on it narrows the cpu and refuses by its own rules.

/** What an admission asks: the owner, the resource ids its job needs, what it wants of them, the lease's fields, the deadline and a lease it replaces. */
export type AdmitAsk = {
  who: Who; ids: readonly string[]; want: Want; info: Omit<LeaseInfo, 'class'> & { class?: string }; deadline: number; replaces?: string
  /** When the owner registered in line, for one whose entry went when the reservation it replaces was made: it is judged as still in line there. */
  place?: number
  /** Resources the owner holds under a pinned tool lease: aged waiters' claims on them are waived (F7). */
  exempt?: readonly string[]
  /** The ids of the owner's own leases that only its release ends: a refusal says when they are in the way. */
  own?: readonly string[]
  /** A peek: the same decision, but nothing is taken, written or cleaned up, and the answer carries `room`. */
  look?: boolean
}

/** What an admission came to. */
export type AdmitResult =
  | { ok: true; name: string; lease: Lease; bridges: BridgeRef[]; ledgerOnly: string[]; /** A peek: the largest amount of each resource that would be granted now. */ room?: Usage }
  /** Refused: the shortfalls, the leases active then (holders), and 0.3 or 0.1 locks that refused it. */
  | { ok: false; kind: 'refused'; short: Shortfall[]; active: Lease[]; locks: LockHeld[]; caps: Record<string, Capacity>; fitsWith?: number; asked: Record<string, Amount>; claimants?: Record<string, Waiter>; /** How the asker's own leases stand in the way. */ own?: OwnShare; /** The owner's switch is on, or the owner is active: what every refusal then says. */ ownerBusy?: string; /** A peek: as above. */ room?: Usage }
  /** Not decided now: no guard in time, a lease unreadable, or a reading missing; the owner may queue. */
  | { ok: false; kind: 'busy'; why: string; waiting?: string[]; asked?: Record<string, Amount>; ownerBusy?: string }

/** The live 0.3 locks (not bridges) on `ids`: each counts as the whole resource. */
async function lockedByOld(c: Ctx, $: EngineInterface, l: Layout, ids: readonly string[], now: number): Promise<{ id: string; holder: Owner }[]> {
  const out: { id: string; holder: Owner }[] = []
  for (const id of ids) {
    const holder = holderOf(c, await snapshot($, resLayout(l, id)), now)
    if (holder && holder.sessionId !== BRIDGE_SESSION) out.push({ id, holder })
  }
  return out
}

/** Pre-creates the bridges of absent locks outside the guard, to shorten the critical section. The ones it made. */
async function precreate(c: Ctx, $: EngineInterface, l: Layout, ids: readonly string[], holders: string): Promise<BridgeRef[]> {
  const made: BridgeRef[] = []
  for (const id of ids) {
    if ((await snapshot($, resLayout(l, id))).exists) continue
    const step = await ensureBridge(c, $, l, id, holders, false)
    if (step.ok && step.created) made.push(step.ref)
  }
  return made
}

/** The memory readings at admission (MiB used per memory resource): the baselines of the lease's own attribution. */
const baselinesOf = (live: Record<string, LiveReading>): { baselines?: Usage } => {
  const mem = Object.entries(live).filter(([id]) => id === 'ram' || id.startsWith('vram'))
  return mem.length > 0 ? { baselines: Object.fromEntries(mem.map(([id, r]) => [id, r.used])) } : {}
}

/** The fit of a plan against the active leases: fixed, or the largest elastic count that fits (with the request it gives). */
const decideWith = (plan: Plan, f: { used: Usage; claimed: Readonly<Usage>; caps: Record<string, Capacity>; live: Record<string, LiveReading>; sampled: Usage }): { fit: Fit; req?: Request; jobs?: number } => {
  const check = (req: Request, firmReserve = false) => fits({ req, used: f.used, claimed: f.claimed, caps: f.caps, live: f.live, sampled: f.sampled, firmReserve })
  if (plan.elastic) {
    const { lo, hi, at } = plan.elastic
    const j = largestFit(lo, hi, n => check(at(n), n > lo).ok)
    return j === null ? { fit: check(at(lo)) } : { fit: { ok: true }, req: at(j), jobs: j }
  }
  const req = plan.fixed ?? { amounts: {}, exclusive: [] }
  return { fit: check(req), req }
}

/** The largest count of an elastic plan that fits beside `active` on the ledger alone, for a refusal's advice. */
const fitsWithOf = (plan: Plan, used: Usage, caps: Record<string, Capacity>): number | undefined => {
  const range = plan.elastic ?? plan.jobsAt
  if (!range) return undefined
  return largestFit(1, range.hi, n => fits({ req: range.at(n), used, claimed: {}, caps, live: {} }).ok) ?? undefined
}

/** The largest whole amount of each resource of a plan that `fitsAt` admits (0: none), found by halving: what fits at n fits below it. */
const roomOf = (ids: readonly string[], caps: Record<string, Capacity>, fitsAt: (id: string, n: number) => boolean): Usage =>
  Object.fromEntries(ids.map(id => {
    let lo = 0
    let hi = Math.floor(mostOf(capacityIn(caps, id)))
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (fitsAt(id, mid)) lo = mid
      else hi = mid - 1
    }
    return [id, lo]
  }))

/** The holders a bridge names for 0.3 sessions: this lease's owner. */
const holdersText = (who: Who, hardware: string): string => `session ${who.sessionId}${who.agentId ? ` (agent ${who.agentId})` : ''}: ${hardware}`

/** What a plan asks of each resource (an elastic one at its smallest count), as a waiter records it: 'all' for an exclusive resource. */
export const askedOf = (plan: Plan): Record<string, Amount> => {
  const req = plan.fixed ?? plan.elastic?.at(plan.elastic.lo) ?? { amounts: {}, exclusive: [] }
  return Object.fromEntries(Object.entries(req.amounts).map(([id, n]): [string, Amount] => [id, req.exclusive.includes(id) ? 'all' : n]))
}

/** The owner of `ask` as a waiter that registered at `place`. */
const inLineAt = ({ who, info }: AdmitAsk, plan: Plan, place: number, now: number): Waiter => ({
  sessionId: who.sessionId, agentId: who.agentId, hardware: info.hardware, reason: info.reason, resources: plan.ids, amounts: askedOf(plan),
  registeredAt: place, heartbeatAt: now, askedAt: now, idleShares: true,
})

/** The admission's answer from its serial step. */
const answerOf = (step: StepResult, plan: Plan, caps: Record<string, Capacity>, ledgerOnly: string[], locks: LockHeld[], claimants: Record<string, Waiter>, counted: (active: readonly Lease[]) => Lease[]): AdmitResult => {
  const asked = askedOf(plan)
  if (step.ok) return { ok: true, name: step.name, lease: step.lease, bridges: step.bridges, ledgerOnly }
  if (step.kind === 'busy') return { ok: false, kind: 'busy', why: step.why, asked }
  if (step.kind === 'locked') return { ok: false, kind: 'refused', short: [], active: [], locks: step.held, caps, asked }
  const active = step.active.map(e => e.lease)
  return { ok: false, kind: 'refused', short: step.short, active, locks, caps, asked, claimants, fitsWith: isOwners(step.short) ? undefined : fitsWithOf(plan, ledgerUsed(counted(active), caps, locks.map(x => x.id)), caps) }
}

/**
 * Admits a lease for `ask` (docs/semaphores.md section 7, steps 1-9): a live 0.1.x lock refuses everything; the ledger
 * and live clauses decide inside the guard, where the readings' age is judged again at decision time: one older than
 * READING_GATE_MS grants nothing, and the admission resamples outside the guard and tries again while the deadline
 * allows. The 0.3 locks of its resources are bridged. The owner's switch is read once, here: while it is on the cpu is
 * its core limit, a graphics card lease and a second heavy job are refused, and every refusal carries `ownerBusy`.
 * Never throws.
 */
export async function admit(c: Ctx, $: EngineInterface, l: Layout, ask: AdmitAsk): Promise<AdmitResult> {
  const busy = await busyRule(c, $)
  for (;;) {
    const res = await admitOnce(c, $, l, ask, busy)
    if (res.ok || res.kind !== 'busy' || res.why !== STALE_READING || res.waiting || (await $.clock.now()) >= ask.deadline) {
      if (res.ok) return res
      const now = await $.clock.now()
      const note = [busy?.note, ownerActive(c, now) ? `(${ownerActiveText(c, now)}.)` : undefined].filter(Boolean).join(' ')
      return note ? { ...res, ownerBusy: note } : res
    }
  }
}

/** One attempt of `admit`: readings, locks and bridges outside the guard, then the serial step. */
async function admitOnce(c: Ctx, $: EngineInterface, l: Layout, ask: AdmitAsk, busy: BusyRule | null): Promise<AdmitResult> {
  const v = v2Of(l)
  const now = await $.clock.now()
  if (!ask.look) await sweepV2($, v, now)
  const active = ownerActive(c, now)
  const machine = await capacitiesFor(c, $, l, ask.ids)
  const caps = busyCaps(machine, busy)
  const full = await fullCapacitiesFor(c, $, l, ask.ids)
  if (!ask.look) startSampler(c, $, v, caps)
  const profiles = c.cfg.learn ? await readProfiles($, v) : undefined
  const plan = planOf(ask.want, ask.ids, caps, profiles)
  const legacy = await legacyHolder(c, $, l)
  if (legacy) return { ok: false, kind: 'refused', short: [], active: [], locks: plan.ids.map(id => ({ id, holder: legacy })), caps, asked: askedOf(plan) }
  const barred = busy ? barredBy(busy.sw, ask.want, plan.ids, mostOf(capacityIn(machine, 'cpu'))) : []
  if (barred.length > 0) return { ok: false, kind: 'refused', short: barred, active: [], locks: [], caps, asked: askedOf(plan), ...(barred.some(s => s.id === 'cpu') ? { fitsWith: fitsWithOf(plan, {}, caps) } : {}) }
  const list = await readWaitersSettled($, l, now, !ask.look)
  if (list.kind === 'failed') return { ok: false, kind: 'busy', why: 'the waiting list could not be read', asked: askedOf(plan) }
  // The waiters ahead are judged on their own resources too: a head refused on one the asker does not use must not claim.
  const waiterIds = [...new Set(list.waiters.flatMap(w => [...w.resources, ...Object.keys(w.amounts ?? {})]))].filter(id => !plan.ids.includes(id))
  const capsAll = waiterIds.length > 0 ? { ...(await capacitiesFor(c, $, l, [...plan.ids, ...waiterIds])), ...caps } : caps
  const inputs = await liveFor(c, $, v, [...plan.ids, ...waiterIds], capsAll, !ask.look)
  if (inputs.waiting.some(id => plan.ids.includes(id))) return { ok: false, kind: 'busy', why: 'waiting for a reading', waiting: inputs.waiting.filter(id => plan.ids.includes(id)), asked: askedOf(plan) }
  // The new reading says the owner came or went: the capacities above are of the other state.
  if (ownerActive(c, now) !== active) return admitOnce(c, $, l, ask, busy)
  const old = await lockedByOld(c, $, l, plan.ids, now)
  const locks: LockHeld[] = old.map(o => ({ id: o.id, holder: o.holder }))
  const bridgeIds = bridgeIdsFor(plan.ids)
  const holders = holdersText(ask.who, ask.info.hardware)
  const precreated = ask.look ? [] : await precreate(c, $, l, bridgeIds, holders)
  // A waiter the owner's switch bars claims nothing: capacity held back for it would idle for as long as the switch is on.
  const line = busy ? list.waiters.filter(w => !barredWaiter(busy.sw, w)) : list.waiters
  const ahead = ask.place === undefined || line.some(w => ownerKeyOf(w) === ownerKeyOf(ask.who)) ? line : [...line, inLineAt(ask, plan, ask.place, now)]
  let claimants: Record<string, Waiter> = {}
  // An old lease's idle share of a disk counts at what is still used of it (diskuse.ts); every other amount in full.
  const measured = Object.fromEntries(Object.entries(inputs.live).map(([id, r]) => [id, r.used]))
  const countAt = (at: number) => ({ use: inputs.use, measured, caps: capsAll, disks: c.s.disks, now: at })
  let older: Pick<CountInput, 'inFull' | 'slowOn'> = {}
  let decidedAt = now
  let own: OwnShare | undefined
  let room: Usage | undefined
  const decide = (active: readonly Lease[], at: number): Decided => {
    own = undefined
    if (inputs.at !== undefined && at - inputs.at > READING_GATE_MS) return { ok: false, stale: true }
    const taken = busy ? placeTaken(ask.who, active, at) : []
    if (taken.length > 0) return { ok: false, short: taken }
    decidedAt = at
    const { counting, used, sampled, claims, ...judged } = judgeLedger({
      waiters: ahead, me: ownerKeyOf(ask.who), ids: plan.ids, now, caps: capsAll, exempt: ask.exempt ?? [], live: inputs.live,
      active, count: countAt(at), sampledIds: inputs.leaseIds ?? [], ledger: { caps, locked: old.map(o => o.id) },
    })
    older = judged
    claimants = claims.by
    if (ask.look) {
      const fitsAt = (id: string, n: number) => {
        const one = seekPenalized({ ids: [id], cls: plan.cls, fixed: requestOf({ [id]: n }, caps) }, active, c.s.disks, profiles)
        return decideWith(one, { used, claimed: claims.claimed, caps, live: inputs.live, sampled }).fit.ok
      }
      room = roomOf(plan.ids, caps, fitsAt)
    }
    const d = decideWith(seekPenalized(plan, active, c.s.disks, profiles), { used, claimed: claims.claimed, caps, live: inputs.live, sampled })
    if (!d.fit.ok || !d.req) {
      const short = d.fit.ok ? [] : d.fit.short
      const least = plan.fixed ?? plan.elastic?.at(plan.elastic.lo)
      own = least && ownShareOf(least, short, ask.own ?? [], { counting, full, disks: c.s.disks })
      return { ok: false, short }
    }
    const req = (plan.fixed ?? (d.jobs !== undefined ? plan.elastic?.at(d.jobs) : undefined)) ?? d.req
    return { ok: true, grant: { amounts: req.amounts, exclusive: [...req.exclusive], ...(d.jobs !== undefined ? { jobs: d.jobs } : {}), ...(req.priors ? { priors: req.priors } : {}), ...baselinesOf(Object.fromEntries(Object.entries(inputs.live).filter(([id]) => plan.ids.includes(id)))) } }
  }
  const info: LeaseInfo = { ...ask.info, class: ask.info.class ?? plan.cls }
  const replaces = ask.replaces ? { replaces: ask.replaces } : {}
  const step = ask.look ? await lookStep(c, $, v, { info, ...replaces }, decide) : await admitStep(c, $, v, { who: ask.who, deadline: ask.deadline, info, bridgeIds, holders, precreated, ...replaces }, decide)
  const res = answerOf(step, plan, caps, inputs.ledgerOnly.filter(id => plan.ids.includes(id)), locks, claimants, active => countedLeases(active, { ...countAt(decidedAt), ...older }))
  if (!res.ok && res.kind === 'busy') return res
  return { ...res, ...(room ? { room } : {}), ...(!res.ok && own ? { own } : {}) }
}
