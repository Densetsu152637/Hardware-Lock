import { AGING_MS, QUEUE_SCAN, hasLapsed, ownerKeyOf, queueOf } from './logic'
import type { Lease, Waiter } from './records'
import { capacityIn } from './capacity'
import type { Capacity } from './capacity'
import { kindOfId } from './demand'
import { countedLeases } from './diskuse'
import type { CountInput } from './diskuse'
import { fits, ledgerUsed, outsideOf } from './ledger'
import type { Fit, LiveReading, Request, Usage } from './ledger'

// Lease mode's weighted queue: what the waiters ahead of an owner claim. A waiter ahead claims its demand when it could
// run now (servable, judged with the live readings too) or once it has waited AGING_MS (anti-starvation) and a
// reservation can help it; a 0.3 waiter (no amounts) wants each of its resources whole. Pure.
//
// Backfill policy (conservative, as EASY backfilling): a waiter behind the head is admitted whenever its whole request
// fits now beside the leases and the claims ahead of it. The head is protected by one reservation rule: once it has
// waited AGING_MS it claims its demand, so later, smaller requests are admitted only if they leave that demand free,
// and the leases that drain can only make room for the head. Four cases never claim, because holding capacity back
// would only idle it: (1) a waiter that has not waited AGING_MS and cannot run now (it may be overtaken for up to
// AGING_MS, the bound on how long backfill can delay it); (2) an aged waiter that would not fit even with every lease
// gone (measured outside load alone refuses it): nothing the others release helps it, so they run meanwhile; (3) an
// aged waiter that would not fit even with every lease gone but its owner's own (it may be waiting for its own lease,
// and a claim would block others for nothing; a main loop's are those of its whole session,
// subagents included, and a subagent's include its main loop's tool leases). Owners holding an unrelated lease are still reserved for;
// (4) an aged waiter that cannot run now and that its owner has not asked for again for CLAIM_LAPSE_MS.
// An aged claim is waived for an owner whose tool lease the waiter waits for, itself or through others in line
// (waitsForAsker): it ends that lease only once its own job is done, so holding the job back would close a cycle of waits.
// Residual risk: a lease running above its grant (a build ignoring -j) shows as outside load, so while such leases keep
// cycling an aged head may fail the check and not be reserved for; the same overuse also limits the backfilled jobs.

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

/** What the waiters ahead claim, the first claimant of each resource (named in a refusal), the disks claimed for a waiter of a session before 0.4.10, and those claimed for one of 0.4.10 or 0.4.11. */
export type Claims = { claimed: Usage; by: Record<string, Waiter>; olderOn: string[]; slowOn: string[] }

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
  /** Readings of the measured resources (absent: the claims are judged on the ledger alone), and the grants those readings already saw. */
  live?: Readonly<Record<string, LiveReading>>
  sampled?: Readonly<Usage>
  /** The active leases: a waiter's reservation is judged with its own owner's leases kept (it cannot wait them out). */
  leases?: readonly Lease[]
}

/** Whether `l` is held by owner `key`: its own, or its main loop's shared lease for a subagent. */
const ownedBy = (l: Lease, key: string): boolean =>
  ownerKeyOf(l) === key || (l.shared && l.agentId === '' && key.startsWith(`${l.sessionId}.`))

/**
 * Whether waiter `key` cannot wait `l` out: it owns it; or it is the main loop of the session whose subagent holds it
 * (that subagent is its own work, and it may be waiting for it); or it is a subagent and its main loop took it with the
 * tool, shared or not (kept until released, often while it waits for that subagent). A command's lease ends by itself.
 */
const holdsBack = (l: Lease, key: string): boolean =>
  ownedBy(l, key) || l.sessionId === key || (l.agentId === '' && l.kind === 'tool' && key.startsWith(`${l.sessionId}.`))

