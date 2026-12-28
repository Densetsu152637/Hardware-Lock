import type { HeldView } from './logic'
import type { Lease, Owner, Waiter } from './records'
import type { Shortfall } from './ledger'
import type { Capacity } from './capacity'
import type { LockHeld } from './admitcore'
import type { OwnShare } from './queueclaims'
import { addUsage } from './ledger'

// How lease mode's refusals and holders read for people and the model: a lease as a 0.3-style holder, and the holders,
// shortfalls and old locks of a refusal as the views the deny text and the tool's answers already show. Pure.

/** A lease as a holder record, for the texts that name holders. */
export const ownerOfLease = (l: Lease): Owner => ({
  sessionId: l.sessionId, agentId: l.agentId, agentName: l.agentName, hardware: l.hardware, reason: l.reason,
  acquiredAt: l.acquiredAt, expectedEndAt: l.expectedEndAt, heartbeatAt: l.heartbeatAt, token: l.token, shared: l.shared,
})

/** Amounts in words: `cpu 10, ram 8192`. */
const amountsText = (amounts: Lease['amounts']): string => Object.entries(amounts).sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, n]) => `${id} ${n}`).join(', ')

/**
 * What to add wherever the owner of `kept` (leases that end only when it releases them) is told to release: its background
 * jobs, whose leases a release frees too. The lock does not see such a job end. Empty without one.
 */
export const backgroundText = (kept: readonly Lease[]): string => {
  const jobs = kept.filter(l => l.kind === 'background')
  if (jobs.length === 0) return ''
  return ` A release also frees the leases of your background jobs, so release only after these have ended: ${jobs.map(l => `"${l.reason}" (${amountsText(l.amounts)})`).join('; ')}.`
}

/** What a refused command or acquire that asked for `ids` is told of its owner's own leases `kept` that are in the way: to release them, not to wait for them. */
export const ownText = (share: OwnShare, kept: readonly Lease[], ids: readonly string[]): string => {
  const sum = kept.map(l => l.amounts).reduce(addUsage, {})
  const held = amountsText(Object.fromEntries(Object.entries(sum).filter(([id]) => ids.includes(id))))
  const how = share === 'blocks'
    ? ` What you hold yourself (${held}) is in its way, so this is not queued: it would wait for your own release. Release what you hold (action "release") once no command of yours runs in it, then ask for it again.`
    : ` What you hold yourself (${held}) counts against it too: release it (action "release", resources ${JSON.stringify(Object.keys(sum).filter(id => ids.includes(id)).sort())}) if nothing of yours needs it any more; your place in line stays.`
  return how + backgroundText(kept)
}

/** The leases holding `id`, the largest first. */
export const holdersOn = (active: readonly Lease[], id: string): Lease[] =>
  active.filter(l => id in l.amounts).sort((a, b) => (b.amounts[id] ?? 0) - (a.amounts[id] ?? 0))

/** A shortfall in words: what is free of what is needed, in the resource's unit. */
export const shortText = (s: Shortfall, cap: Capacity | undefined): string => {
  const unit = cap?.unit ?? ''
  if (s.reason === 'owner') return s.why ?? 'the owner is using the PC'
  if (s.reason === 'exclusive') return `the whole of it is needed, and it is in use`
  if (s.reason === 'live') return `measured use leaves ${s.free} ${unit} of the ${s.need} ${unit} needed`
  return `${s.free} ${unit} of ${cap?.cap ?? '?'} ${unit} free, ${s.need} ${unit} needed`
}

/** The views of a refusal: each short resource with its largest holder (or why, when no lease explains it), and each old lock with its holder. */
export const heldViewsOf = (refused: { short: readonly Shortfall[]; active: readonly Lease[]; locks: readonly LockHeld[]; caps: Readonly<Record<string, Capacity>>; claimants?: Readonly<Record<string, Waiter>> }): HeldView[] => {
  const locked = new Set(refused.locks.map(x => x.id))
  const fromShort = refused.short.filter(s => !locked.has(s.id)).map((s): HeldView => {
    const top = (s.holder ? refused.active.find(l => l.leaseId === s.holder) : undefined) ?? holdersOn(refused.active, s.id)[0]
    const claimant = refused.claimants?.[s.id]
    if (claimant && s.reason !== 'live') return { resource: s.id, holder: null, queuedFor: claimant }
    return { resource: s.id, holder: top ? ownerOfLease(top) : null, note: shortText(s, refused.caps[s.id]) }
  })
  const fromLocks = refused.locks.map((x): HeldView => ({ resource: x.id, holder: x.holder }))
  return [...fromLocks, ...fromShort].sort((a, b) => (a.resource < b.resource ? -1 : a.resource > b.resource ? 1 : 0))
}
