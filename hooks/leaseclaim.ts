import type { EngineInterface } from 'claude-code'

import { STALE_MS, ownerKeyOf } from './logic'
import type { Who } from './logic'
import type { Lease, LeaseKind } from './records'
import { agentNameOf } from './agents'
import { settleWithin } from './io'
import { layout } from './lockfs'
import { tick } from './judge'
import { v2Of } from './ledgerguard'
import { noteLeaseUse, writeLeaseRecord } from './leasefs'
import { admit } from './admit'
import type { AdmitResult } from './admit'
import { capacitiesFor } from './machine'
import { addUsage } from './ledger'
import { fitInto, planOf } from './plan'
import type { Plan, Want } from './plan'
import { readProfiles } from './profilesio'
import { coveringLease, dropLeaseNow, ensureLeaseBeat, holdsAll, keptLeasesOf, leaseIds, releaseLease, toolLeasesOf } from './leasehold'
import type { RunKind, RunOutcome } from './holds'
import { MINUTE_MS, serial } from './state'
import type { Ctx, LeaseHold } from './state'

// Taking leases for this session in lease mode: a command's lease (or the pinned tool lease that covers it), the
// tool's own lease, and a waiter's reservation. Each takes its own lease: one session's two background builds count
// twice. A reservation is converted by the owner's next command or acquire, on the lock chain (F8).

/** How long a command waits for the note that it starts inside a lease already its own (one `move`, normally well under this). */
const NOTE_WAIT_MS = 1_500

/** A command's use of a lease, and whether it is pinned once the command has run (a background job keeps it). */
export type LeaseClaim = { hold: LeaseHold; pinAfter: boolean }

/** A lease admission that did not succeed. */
export type LeaseRefusal = Extract<AdmitResult, { ok: false }>

/** A command's claim: the lease it uses, or why it could not have one. */
export type LeaseClaimResult = { ok: true; claim: LeaseClaim; ledgerOnly: string[] } | LeaseRefusal

/** What a lease is asked for: its owner, the resource ids, what it wants of them, the label, reason and minutes, sharing, and the deadline for the guard. */
export type LeaseAsk = { who: Who; ids: readonly string[]; want: Want; hardware: string; reason: string; minutes: number; shared: boolean; deadline: number; /** The caller gave up: a lease taken for it goes back in the same step. */ abandoned?: () => boolean; /** Handed the lease in the step that took it. */ onTaken?: (got: LeaseTaken) => void }

/** A lease taken: the hold, the resources judged on the ledger alone, and whether it was there already. */
export type LeaseTaken = { ok: true; hold: LeaseHold; ledgerOnly: string[]; existing: boolean }

/** The resources `who` holds under a pinned tool lease of its own: aged waiters' claims on them are waived. */
const toolIdsOf = (c: Ctx, who: Who): string[] => toolLeasesOf(c, who).flatMap(leaseIds)

/** The reservation the poll made for `who`, unused yet. */
export const reservationOf = (c: Ctx, who: Who): LeaseHold | undefined =>
  [...c.s.leases.values()].find(h => h.lease.kind === 'reservation' && h.refs === 0 && h.who.sessionId === who.sessionId && h.who.agentId === who.agentId)

/** The owner's unused reservation when it now asks for all the resources (`ids`) that holds: it was made for the place in line that this ask takes over. */
export const reservedBefore = (c: Ctx, who: Who, ids: readonly string[]): LeaseHold | undefined => {
  const reserved = reservationOf(c, who)
  return reserved && leaseIds(reserved).every(id => ids.includes(id)) ? reserved : undefined
}

/** The place in line that an ask for `ids` is judged at while its owner's reservation stands: the one the reservation was made for, or everybody who queued behind it would now go first. */
const placeOf = (c: Ctx, who: Who, ids: readonly string[]): { place?: number } => {
  const place = reservedBefore(c, who, ids)?.place
  return place === undefined ? {} : { place }
}

/** The plan of `ask` as its admission sizes it, learned profiles included: a reservation is judged by the size it was made for. */
async function planFor(c: Ctx, $: EngineInterface, ask: LeaseAsk): Promise<Plan> {
  const l = await layout(c, $)
  return planOf(ask.want, ask.ids, await capacitiesFor(c, $, l, ask.ids), c.cfg.learn ? await readProfiles($, v2Of(l)) : undefined)
}

