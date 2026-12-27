import type { EngineInterface } from 'claude-code'

import { unknownOwner } from './records'
import type { Waiter } from './records'
import { AGING_MS, QUEUE_SCAN, hasLapsed, ownerKeyOf, queueOf } from './logic'
import type { HeldView, Who } from './logic'
import { sortIds } from './resources'
import { layout, freeOwnLock, resLayout, snapshot, sweepTombs } from './lockfs'
import { coveringHold, holderOf, legacyHolder, sameOwner, tick } from './judge'
import { tryAcquire } from './take'
import type { TakeInfo } from './take'
import { readWaitersSettled } from './waiterfs'
import { claimHolds, dropHoldNow, ensureHeartbeat, giveBack, reservedHolds } from './holds'
import type { Claim, RunKind } from './holds'
import { WAITERS_UNREADABLE, holdKey, serial } from './state'
import type { Ctx, Hold, Look } from './state'

// Taking a whole set of resources for one owner, all or none, in the canonical order, behind whoever is first in line.

/** Nothing was taken: who holds what was wanted, or why it could not be taken ('busy': not in time; the owner may queue). */
export type Refused = { ok: false; held: HeldView[]; error?: string }
/** A set take: every id taken (those newly taken, or turned from a reservation by the tool; ones already held are not listed), or refused. */
export type SetResult = { ok: true; taken: string[] } | Refused

/** The refusal of a take that could not run in time. */
export const busy = (): Refused => ({ ok: false, held: [], error: 'busy' })

/** What a take writes in the owner records (label, reason, expected minutes, shared with subagents), and whether its caller gave up. */
export type AcquireInfo = TakeInfo & { /** The caller gave up: what was taken is given back. */ abandoned?: () => boolean; /** A peek: look at every resource, take none, clean up nothing. */ look?: boolean }

/**
 * A waiter queued for AGING_MS keeps its place on all its resources even while it cannot run yet, so jobs that overlap
 * its set one by one cannot starve it; except against an owner that holds a lock it took on purpose (with the tool, or
 * kept for a background job) on any resource, or part of that set: such an owner may be what the waiter, or a holder
 * the waiter is behind, is waiting for, and holding it back could close a cycle (H holds gpu and needs cpu, J holds
 * disk-1 and waits for gpu, W waits for cpu and disk-1). `other` is always an owner of this session (the one acquiring,
 * or the one being polled for), so this session's holds are all there is to know about it.
 */
export const claimsByAge = (c: Ctx, w: Waiter, other: Who, now: number): boolean =>
  now - w.registeredAt > AGING_MS && !hasLapsed(w, now) &&
  !w.resources.some(r => c.s.holds.has(holdKey(other, r))) &&
  ![...c.s.holds.values()].some(h => h.pinned && ownerKeyOf(h.who) === ownerKeyOf(other))

/** Whether a waiter could take its whole set now (never throws): each resource of it, but `except`, is free or its own (or covered by its owner's shared hold). */
export async function servable(c: Ctx, $: EngineInterface, look: Look, w: Waiter, except = ''): Promise<boolean> {
  const who: Who = { sessionId: w.sessionId, agentId: w.agentId }
  for (const r of w.resources) {
    if (r === except || coveringHold(c, who, r)) continue
    const holder = holderOf(c, await snapshot($, resLayout(look.l, r)), look.now)
    if (holder && !sameOwner(holder, who)) return false
  }
  return true
}

/** The queue a take looks at: the look it is taken in, the live waiters, and the owner taking. */
type Line = { look: Look; waiters: readonly Waiter[]; who: Who }

/**
 * The first live waiter of resource `id` that could be served now (everything else it waits for is free, or its own); one
 * that waits on a busy resource keeps no place on the idle ones, so it cannot hold them idle or deadlock a holder.
 * Undefined when the owner taking comes first, or nobody that could run is ahead of it.
 */
async function nextInLine(c: Ctx, $: EngineInterface, line: Line, id: string): Promise<Waiter | undefined> {
  const { look, who } = line
  for (const w of queueOf(line.waiters.filter(x => x.resources.includes(id)), look.now).slice(0, QUEUE_SCAN)) {
    if (ownerKeyOf(w) === ownerKeyOf(who)) return undefined
    if (await servable(c, $, look, w, id) || claimsByAge(c, w, who, look.now)) return w
  }
  return undefined
}

/**
 * Takes every resource of `ids` for `who` or none: in the canonical order, so two sessions cannot wait on each other, and
 * with no hold-and-wait: when any is held by someone else, what was just taken is released again. A resource already
 * held by the owner (or covered by its main loop's shared hold) counts as held by the caller. A resource whose first live
 * waiter is another owner is not taken: that waiter is next in line for it. New holds join s.holds only once the whole
 * set is taken, so a parallel command never builds on one that is given back. Run on the chain.
 */
