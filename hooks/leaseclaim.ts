import type { EngineInterface } from 'claude-code'

import { STALE_MS } from './logic'
import type { Who } from './logic'
import type { Amount, Lease, LeaseKind } from './records'
import { agentNameOf } from './agents'
import { settleWithin } from './io'
import { layout } from './lockfs'
import { tick } from './judge'
import { v2Of } from './ledgerguard'
import { noteLeaseUse, writeLeaseRecord } from './leasefs'
import { admit } from './admit'
import type { AdmitResult } from './admit'
import { capacitiesFor } from './machine'
import { fitInto, planOf } from './plan'
import type { Want } from './plan'
import { coveringLease, ensureLeaseBeat, releaseLease } from './leasehold'
import type { RunKind, RunOutcome } from './holds'
import { serial } from './state'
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
export type LeaseAsk = { who: Who; ids: readonly string[]; want: Want; hardware: string; reason: string; minutes: number; shared: boolean; deadline: number }

/** A lease taken: the hold, the resources judged on the ledger alone, and whether it, or a smaller one it replaced, was there already. */
type Taken = { ok: true; hold: LeaseHold; ledgerOnly: string[]; existing: boolean }

/** The resources `who` holds under a pinned tool lease of its own: aged waiters' claims on them are waived. */
const toolIdsOf = (c: Ctx, who: Who): string[] =>
  [...c.s.leases.values()].filter(h => h.pinned && h.lease.kind === 'tool' && h.who.sessionId === who.sessionId && h.who.agentId === who.agentId).flatMap(h => Object.keys(h.lease.amounts))

/** The reservation the poll made for `who`, unused yet. */
const reservationOf = (c: Ctx, who: Who): LeaseHold | undefined =>
  [...c.s.leases.values()].find(h => h.lease.kind === 'reservation' && h.refs === 0 && h.who.sessionId === who.sessionId && h.who.agentId === who.agentId)

/** Keeps a lease admitted for `who` in the session. */
function keep(c: Ctx, $: EngineInterface, who: Who, res: Extract<AdmitResult, { ok: true }>, pinned: boolean): LeaseHold {
  const hold: LeaseHold = { name: res.name, who, lease: res.lease, refs: pinned ? 0 : 1, pinned, bridges: res.bridges.map(b => b.id) }
  for (const b of res.bridges) c.s.bridgeTokens.set(b.id, b.token)
  c.s.leases.set(res.lease.leaseId, hold)
  ensureLeaseBeat(c, $)
  return hold
}

/** Admits a new lease of `kind` for `ask` (replacing the lease `replaces` in the same step) and keeps it in the session. */
async function admitHold(c: Ctx, $: EngineInterface, ask: LeaseAsk, kind: LeaseKind, replaces?: LeaseHold): Promise<Taken | LeaseRefusal> {
  const gen = c.generation
  const l = await layout(c, $)
  tick(c, await $.clock.now())
  const res = await admit(c, $, l, {
    who: ask.who, ids: ask.ids, want: ask.want, deadline: ask.deadline, exempt: toolIdsOf(c, ask.who), ...(replaces ? { replaces: replaces.name } : {}),
    info: {
      sessionId: ask.who.sessionId, agentId: ask.who.agentId, agentName: await agentNameOf(c, $, ask.who.agentId), hardware: ask.hardware, reason: ask.reason,
      kind, shared: ask.shared, minutes: ask.minutes, reserveMs: kind === 'reservation' ? STALE_MS : 0,
    },
  })
  if (!res.ok) return res
  if (replaces) c.s.leases.delete(replaces.lease.leaseId)
  const hold = keep(c, $, ask.who, res, kind !== 'command' && kind !== 'background')
  if (c.generation !== gen) {
    // The session ended or reloaded while it was admitted: give it back.
    await releaseLease(c, $, hold).catch(() => false)
    return { ok: false, kind: 'busy', why: 'the session ended' }
  }
  return { ok: true, hold, ledgerOnly: res.ledgerOnly, existing: false }
}