/** The job count a build of `who` was held to when it was queued: its reservation, or else its place in line, is sized for that. */
export const queuedLimit = (c: Ctx, who: Who): number | undefined => {
  const reserved = reservationOf(c, who)
  return reserved ? reserved.limit : c.s.waits.get(ownerKeyOf(who))?.limit
}

/** Keeps a lease admitted for `who` in the session. */
function keep(c: Ctx, $: EngineInterface, who: Who, res: Extract<AdmitResult, { ok: true }>, pinned: boolean): LeaseHold {
  const hold: LeaseHold = { name: res.name, who, lease: res.lease, refs: pinned ? 0 : 1, pinned, bridges: res.bridges.map(b => b.id) }
  for (const b of res.bridges) c.s.bridgeTokens.set(b.id, b.token)
  c.s.leases.set(res.lease.leaseId, hold)
  ensureLeaseBeat(c, $)
  return hold
}

/** Admits a new lease of `kind` for `ask` (replacing the reservation `replaces` in the same step, judged at `place` in line) and keeps it in the session. */
async function admitHold(c: Ctx, $: EngineInterface, ask: LeaseAsk, kind: LeaseKind, replaces?: LeaseHold, place?: { place?: number }): Promise<LeaseTaken | LeaseRefusal> {
  const gen = c.generation
  const l = await layout(c, $)
  tick(c, await $.clock.now())
  const res = await admit(c, $, l, {
    who: ask.who, ids: ask.ids, want: ask.want, deadline: ask.deadline, exempt: toolIdsOf(c, ask.who), own: keptLeasesOf(c, ask.who).map(h => h.lease.leaseId), ...(replaces ? { replaces: replaces.name } : {}), ...place,
    info: {
      sessionId: ask.who.sessionId, agentId: ask.who.agentId, agentName: await agentNameOf(c, $, ask.who.agentId), hardware: ask.hardware, reason: ask.reason,
      kind, shared: ask.shared, minutes: ask.minutes, reserveMs: kind === 'reservation' ? STALE_MS : 0,
    },
  })
  // What it would replace was counted free to it: that is no holder in its way.
  if (!res.ok) return replaces && res.kind === 'refused' ? { ...res, active: res.active.filter(x => x.leaseId !== replaces.lease.leaseId) } : res
  if (replaces) c.s.leases.delete(replaces.lease.leaseId)
  const hold = keep(c, $, ask.who, res, kind !== 'command' && kind !== 'background')
  if (c.generation !== gen) {
    // The session ended or reloaded while it was admitted: give it back.
    await dropLeaseNow(c, $, hold)
    return { ok: false, kind: 'busy', why: 'the session ended' }
  }
  return { ok: true, hold, ledgerOnly: res.ledgerOnly, existing: false }
}

/**
 * Converts the owner's reservation for `ask` (on the chain): a demand within what was reserved rewrites its record to
 * its kind and demand, freeing the rest; a larger demand is admitted under the guard with the reservation counted free
 * to it and removed in the same step. Null when there is no reservation to convert.
 */
async function convert(c: Ctx, $: EngineInterface, ask: LeaseAsk, kind: LeaseKind): Promise<LeaseTaken | LeaseRefusal | null> {
  const res = reservationOf(c, ask.who)
  if (!res) return null
  const plan = await planFor(c, $, ask)
  const fit = fitInto(plan, res.lease)
  const place = placeOf(c, ask.who, plan.ids)
  if (!fit) return admitHold(c, $, ask, kind, res, place)
  const now = await $.clock.now()
  const next: Lease = {
    ...res.lease, kind, amounts: fit.req.amounts, exclusive: [...fit.req.exclusive], reservedUntil: 0, acquiredAt: now, heartbeatAt: now, hardware: ask.hardware, reason: ask.reason,
    shared: ask.shared, expectedEndAt: now + ask.minutes * MINUTE_MS, class: plan.cls || (kind === 'tool' ? '' : ask.hardware), ...(fit.jobs !== undefined ? { jobs: fit.jobs } : {}),
    ...(fit.req.priors ? { priors: fit.req.priors } : {}),
  }
  if (await writeLeaseRecord($, v2Of(await layout(c, $)), res.name, next) !== 'kept') return admitHold(c, $, ask, kind, res, place)
  res.lease = next
  res.pinned = kind === 'tool'
  res.refs = kind === 'tool' ? 0 : 1
  return { ok: true, hold: res, ledgerOnly: [], existing: false }
}

/**
 * A command's lease, on the lock chain: the owner's pinned tool lease (or its main loop's shared one) when it names
 * every resource the command needs, else the owner's reservation converted, else a new lease of its own (kind command,
 * or background). Never rejects for a refusal: that is the answer.
 */
