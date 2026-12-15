import type { EngineInterface } from 'claude-code'

import type { Who } from './logic'
import type { LeaseKind } from './records'
import { agentNameOf } from './agents'
import { layout } from './lockfs'
import { tick } from './judge'
import { admit } from './admit'
import type { AdmitResult } from './admit'
import type { Want } from './plan'
import { coveringLease, ensureLeaseBeat, releaseLease } from './leasehold'
import type { RunKind, RunOutcome } from './holds'
import { serial } from './state'
import type { Ctx, LeaseHold } from './state'

// Taking leases for this session in lease mode: a command's lease (or the pinned tool lease that covers it), and the
// tool's own lease. Each takes its own lease: one session's two background builds count twice.

/** A command's use of a lease, and whether it is pinned once the command has run (a background job keeps it). */
export type LeaseClaim = { hold: LeaseHold; pinAfter: boolean }

/** A lease admission that did not succeed. */
export type LeaseRefusal = Extract<AdmitResult, { ok: false }>

/** A command's claim: the lease it uses, or why it could not have one. */
export type LeaseClaimResult = { ok: true; claim: LeaseClaim; ledgerOnly: string[] } | LeaseRefusal

/** What a lease is asked for: its owner, the resource ids, what it wants of them, the label, reason and minutes, sharing, and the deadline for the guard. */
export type LeaseAsk = { who: Who; ids: readonly string[]; want: Want; hardware: string; reason: string; minutes: number; shared: boolean; deadline: number }

/** Admits a new lease of `kind` for `ask` and keeps it in the session. */
async function admitHold(c: Ctx, $: EngineInterface, ask: LeaseAsk, kind: LeaseKind, pinned: boolean): Promise<{ ok: true; hold: LeaseHold; ledgerOnly: string[] } | LeaseRefusal> {
  const gen = c.generation
  const l = await layout(c, $)
  tick(c, await $.clock.now())
  const res = await admit(c, $, l, {
    who: ask.who, ids: ask.ids, want: ask.want, deadline: ask.deadline,
    info: { sessionId: ask.who.sessionId, agentId: ask.who.agentId, agentName: await agentNameOf(c, $, ask.who.agentId), hardware: ask.hardware, reason: ask.reason, kind, shared: ask.shared, minutes: ask.minutes, reserveMs: 0 },
  })
  if (!res.ok) return res
  const hold: LeaseHold = { name: res.name, who: ask.who, lease: res.lease, refs: pinned ? 0 : 1, pinned, bridges: res.bridges.map(b => b.id) }
  for (const b of res.bridges) c.s.bridgeTokens.set(b.id, b.token)
  c.s.leases.set(res.lease.leaseId, hold)
  ensureLeaseBeat(c, $)
  if (c.generation !== gen) {
    // The session ended or reloaded while it was admitted: give it back.
    await releaseLease(c, $, hold).catch(() => false)
    return { ok: false, kind: 'busy', why: 'the session ended' }
  }
  return { ok: true, hold, ledgerOnly: res.ledgerOnly }
}

/**
 * A command's lease, on the lock chain: the owner's pinned tool lease (or its main loop's shared one) when it names
 * every resource the command needs, else a new lease of its own (kind command, or background). Never rejects for a
 * refusal: that is the answer.
 */
export function claimLease(c: Ctx, $: EngineInterface, ask: LeaseAsk, run: RunKind): Promise<LeaseClaimResult> {
  return serial(c, async () => {
    const cover = coveringLease(c, ask.who, ask.ids)
    if (cover) { cover.refs++; return { ok: true, claim: { hold: cover, pinAfter: false }, ledgerOnly: [] } }
    const got = await admitHold(c, $, ask, run === 'background' ? 'background' : 'command', false)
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

/** The tool's lease, on the lock chain: pinned until released. One the owner holds already for all of `ids` is answered as it is. */
export function acquireLease(c: Ctx, $: EngineInterface, ask: LeaseAsk): Promise<{ ok: true; hold: LeaseHold; ledgerOnly: string[]; existing: boolean } | LeaseRefusal> {
  return serial(c, async () => {
    const own = coveringLease(c, ask.who, ask.ids)
    if (own && own.who.agentId === ask.who.agentId) return { ok: true, hold: own, ledgerOnly: [], existing: true }
    const got = await admitHold(c, $, ask, 'tool', true)
    return got.ok ? { ...got, existing: false } : got
  })
}