/**
 * Converts the owner's reservation for `ask` (on the chain): a demand within what was reserved rewrites its record to
 * its kind and demand, freeing the rest; a larger demand is admitted under the guard with the reservation counted free
 * to it and removed in the same step. Null when there is no reservation to convert.
 */
async function convert(c: Ctx, $: EngineInterface, ask: LeaseAsk, kind: LeaseKind): Promise<Taken | LeaseRefusal | null> {
  const res = reservationOf(c, ask.who)
  if (!res) return null
  const l = await layout(c, $)
  const plan = planOf(ask.want, ask.ids, await capacitiesFor(c, $, l, ask.ids))
  const fit = fitInto(plan, res.lease)
  if (!fit) return admitHold(c, $, ask, kind, res)
  const now = await $.clock.now()
  const next: Lease = {
    ...res.lease, kind, amounts: fit.req.amounts, exclusive: [...fit.req.exclusive], reservedUntil: 0, acquiredAt: now, heartbeatAt: now, hardware: ask.hardware, reason: ask.reason,
    class: plan.cls || ask.hardware, ...(fit.jobs !== undefined ? { jobs: fit.jobs } : {}),
  }
  if (await writeLeaseRecord($, v2Of(l), res.name, next) !== 'kept') return admitHold(c, $, ask, kind, res)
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

/** What a tool lease would hold with the larger amounts `want` names on top of its own; null when it names none larger. */
function grown(held: Lease, want: Extract<Want, { kind: 'tool' }>, caps: Awaited<ReturnType<typeof capacitiesFor>>): Want | null {
  const amounts = Object.fromEntries(Object.entries(held.amounts).map(([id, has]): [string, Amount] => {
    const asked = want.amounts[id] ?? (want.exclusive ? 'all' : has)
    return [id, asked === 'all' || held.exclusive.includes(id) ? 'all' : Math.max(asked, has)]
  }))
  const next: Want = { ...want, amounts, exclusive: false }
  return fitInto(planOf(next, Object.keys(amounts), caps), held) ? null : next
}

/** The tool lease of `who`'s own that covers `ids`: an acquire is answered with it, or enlarges it. */
export const ownToolLease = (c: Ctx, who: Who, ids: readonly string[]): LeaseHold | undefined => {
  const own = coveringLease(c, who, ids)
  return own?.who.agentId === who.agentId ? own : undefined
}

/**
 * The tool's lease, on the lock chain: pinned until released. One the owner holds already for all of `ids` is answered as
 * it is, or replaced in one step by a larger one when `ask` names more (refused, it stays as it was); a reservation is converted.
 */
export function acquireLease(c: Ctx, $: EngineInterface, ask: LeaseAsk): Promise<Taken | LeaseRefusal> {
  return serial(c, async () => {
    const own = ownToolLease(c, ask.who, ask.ids)
    if (own) {
      const ids = Object.keys(own.lease.amounts)
      const want = ask.want.kind === 'tool' ? grown(own.lease, ask.want, await capacitiesFor(c, $, await layout(c, $), ids)) : null
      if (!want) return { ok: true, hold: own, ledgerOnly: [], existing: true }
      const got = await admitHold(c, $, { ...ask, ids, want, shared: ask.shared || own.lease.shared }, 'tool', own)
      // Too late for its caller, it is kept: it stands in for the lease the owner had.
      return got.ok ? { ...got, existing: true } : got
    }
    return (await convert(c, $, ask, 'tool')) ?? admitHold(c, $, ask, 'tool')
  })
}

/** A waiter's reservation, on the lock chain: pinned until its owner uses it or it expires (STALE_MS). */
export function reserveLease(c: Ctx, $: EngineInterface, ask: LeaseAsk): Promise<Taken | LeaseRefusal> {
  return serial(c, () => admitHold(c, $, ask, 'reservation'))
}