export function claimLease(c: Ctx, $: EngineInterface, ask: LeaseAsk, run: RunKind): Promise<LeaseClaimResult> {
  return serial(c, async () => {
    const cover = coveringLease(c, ask.who, ask.ids)
    if (cover) {
      cover.refs++
      // Before the command starts: an admission that looks from now on counts the lease's disk share in full again.
      // The lease is the command's in any case, so it waits for the note only NOTE_WAIT_MS and never past its deadline;
      // a slow note is finished behind it, and until then the measured load holds the share.
      const noted = layout(c, $).then(l => noteLeaseUse($, v2Of(l), cover.name, cover.lease, ask.ids)).catch(() => undefined)
      await settleWithin($, noted, Math.min(NOTE_WAIT_MS, ask.deadline - (await $.clock.now())))
      return { ok: true, claim: { hold: cover, pinAfter: false }, ledgerOnly: [] }
    }
    const kind = run === 'background' ? 'background' : 'command'
    const got = (await convert(c, $, ask, kind)) ?? (await admitHold(c, $, ask, kind))
    return got.ok ? { ok: true, claim: { hold: got.hold, pinAfter: run === 'background' }, ledgerOnly: got.ledgerOnly } : got
  })
}

/**
 * The command ended: its count comes off its lease (pinned first when it ran as a background job), and a lease nobody
 * uses or pinned is released. Returns the release started, if any.
 */
export function unclaimLease(c: Ctx, $: EngineInterface, claim: LeaseClaim, outcome: RunOutcome): Promise<unknown>[] {
  const h = claim.hold
  if (outcome === 'ran' && claim.pinAfter) h.pinned = true
  h.refs = Math.max(h.refs - 1, 0)
  return h.refs === 0 && !h.pinned && c.s.leases.get(h.lease.leaseId) === h ? [releaseLease(c, $, h)] : []
}

/** An acquire for more of a resource the owner's own leases hold, or for others with it; `held` is what they hold. A holding never grows: its owner releases it and acquires anew, in line with everybody. */
export type HeldSmaller = { ok: false; kind: 'held-smaller'; held: Lease['amounts'] }

/** The owner's own tool leases that hold any of `ids`. */
const touching = (c: Ctx, who: Who, ids: readonly string[]): LeaseHold[] => toolLeasesOf(c, who).filter(h => ids.some(id => id in h.lease.amounts))

/** What the owner's own tool leases on any of `ids` hold together, or null when it has none. */
export function heldOf(c: Ctx, who: Who, ids: readonly string[]): Lease['amounts'] | null {
  const own = touching(c, who, ids)
  return own.length === 0 ? null : own.map(h => h.lease.amounts).reduce(addUsage, {})
}

/** The ids whose amount `ask` names: with `exclusive` every one (whole, unless it has an amount). The others are answered with what a held lease has. */
const namedIds = ({ want, ids }: LeaseAsk): string[] => (want.kind === 'tool' ? ids.filter(id => want.exclusive || id in want.amounts) : [])

/** Whether `held` holds what `ask` names of `named`. Pure. */
function holdsNamed(held: Lease, ask: LeaseAsk, named: readonly string[], caps: Awaited<ReturnType<typeof capacitiesFor>>): boolean {
  // Held whole is as much as there is, also when the capacity has changed since.
  const ids = named.filter(id => !held.exclusive.includes(id))
  if (ask.want.kind !== 'tool' || ids.length === 0) return true
  const { amounts } = ask.want
  return fitInto(planOf({ ...ask.want, amounts: Object.fromEntries(ids.map(id => [id, amounts[id] ?? 'all'])) }, ids, caps), held) !== null
}

/**
 * What the owner's own tool leases answer an ask with: the one that holds all of `ids` and what the ask names, or a refusal
 * when they hold any of `ids` but not that, since a second lease on it would make the holding grow. Null when they hold none.
 */
async function standingOf(c: Ctx, $: EngineInterface, ask: LeaseAsk): Promise<{ hold: LeaseHold } | HeldSmaller | null> {
  const named = touching(c, ask.who, ask.ids).length > 0 ? namedIds(ask) : []
  const caps = named.length > 0 ? await capacitiesFor(c, $, await layout(c, $), named) : {}
  // Read after the wait: the session's end or a break does not pass through the lock chain.
  const hold = toolLeasesOf(c, ask.who).find(h => holdsAll(h, ask.ids) && holdsNamed(h.lease, ask, named, caps))
  if (hold) return { hold }
  const held = heldOf(c, ask.who, ask.ids)
  return held ? { ok: false, kind: 'held-smaller', held } : null
}

