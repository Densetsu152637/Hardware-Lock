import { AGING_MS, QUEUE_SCAN, hasLapsed, ownerKeyOf, queueOf } from './logic'
import type { Lease, Waiter } from './records'
import { capacityIn, mostOf } from './capacity'
import type { Capacity } from './capacity'
import { kindOfId } from './demand'
import { countedLeases, leastCounted } from './diskuse'
import type { CountInput } from './diskuse'
import type { Disk } from './disks'
import { fits, ledgerUsed, outsideOf } from './ledger'
import type { Fit, LiveReading, Request, Shortfall, Usage } from './ledger'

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
// An aged claim is waived for an owner whose tool or background lease the waiter waits for, itself or through others in line
// (waitsForAsker): it ends that lease only once its own job is done, so holding the job back would close a cycle of waits.
// Residual risk: a lease running above its grant (a build ignoring -j) shows as outside load, so while such leases keep
// cycling an aged head may fail the check and not be reserved for; the same overuse also limits the backfilled jobs.

/** A waiter's demand as a ledger request: its amounts ('all' exclusive), at most the capacity, or each resource whole for a 0.3 waiter. */
export const waiterRequest = (w: Waiter, caps: Readonly<Record<string, Capacity>>): Request => {
  const amounts = w.amounts ?? Object.fromEntries(w.resources.map(id => [id, 'all' as const]))
  const ids = [...new Set([...w.resources, ...Object.keys(amounts)])]
  const exclusive = ids.filter(id => (amounts[id] ?? 'all') === 'all' || capacityIn(caps, id).mutex)
  return { exclusive, amounts: Object.fromEntries(ids.map(id => { const a = amounts[id] ?? 'all'; return [id, a === 'all' || exclusive.includes(id) ? capacityIn(caps, id).cap : Math.min(a, mostOf(capacityIn(caps, id)))] })) }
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

/** A waiter in line as every asker sees it: its demand, whether it could run now, and whether it claims its demand at all. */
type InLine = { w: Waiter; key: string; req: Request; servable: boolean; claims: boolean }

/** The claimants ahead of owner `key` (all, when it is not in line) for a request for `ids`: of the first QUEUE_SCAN waiters that want one of them. */
const claimantsAhead = (line: readonly InLine[], key: string, ids: readonly string[]): InLine[] => {
  const at = line.findIndex(x => x.key === key)
  return line.slice(0, at < 0 ? line.length : at).filter(x => ids.some(id => id in x.req.amounts)).slice(0, QUEUE_SCAN).filter(x => x.claims)
}

/** The line, and the answers of waitsForAsker that hold for it. */
type Line = { line: readonly InLine[]; known: Map<string, boolean> }

/** After so many judgements of the line a claim once found waived stays waived. */
const WAIVED_STAY_AFTER = 4

/**
 * The line, first to last. Each waiter is judged on its own resources, whatever the asker wants, beside the claims ahead that
 * are really made against it, exactly as its own request is: one held back only by a claim waived for it must reserve its
 * demand, or small jobs pass it for ever. What is waived for it can depend on waiters behind it (one ahead waits for a lease
 * they keep, and they for a lease of its), so the whole line is judged again until nothing changes: mostly twice. The answers
 * can go round: a waiter runs because a claim is waived for it, then holds nobody back, so that claim no longer seems to wait
 * for it. A waived claim therefore stays waived after WAIVED_STAY_AFTER rounds; there are only so many claims, so it ends.
 */
const lineOf = (q: ClaimsInput): Line => {
  const line: InLine[] = queueOf(q.waiters, q.now).map(w => ({ w, key: ownerKeyOf(w), req: waiterRequest(w, q.caps), servable: false, claims: false }))
  let known = new Map<string, boolean>()
  for (let pass = 1; judgeLine(q, line, known); pass++) known = new Map(pass < WAIVED_STAY_AFTER ? [] : [...known].filter(([, waits]) => waits))
  return { line, known }
}

/** Judges every waiter of the line once more, first to last; whether any answer changed. */
const judgeLine = (q: ClaimsInput, line: readonly InLine[], known: Map<string, boolean>): boolean => {
  let isChanged = false
  for (const x of line) {
    const { w, key, req } = x
    const before = claimsAgainst(q, { line, known }, key, Object.keys(req.amounts), keptIds(q, key)).map(c => c.kept).reduce(plus, {})
    const servable = fits({ req, used: q.used, claimed: before, caps: q.caps, live: q.live ?? {}, sampled: q.sampled ?? {} }).ok
    // Only capacity that others' leases hold back is worth reserving: with every lease gone but the waiter's own and its session's
    // (which it cannot wait out) it must fit beside the outside use.
    const claims = servable || (isAged(w, q.now) && fitsBeside(q, req, (q.leases ?? []).filter(l => holdsBack(l, key)), before).ok)
    if (servable === x.servable && claims === x.claims) continue
    isChanged = true
    x.servable = servable
    x.claims = claims
  }
  return isChanged
}

/** The resources owner `key` holds under a tool lease of its own: an aged claim on them is waived for it (F7). */
const keptIds = (q: ClaimsInput, key: string): string[] =>
  (q.leases ?? []).filter(l => l.kind === 'tool' && ownerKeyOf(l) === key).flatMap(l => Object.keys(l.amounts))

/** A request without `ids`. */
const without = (r: Request, ids: readonly string[]): Request =>
  ({ exclusive: r.exclusive.filter(id => !ids.includes(id)), amounts: Object.fromEntries(Object.entries(r.amounts).filter(([id]) => !ids.includes(id))) })

/**
 * Whether `w` cannot count on `l` ending while its owner is refused something. A tool or background lease is kept until its
 * owner releases it, mostly once its job is done; a command's lease ends by itself. A background lease taken after `w`
 * began to claim does not count: a session that streams background jobs would otherwise pass `w` for ever (A12).
 */
const isKeptFrom = (w: Waiter, l: Lease): boolean =>
  l.kind === 'tool' || (l.kind === 'background' && l.acquiredAt <= w.registeredAt + AGING_MS)

/**
 * Whether `first` waits for a lease that owner `asker` keeps, or that its main loop keeps (often while it waits for the
 * asker). A waiter that does not fit beside the kept leases waits, on each resource it lacks, for their owners and for the
 * waiters whose claims refuse it; those that are in line themselves wait in turn. A waiter found here cannot run before the
 * asker is done, so it loses nothing.
 *
 * Only claims that are really made against a waiter count: none of a waiter that claims nothing, or that can run now. One
 * waived against a waiter ahead of the asker is left out as well; that asks this same question for an owner further ahead,
 * so it ends. No cycle of waits stays closed: of its claims, take the one that refuses the owner last in line. All others
 * are counted when that one is judged, so it is found to wait for the owner it refuses, and is waived. `known` keeps the
 * answers of one decision: many owners in line that keep something would ask the same again and again.
 */
const waitsForAsker = (q: ClaimsInput, line: readonly InLine[], asker: string, first: InLine, known: Map<string, boolean>): boolean => {
  const pair = `${asker} ${first.key}`
  const answer = known.get(pair) ?? findsAsker(q, line, asker, first, known)
  known.set(pair, answer)
  return answer
}

/** The walk of waitsForAsker, from `first` to whatever it waits for. */
const findsAsker = (q: ClaimsInput, line: readonly InLine[], asker: string, first: InLine, known: Map<string, boolean>): boolean => {
  const leases = q.leases ?? []
  const isAskers = (l: Lease): boolean => ownerKeyOf(l) === asker || (l.agentId === '' && asker.startsWith(`${l.sessionId}.`))
  if (!leases.some(l => (l.kind === 'tool' || l.kind === 'background') && isAskers(l))) return false
  const at = line.findIndex(x => x.key === asker)
  const isAhead = (x: InLine): boolean => at < 0 || line.indexOf(x) < at
  const found = new Set([first])
  // A Set is walked in insertion order, those added on the way included.
  for (const x of found) {
    const own = keptIds(q, x.key)
    const rivals = claimantsAhead(line, x.key, Object.keys(x.req.amounts))
      .filter(r => !r.servable && !(isAhead(x) && waitsForAsker(q, line, x.key, r, known)))
      .map(r => ({ r, amounts: without(r.req, own).amounts }))
    const claimed = rivals.map(v => ({ exclusive: [], amounts: v.amounts })).reduce(plus, {})
    const kept = leases.filter(l => isKeptFrom(x.w, l))
    const fit = fitsBeside(q, x.req, leases.filter(l => kept.includes(l) || holdsBack(l, x.key)), claimed)
    if (fit.ok) continue
    const isLacking = (amounts: Readonly<Usage>): boolean => fit.short.some(s => (amounts[s.id] ?? 0) > 0)
    const holding = kept.filter(l => isLacking(l.amounts))
    if (holding.some(isAskers)) return true
    for (const v of rivals) if (isLacking(v.amounts)) found.add(v.r)
    for (const y of line) if (holding.some(l => ownerKeyOf(l) === y.key || (l.agentId === '' && l.sessionId === y.w.sessionId))) found.add(y)
  }
  return false
}

/** The claims really made against owner `key`: none of a waiter that waits for it, and none of an aged one on what it keeps itself (`exempt`). */
const claimsAgainst = (q: ClaimsInput, { line, known }: Readonly<Line>, key: string, ids: readonly string[], exempt: readonly string[]): { x: InLine; kept: Request }[] =>
  claimantsAhead(line, key, ids)
    .filter(x => x.servable || !waitsForAsker(q, line, key, x, known))
    .map(x => ({ x, kept: x.servable ? x.req : without(x.req, exempt) }))

/**
 * The claims of the waiters ahead of `me` (queue order, at most QUEUE_SCAN that share a resource with the request): a
 * servable waiter (its demand fits beside the ledger and the claims before it) claims its demand; an aged one claims it
 * whatever, unless nobody has asked for it for CLAIM_LAPSE_MS, except on resources the asker holds under a tool lease, and
 * not at all against an asker it waits for (waitsForAsker).
 */
export const claimsOf = (q: ClaimsInput): Claims => {
  const out: Claims = { claimed: {}, by: {}, olderOn: [], slowOn: [] }
  for (const { x: { w, req }, kept } of claimsAgainst(q, lineOf(q), q.me, q.ids, q.exempt)) {
    if (w.askedAt === undefined) (w.idleShares === true ? out.slowOn : out.olderOn).push(...Object.keys(req.amounts).filter(id => kindOfId(id) === 'disk'))
    out.claimed = plus(out.claimed, kept)
    for (const id of Object.keys(kept.amounts)) if (!out.by[id]) out.by[id] = w
  }
  return out
}

/** What the owner's own leases mean for a request that was refused: it can never run beside those it took with the tool (`blocks`), or they only take part of what it lacks now (`counts`). */
export type OwnShare = 'blocks' | 'counts'

/** What can never change while the owner keeps its leases: `full` are the capacities with neither an active owner's reserve nor the owner's switch. */
export type OwnShareInput = { counting: readonly Lease[]; full: Readonly<Record<string, Capacity>>; disks: readonly Disk[] }

/**
 * How the leases `own` (that only the asker's release ends) stand in the way of its refused request, or undefined when they
 * hold nothing it is short of. A request that its tool leases block must not queue: it would wait for its own owner. That is
 * judged on the ledger alone, at the full capacity, and with an idle disk share at the least it may come to count: everything
 * else (other leases, the owner at the PC or its switch, the measured load) passes, and whoever waits for that keeps its
 * place. One that only a background job's lease holds out does queue: that job ends. Pure.
 */
export const ownShareOf = (req: Request, short: readonly Shortfall[], own: readonly string[], { counting, full, disks }: OwnShareInput): OwnShare | undefined => {
  const mine = counting.filter(l => own.includes(l.leaseId))
  if (!short.some(s => mine.some(l => s.id in l.amounts))) return undefined
  const tools = mine.filter(l => l.kind === 'tool').map(l => ({ ...l, amounts: Object.fromEntries(Object.keys(l.amounts).map(id => [id, leastCounted(l, id, full, disks)])) }))
  return fits({ req, used: ledgerUsed(tools, full, []), claimed: {}, caps: full, live: {} }).ok ? 'counts' : 'blocks'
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