/** The readings as they would stand with every lease gone: the outside use they show, with no grants under it. */
const drainedLive = (live: Readonly<Record<string, LiveReading>>, used: Readonly<Usage>, sampled: Readonly<Usage>, own: Readonly<Usage>, ownSampled: Readonly<Usage>): Record<string, LiveReading> =>
  Object.fromEntries(Object.entries(live).map(([id, r]) => {
    const active = used[id] ?? 0
    return [id, { ...r, used: outsideOf(r, r.load ? Math.min(sampled[id] ?? 0, active) : active) + (r.load ? ownSampled[id] ?? 0 : own[id] ?? 0) }]
  }))

/** Whether a request fits once every lease but `kept` is gone, beside the outside use measured now. */
const fitsBeside = (q: ClaimsInput, req: Request, kept: readonly Lease[], claimed: Readonly<Usage>): Fit => {
  const own = ledgerUsed(kept, q.caps, [])
  const ownSampled = Object.fromEntries(Object.entries(own).map(([id, n]) => [id, Math.min(n, q.sampled?.[id] ?? 0)]))
  return fits({ req, used: own, claimed, caps: q.caps, live: drainedLive(q.live ?? {}, q.used, q.sampled ?? {}, own, ownSampled), sampled: ownSampled })
}

/** Whether a waiter has waited long enough to claim what it cannot take yet, and its owner still asks for it. */
const isAged = (w: Waiter, now: number): boolean => now - w.registeredAt > AGING_MS && !hasLapsed(w, now)

/**
 * Whether `first` waits for a tool lease that the asker keeps, or that its main loop keeps (often while it waits for the
 * asker). Command leases end by themselves; a tool lease ends when its owner is done. So a waiter that does not fit beside
 * the tool leases waits, on each resource it lacks, for their owners and for the aged waiters ahead of it; those that are
 * in line themselves wait in turn. Every cycle of waits that a claim is part of passes through such a lease, whose owner
 * the claim refuses: waived there, none can close. A waiter found here cannot run before the asker is done, so it loses nothing.
 */
const waitsForAsker = (q: ClaimsInput, first: Waiter): boolean => {
  const leases = q.leases ?? []
  const kept = leases.filter(l => l.kind === 'tool')
  const isAskers = (l: Lease): boolean => ownerKeyOf(l) === q.me || (l.agentId === '' && q.me.startsWith(`${l.sessionId}.`))
  if (!kept.some(isAskers)) return false
  const line = queueOf(q.waiters, q.now)
  const found = new Set([first])
  // A Set is walked in insertion order, those added on the way included.
  for (const w of found) {
    const rivals = line.slice(0, line.indexOf(w)).filter(x => isAged(x, q.now)).map(x => ({ x, req: waiterRequest(x, q.caps) }))
    const claimed = rivals.map(v => v.req).reduce(plus, {})
    const fit = fitsBeside(q, waiterRequest(w, q.caps), leases.filter(l => l.kind === 'tool' || holdsBack(l, ownerKeyOf(w))), claimed)
    if (fit.ok) continue
    const isLacking = (amounts: Readonly<Usage>): boolean => fit.short.some(s => (amounts[s.id] ?? 0) > 0)
    const holding = kept.filter(l => isLacking(l.amounts))
    if (holding.some(isAskers)) return true
    for (const v of rivals) if (isLacking(v.req.amounts)) found.add(v.x)
    for (const x of line) if (holding.some(l => ownerKeyOf(l) === ownerKeyOf(x) || (l.agentId === '' && l.sessionId === x.sessionId))) found.add(x)
  }
  return false
}

/**
 * The claims of the waiters ahead of `me` (queue order, at most QUEUE_SCAN that share a resource with the request): a
 * servable waiter (its demand fits beside the ledger and the claims before it) claims its demand; an aged one claims it
 * whatever, unless nobody has asked for it for CLAIM_LAPSE_MS, except on resources the asker holds under a tool lease, and
 * not at all against an asker it waits for (waitsForAsker). Whether a waiter can run is judged with every claim before
 * it, also those waived for the asker: they still hold that waiter back.
 */
