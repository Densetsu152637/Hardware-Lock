import type { EngineInterface } from 'claude-code'

import type { Who } from './logic'
import { messageOf } from './io'
import { capacityIn } from './capacity'
import { peekLease, settleReservation } from './leaseclaim'
import type { LeaseAsk, LeaseLook } from './leaseclaim'
import { heldViewsOf, holdersOn, ownerOfLease } from './leaseviews'
import { attemptLease, grantedAnswer, leaseRequestOf } from './leasetool'
import type { LeaseRequest } from './leasetool'
import { SNAPSHOT, answer, holderView, keepsAnswer, placeInLine, timeoutAnswer, waitersAhead } from './toolviews'
import type { ToolAnswer, ToolInput } from './toolviews'
import type { TakeInfo } from './take'
import { CANCELLED, LEFT, standInLine, waitInLine, waitMsOf } from './waitcall'
import { isOpen, keptBy } from './waiting'
import type { Ctx, WaitCall } from './state'

// The hardware_lock tool's peek and wait in lease mode, on the same request and admission as its acquire (leasetool.ts).

/** Everybody who holds something of the resources a look was refused on, with what the ledger says of each. */
const holdersOfLook = (look: LeaseLook, now: number): Record<string, unknown>[] => {
  if (look.ok || look.kind !== 'refused') return []
  const { short, active, locks } = look
  const views = heldViewsOf(look)
  return [
    ...locks.map(x => (x.holder ? holderView(x.id, x.holder, now) : { resource: x.id })),
    ...short.flatMap(s => holdersOn(active, s.id).map(l => ({ ...holderView(s.id, ownerOfLease(l), now), amount: l.amounts[s.id] }))),
    ...views.flatMap(v => (v.queuedFor ? [{ resource: v.resource, queuedFor: { sessionId: v.queuedFor.sessionId, agentId: v.queuedFor.agentId || undefined, reason: v.queuedFor.reason } }] : [])),
  ]
}

/** What an acquire of `req` asks of the ledger, to be decided within `ms`. */
async function askOf($: EngineInterface, who: Who, req: LeaseRequest, info: TakeInfo, ms: number): Promise<LeaseAsk> {
  return { who, ids: req.ids, want: req.want, hardware: info.hardware, reason: info.reason, minutes: info.minutes, shared: info.shared, deadline: (await $.clock.now()) + ms }
}

/** The look of a peek, or of a wait whose time is up: what an acquire of `req` would come to now. */
async function lookAt(c: Ctx, $: EngineInterface, who: Who, req: LeaseRequest, info: TakeInfo, ms: number): Promise<LeaseLook> {
  return peekLease(c, $, await askOf($, who, req, info, ms))
}

/** The tool's `peek` in lease mode: the acquire's own decision made on a look, with nothing taken, queued or written. */
export async function peekLeased(c: Ctx, $: EngineInterface, who: Who, input: ToolInput, ids: readonly string[], info: TakeInfo, ms: number): Promise<ToolAnswer> {
  const got = await leaseRequestOf(c, $, input, ids)
  if (!got.ok) return got.answer
  const { req } = got
  const look = await lookAt(c, $, who, req, info, ms)
  const now = await $.clock.now()
  const ahead = await waitersAhead($, { l: req.l, now }, req.ids, who)
  if (look.ok && 'held' in look) return answer({ peek: true, fitsNow: true, resources: req.ids, alreadyYours: look.held.lease.amounts, reserved: look.held.lease.kind === 'reservation' || undefined, note: SNAPSHOT })
  if (!look.ok && look.kind === 'held-smaller') return answer({ peek: true, fitsNow: false, resources: req.ids, yours: look.held, error: 'you already hold a smaller lease, and a held lease cannot grow: release it first', note: SNAPSHOT })
  const unit = Object.fromEntries(req.ids.map(id => [id, capacityIn(req.caps, id).unit]))
  if (look.ok) return answer({ peek: true, fitsNow: true, resources: req.ids, wouldGrant: look.lease.amounts, largestNow: look.room, unit, waitersAhead: ahead, note: SNAPSHOT })
  if (look.kind === 'busy') return answer({ peek: true, fitsNow: 'unknown', error: look.why, waitersAhead: ahead, ownerBusy: look.ownerBusy, note: SNAPSHOT })
  return answer({
    peek: true, fitsNow: false, resources: req.ids,
    short: heldViewsOf(look).map(v => ({ resource: v.resource, why: v.note })), holders: holdersOfLook(look, now),
    waitersAhead: ahead, largestNow: look.room, unit, ownerBusy: look.ownerBusy, note: SNAPSHOT,
  })
}

/**
 * The tool's `wait` in lease mode: an acquire that, refused, stays in line within the one call until the lease is held.
 * Refused outright while the owner keeps something (hold-and-wait), and on a time-out the place in line stays.
 */
export async function waitLeased(c: Ctx, $: EngineInterface, who: Who, input: ToolInput, ids: readonly string[], info: TakeInfo, ms: number, call: WaitCall, jobs?: number): Promise<ToolAnswer> {
  const got = await leaseRequestOf(c, $, input, ids)
  if (!got.ok) return got.answer
  const { req } = got
  const first = await attemptLease(c, $, who, req, info, ms, call)
  if (first.res.ok) return grantedAnswer(c, $, first.look, who, first.res.hold, info, first.res.ledgerOnly)
  const kept = keptBy(c, who)
  if (kept.length > 0) return keepsAnswer(c, who, kept, req.ids)
  const queue = { who, ids: req.ids, hardware: info.hardware, reason: info.reason, amounts: first.asked, ...(jobs !== undefined ? { jobs } : {}) }
  const from = first.look.now
  await standInLine(c, $, first.look, queue, info, call)
  // In line first, so the poll makes no further reservation for the entry this call replaced; one it made is settled
  // behind whatever holds the lock chain up. Nobody waits for that: the grant wakes the call, whose time runs from here.
  const ask = await askOf($, who, req, info, ms)
  call.isSettling = true
  void settleReservation(c, $, {
    ...ask, abandoned: () => !isOpen(call),
    onTaken: got => call.grant({ hold: got.hold, existing: got.existing, ledgerOnly: got.ledgerOnly, taken: [] }),
  }).catch(() => undefined) // a reservation left over is converted by the next poll, or expires
  const out = await waitInLine(c, $, first.look, who, waitMsOf(input.maxWaitMinutes), call)
  const now = await $.clock.now()
  const look = { l: req.l, now }
  switch (out.kind) {
    case 'granted': {
      if (!out.grant.hold) return answer({ acquired: false, error: 'the lease was lost while it was handed over' })
      return grantedAnswer(c, $, look, who, out.grant.hold, info, out.grant.ledgerOnly, now - from)
    }
    case 'left': return answer({ acquired: false, queued: false, error: LEFT })
    case 'keeps': return keepsAnswer(c, who, out.kept, req.ids)
    case 'cancelled': return answer({ acquired: false, queued: false, error: CANCELLED })
    case 'timeout': {
      const seen = await lookAt(c, $, who, req, info, ms).catch((err: unknown): LeaseLook => ({ ok: false, kind: 'busy', why: messageOf(err) }))
      return timeoutAnswer(who, await placeInLine($, look, req.ids, who), holdersOfLook(seen, now), now - from)
    }
  }
}