/** The refusal of a take whose caller gave up. */
const givenUp = (): LeaseRefusal => ({ ok: false, kind: 'busy', why: 'given up' })

/**
 * Ends the step that took a lease: hands it over, or, when its caller gave up meanwhile, gives it back before anything
 * else of its owner can count on it.
 */
async function handOver(c: Ctx, $: EngineInterface, ask: LeaseAsk, got: LeaseTaken | LeaseRefusal): Promise<LeaseTaken | LeaseRefusal> {
  if (!got.ok) return got
  if (ask.abandoned?.()) {
    if (!got.existing) await dropLeaseNow(c, $, got.hold)
    return givenUp()
  }
  ask.onTaken?.(got)
  return got
}

/**
 * The tool's lease, on the lock chain: pinned until released. One the owner holds already for all of `ids` is answered as
 * it is when it has what `ask` names, and any other ask for a resource the owner holds is refused (see standingOf); a
 * reservation is converted.
 */
export function acquireLease(c: Ctx, $: EngineInterface, ask: LeaseAsk): Promise<LeaseTaken | LeaseRefusal | HeldSmaller> {
  return serial(c, async () => {
    if (ask.abandoned?.()) return givenUp() // a reservation it would convert stays
    const own = await standingOf(c, $, ask)
    if (own && 'kind' in own) return own
    if (own) return handOver(c, $, ask, { ok: true, hold: own.hold, ledgerOnly: [], existing: true })
    return handOver(c, $, ask, (await convert(c, $, ask, 'tool')) ?? (await admitHold(c, $, ask, 'tool')))
  })
}

/**
 * Settles the owner's unused reservation for a `wait` that is in line, in one step on the lock chain: one that holds all
 * the wait asks for becomes its lease (handed over with `onTaken`); one for something else goes back, because it would be
 * held while waiting.
 */
export function settleReservation(c: Ctx, $: EngineInterface, ask: LeaseAsk): Promise<void> {
  return serial(c, async () => {
    const reserved = reservationOf(c, ask.who)
    if (!reserved) return
    if (!ask.abandoned?.() && fitInto(await planFor(c, $, ask), reserved.lease)) {
      const got = await convert(c, $, ask, 'tool')
      if (got) await handOver(c, $, ask, got)
    }
    const unused = reservationOf(c, ask.who)
    if (unused) await dropLeaseNow(c, $, unused)
  })
}

/** What a peek found: the owner holds a lease (or a reservation) for all of it already, or the answer of the admission it would get now. */
export type LeaseLook = { ok: true; held: LeaseHold } | HeldSmaller | AdmitResult

/**
 * What {@link acquireLease} would come to now, by the same steps (what its owner's own leases answer, the reservation
 * converted, else the admission), taking and writing nothing. Not on the lock chain: it changes nothing the chain guards.
 */
export async function peekLease(c: Ctx, $: EngineInterface, ask: LeaseAsk): Promise<LeaseLook> {
  const own = await standingOf(c, $, ask)
  if (own) return 'kind' in own ? own : { ok: true, held: own.hold }
  const l = await layout(c, $)
  const reserved = reservationOf(c, ask.who)
  const plan = await planFor(c, $, ask)
  if (reserved && fitInto(plan, reserved.lease)) return { ok: true, held: reserved }
  tick(c, await $.clock.now())
  return admit(c, $, l, {
    who: ask.who, ids: ask.ids, want: ask.want, deadline: ask.deadline, exempt: toolIdsOf(c, ask.who), look: true, ...(reserved ? { replaces: reserved.name, ...placeOf(c, ask.who, plan.ids) } : {}),
    info: { sessionId: ask.who.sessionId, agentId: ask.who.agentId, hardware: ask.hardware, reason: ask.reason, kind: 'tool', shared: ask.shared, minutes: ask.minutes, reserveMs: 0 },
  })
}

/** A waiter's reservation, on the lock chain: pinned until its owner uses it or it expires (STALE_MS). */
export function reserveLease(c: Ctx, $: EngineInterface, ask: LeaseAsk): Promise<LeaseTaken | LeaseRefusal> {
  return serial(c, async () => (ask.abandoned?.() ? givenUp() : handOver(c, $, ask, await admitHold(c, $, ask, 'reservation'))))
}