export const claimsOf = (q: ClaimsInput): Claims => {
  const ahead = queueOf(q.waiters.filter(w => w.resources.some(r => q.ids.includes(r)) || Object.keys(w.amounts ?? {}).some(r => q.ids.includes(r))), q.now)
  const out: Claims = { claimed: {}, by: {}, olderOn: [], slowOn: [] }
  let before: Usage = {}
  for (const w of ahead.slice(0, QUEUE_SCAN)) {
    if (ownerKeyOf(w) === q.me) break
    const req = waiterRequest(w, q.caps)
    const servable = fits({ req, used: q.used, claimed: before, caps: q.caps, live: q.live ?? {}, sampled: q.sampled ?? {} }).ok
    if (!servable) {
      if (!isAged(w, q.now)) continue
      // Only capacity that others' leases hold back is worth reserving: with every lease gone but the waiter's own and its session's
      // (which it cannot wait out) it must fit beside the outside use.
      const key = ownerKeyOf(w)
      if (!fitsBeside(q, req, (q.leases ?? []).filter(l => holdsBack(l, key)), before).ok) continue
    }
    before = plus(before, req)
    if (!servable && waitsForAsker(q, w)) continue
    if (w.askedAt === undefined) (w.idleShares === true ? out.slowOn : out.olderOn).push(...Object.keys(req.amounts).filter(id => kindOfId(id) === 'disk'))
    const waived = servable ? [] : q.exempt
    const kept: Request = { exclusive: req.exclusive.filter(id => !waived.includes(id)), amounts: Object.fromEntries(Object.entries(req.amounts).filter(([id]) => !waived.includes(id))) }
    out.claimed = plus(out.claimed, kept)
    for (const id of Object.keys(kept.amounts)) if (!out.by[id]) out.by[id] = w
  }
  return out
}

/** What a decision on counted leases needs: the claims' input without what is worked out here, the active leases, how to count them, and the locks of the ledger. */
export type JudgeInput = Omit<ClaimsInput, 'used' | 'sampled' | 'leases'> & {
  active: readonly Lease[]
  count: Omit<CountInput, 'inFull' | 'slowOn'>
  /** The leases the readings already saw: only they are subtracted from a load's reading, later grants count in full. */
  sampledIds: readonly string[]
  /** The capacities the usage is judged with, and the resources 0.3 locks hold. */
  ledger: { caps: Readonly<Record<string, Capacity>>; locked: readonly string[] }
}

/** The leases as they count for one asker, their use, and the claims ahead of it. */
export type Judged = { counting: Lease[]; used: Usage; sampled: Usage; claims: Claims; /** The disks that count in full for an older session's waiter. */ inFull: string[]; /** The disks where NVMe leases keep their 5 minutes for a waiter of 0.4.10 or 0.4.11. */ slowOn: string[] }

/**
 * The leases as they count for the owner `me`, and the claims ahead of it. A waiter of a session before 0.4.10 is served
 * only once the full grants leave it room, and every job admitted into an idle share keeps them high: without limit it
 * would be passed. So where such a waiter ahead has a claim by the full grants, that disk counts in full for everybody
 * behind it, exactly as before 0.4.10, and the leases drain for it. Likewise a disk claimed for a waiter of 0.4.10 or 0.4.11 is
 * counted by that version's rule (5 minutes on any solid-state disk). Both admission and the poll judge with this.
 */
export const judgeLedger = (q: JudgeInput): Judged => {
  const judge = (inFull: CountInput['inFull'], slowOn: readonly string[] = []): Omit<Judged, 'inFull' | 'slowOn'> => {
    const counting = countedLeases(q.active, { ...q.count, inFull, slowOn })
    const used = ledgerUsed(counting, q.ledger.caps, [...q.ledger.locked])
    const sampled = ledgerUsed(counting.filter(x => q.sampledIds.includes(x.leaseId)), q.ledger.caps, [])
    return { counting, used, sampled, claims: claimsOf({ ...q, used, sampled, leases: counting }) }
  }
  const first = judge('all').claims
  const inFull = [...new Set(first.olderOn)], slowOn = [...new Set(first.slowOn)]
  return { ...judge(inFull, slowOn), inFull, slowOn }
}
