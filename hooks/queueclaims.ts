import { AGING_MS, QUEUE_SCAN, ownerKeyOf, queueOf } from './logic'
import type { Waiter } from './records'
import { capacityIn } from './capacity'
import type { Capacity } from './capacity'
import { fits } from './ledger'
import type { Request, Usage } from './ledger'

// Lease mode's weighted queue: what the waiters ahead of an owner claim. A waiter ahead claims its demand when it could
// run now (servable) or once it has waited AGING_MS (anti-starvation); a 0.3 waiter (no amounts) wants each of its
// resources whole. Pure.

/** A waiter's demand as a ledger request: its amounts ('all' exclusive), or each resource whole for a 0.3 waiter. */
export const waiterRequest = (w: Waiter, caps: Readonly<Record<string, Capacity>>): Request => {
  const amounts = w.amounts ?? Object.fromEntries(w.resources.map(id => [id, 'all' as const]))
  const ids = [...new Set([...w.resources, ...Object.keys(amounts)])]
  const exclusive = ids.filter(id => (amounts[id] ?? 'all') === 'all' || capacityIn(caps, id).mutex)
  return { exclusive, amounts: Object.fromEntries(ids.map(id => { const a = amounts[id] ?? 'all'; return [id, a === 'all' || exclusive.includes(id) ? capacityIn(caps, id).cap : a] })) }
}

/** A request's amounts added to a usage. */
const plus = (u: Readonly<Usage>, r: Request): Usage =>
  Object.fromEntries([...new Set([...Object.keys(u), ...Object.keys(r.amounts)])].map(id => [id, (u[id] ?? 0) + (r.amounts[id] ?? 0)]))

/** What the waiters ahead claim, and the first claimant of each resource (named in a refusal). */
export type Claims = { claimed: Usage; by: Record<string, Waiter> }

/** What a claim computation needs: the live waiters, the owner asking, the time, the ledger, capacities and the owner's exemption. */
export type ClaimsInput = {
  waiters: readonly Waiter[]
  /** The owner key of the owner asking: waiters from it on are not ahead of it. */
  me: string
  /** The resources of the request: only waiters that want one of them count. */
  ids: readonly string[]
  now: number
  used: Readonly<Usage>
  caps: Readonly<Record<string, Capacity>>
  /** Resources the owner holds under a pinned tool lease: an aged waiter's claim on them is waived (F7), so no cycle can close. */
  exempt: readonly string[]
}

/**
 * The claims of the waiters ahead of `me` (queue order, at most QUEUE_SCAN that share a resource with the request): a
 * servable waiter (its demand fits beside the ledger and the claims before it) claims its demand; an aged one claims it
 * whatever, except on resources the owner holds under a tool lease.
 */
export const claimsOf = (q: ClaimsInput): Claims => {
  const ahead = queueOf(q.waiters.filter(w => w.resources.some(r => q.ids.includes(r)) || Object.keys(w.amounts ?? {}).some(r => q.ids.includes(r))), q.now)
  const out: Claims = { claimed: {}, by: {} }
  for (const w of ahead.slice(0, QUEUE_SCAN)) {
    if (ownerKeyOf(w) === q.me) break
    const req = waiterRequest(w, q.caps)
    const servable = fits({ req, used: q.used, claimed: out.claimed, caps: q.caps, live: {} }).ok
    const aged = q.now - w.registeredAt > AGING_MS
    if (!servable && !aged) continue
    const waived = servable ? [] : q.exempt
    const kept: Request = { exclusive: req.exclusive.filter(id => !waived.includes(id)), amounts: Object.fromEntries(Object.entries(req.amounts).filter(([id]) => !waived.includes(id))) }
    out.claimed = plus(out.claimed, kept)
    for (const id of Object.keys(kept.amounts)) if (!out.by[id]) out.by[id] = w
  }
  return out
}