export async function acquireSetNow(c: Ctx, $: EngineInterface, who: Who, ids: readonly string[], info: AcquireInfo): Promise<SetResult> {
  const gen = c.generation
  const l = await layout(c, $)
  const t0 = await $.clock.now()
  tick(c, t0)
  if (!info.look) await sweepTombs($, l, t0)
  const wanted = sortIds(ids)
  const legacy = await legacyHolder(c, $, l)
  if (legacy) return { ok: false, held: wanted.map(resource => ({ resource, holder: legacy })) }
  const list = await readWaitersSettled($, l, t0, !info.look)
  if (list.kind === 'failed') return { ok: false, held: [], error: WAITERS_UNREADABLE }
  const line: Line = { look: { l, now: t0 }, waiters: list.waiters, who }
  const taken: Hold[] = []
  const held: HeldView[] = []
  let error: string | undefined
  for (const id of wanted) {
    if (info.abandoned?.()) { error = 'abandoned'; break }
    const own = c.s.holds.get(holdKey(who, id))
    // The main loop's shared hold covers a subagent: nothing to take. An owner's own hold is taken again, which refreshes its record.
    if (!own && coveringHold(c, who, id)) continue
    const rl = resLayout(l, id)
    const head = own ? undefined : await nextInLine(c, $, line, id)
    if (info.look || held.length > 0 || error || head) {
      // A peek, failing, or not first in line: only look, so the answer names every holder.
      const holder = holderOf(c, await snapshot($, rl), await $.clock.now())
      if (holder && !sameOwner(holder, who)) held.push({ resource: id, holder })
      else if (head) held.push({ resource: id, holder: null, queuedFor: head })
      continue
    }
    const attempt = await tryAcquire(c, $, { l: rl, id }, who, info)
    if (attempt.acquired) {
      if (!own) taken.push({ id, who, token: attempt.token, refs: 0, pinned: false, shared: info.shared, reservedUntil: 0 })
    } else if (attempt.error) {
      error = attempt.error
    } else {
      held.push({ resource: id, holder: attempt.holder ?? unknownOwner(undefined, await $.clock.now()) })
    }
  }
  if (info.abandoned?.() && !error) error = 'abandoned'
  if (c.generation !== gen && !error) error = 'the session ended'
  if (held.length > 0 || error) {
    for (const h of taken) await freeOwnLock($, l, h.id, h.token)
    return { ok: false, held, error }
  }
  for (const h of taken) c.s.holds.set(holdKey(h.who, h.id), h)
  if (taken.length > 0) ensureHeartbeat(c, $)
  return { ok: true, taken: taken.map(h => h.id) }
}

/** What a take with the tool is told besides: `onTaken` is handed the holds it took (or turned from the owner's reservation) in the same step. */
export type PinInfo = AcquireInfo & { onTaken?: (taken: Hold[]) => void }

/**
 * Takes a set with the tool, on the chain, and pins what the owner holds of it there, so nothing frees it in between. A
 * caller that gave up meanwhile gets nothing: what was taken goes back in the same step, before anything else of this
 * owner can count on it. Rejects as acquireSetNow.
 */
export function acquirePinned(c: Ctx, $: EngineInterface, who: Who, ids: readonly string[], info: PinInfo): Promise<SetResult> {
  return serial(c, () => acquirePinnedNow(c, $, who, ids, info))
}

/** {@link acquirePinned}, on the chain already. */
async function acquirePinnedNow(c: Ctx, $: EngineInterface, who: Who, ids: readonly string[], info: PinInfo): Promise<SetResult> {
  const res = await acquireSetNow(c, $, who, ids, info)
  if (!res.ok) return res
  const own = ids.flatMap(id => c.s.holds.get(holdKey(who, id)) ?? [])
  if (info.abandoned?.()) {
    for (const h of own.filter(x => res.taken.includes(x.id))) await dropHoldNow(c, $, h)
    return busy()
  }
  const taken = own.filter(h => res.taken.includes(h.id) || h.reservedUntil > 0)
  for (const h of own) { h.pinned = true; h.reservedUntil = 0; h.shared = h.shared || info.shared }
  info.onTaken?.(taken)
  return { ok: true, taken: taken.map(h => h.id) }
}

/**
 * Settles what the poll reserved for the owner of a `wait` that is in line, in one step on the lock chain: when it has
 * all of `ids`, they become the wait's (handed over with `onTaken`); whatever is reserved besides goes back, because it
 * would be held while waiting.
 */
export function settleReserved(c: Ctx, $: EngineInterface, who: Who, ids: readonly string[], info: PinInfo): Promise<void> {
  return serial(c, async () => {
    if (reservedHolds(c, who).length === 0) return
    if (!info.abandoned?.() && ids.every(id => c.s.holds.has(holdKey(who, id)))) await acquirePinnedNow(c, $, who, ids, info)
    for (const h of reservedHolds(c, who)) await dropHoldNow(c, $, h)
  })
}

/** A command's claim: the holds it counts on, or why it could not have them. */
export type ClaimResult = { ok: true; claims: Claim[] } | Refused

/** What a command asks for: its owner, the ids it needs, whether it runs in the background, and what its records say. */
export type ClaimAsk = { who: Who; ids: readonly string[]; run: RunKind; info: AcquireInfo }

/** Takes what the command lacks and counts it on every hold it uses, all on the chain, so no release frees a hold in between. */
export function claimOnChain(c: Ctx, $: EngineInterface, ask: ClaimAsk): Promise<ClaimResult> {
  const { who, ids, info } = ask
  return serial(c, async () => {
    const missing = ids.filter(id => !coveringHold(c, who, id))
    if (missing.length > 0) {
      const res = await acquireSetNow(c, $, who, missing, info)
      if (!res.ok) return res
    }
    if (info.abandoned?.()) { giveBack(c, $, who, missing); return busy() }
    const claims = claimHolds(c, who, ids, ask.run)
    return claims ? { ok: true, claims } : { ok: false, held: [], error: 'a hold was lost while it was taken' }
  })
}
