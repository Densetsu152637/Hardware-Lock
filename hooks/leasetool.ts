import type { EngineInterface } from 'claude-code'

import { ownerKeyOf } from './logic'
import type { Who } from './logic'
import { resolveResources } from './resources'
import { messageOf, within } from './io'
import { layout } from './lockfs'
import { tick } from './judge'
import { loadCheck, sessionCwd, validIds } from './probes'
import { setStatus } from './panelive'
import { checkAmounts } from './demand'
import { capacityIn } from './capacity'
import { capacitiesFor, fullCapacitiesFor } from './machine'
import { acquireLease, heldOf } from './leaseclaim'
import type { HeldSmaller, LeaseRefusal, LeaseTaken } from './leaseclaim'
import { dropLease, giveUp, keptLeasesOf, leaseIds, stopLeaseBeatIfIdle, tidyBridges } from './leasehold'
import type { GivenUp } from './leasehold'
import { v2Of } from './ledgerguard'
import { EXTERNAL_PREFIX, removeExternal } from './external'
import { removeLeaseDir, scanLeases } from './leasefs'
import { backgroundText, heldViewsOf, ownText } from './leaseviews'
import { askedOf } from './admit'
import { planOf, wholeLoads } from './plan'
import { leaveQueueFor, leaveQueueOnRelease, queueWithin, stopPollIfIdle } from './waiting'
import { GO_ON_OR_WAIT, answer, heldAnswer } from './toolviews'
import type { ReleaseReport, ToolAnswer, ToolInput } from './toolviews'
import type { TakeInfo } from './take'
import type { Capacity } from './capacity'
import type { Want } from './plan'
import type { Layout } from './logic'
import type { Amount } from './records'
import { minutesOf } from './state'
import type { Ctx, LeaseHold, Look, WaitCall } from './state'

// The hardware_lock tool in lease mode: acquire takes one lease for the named set (exact amounts, the default share, or
// everything whole with exclusive), all or none, and queues the owner otherwise; release frees or shrinks leases.

/** What an acquire leaves of its wait for the guard step's own answer. */
const STEP_MARGIN_MS = 500

/** A refused or late acquire as a lease refusal. */
const busyLease = (why: string): LeaseRefusal => ({ ok: false, kind: 'busy', why })

/** The answer to an acquire (or a wait of `waitedMs`) that took its lease: what was granted of each resource, of what capacity. */
export async function grantedAnswer(c: Ctx, $: EngineInterface, look: Look, who: Who, hold: LeaseHold, info: TakeInfo, ledgerOnly: readonly string[], waitedMs?: number): Promise<ToolAnswer> {
  const ids = leaseIds(hold)
  const queueProblem = await leaveQueueFor(c, $, look, who, ids).then(() => undefined, (err: unknown) => `the queue entry could not be updated (${messageOf(err)})`)
  stopPollIfIdle(c)
  setStatus(c, $)
  const caps = await capacitiesFor(c, $, look.l, ids)
  const warnings = await loadCheck(c, $, ids)
  // More than the owner's reserve leaves is granted as asked, since the run may use it, and nothing runs beside it.
  const { cap, full } = capacityIn(caps, 'cpu')
  const over = full !== undefined && (hold.lease.amounts.cpu ?? 0) > cap ? ` The owner is active and leaves ${cap} cores: hold the run to that (-j ${cap}) where you can.` : ''
  return answer({
    acquired: true, resources: ids, granted: hold.lease.amounts, exclusive: hold.lease.exclusive.length > 0 ? hold.lease.exclusive : undefined,
    capacity: Object.fromEntries(ids.map(id => [id, { amount: capacityIn(caps, id).cap, unit: capacityIn(caps, id).unit }])),
    expectedMinutes: info.minutes, sharedWithSubagents: info.shared || undefined,
    waitedMinutes: waitedMs === undefined ? undefined : minutesOf(waitedMs),
    ledgerOnly: ledgerOnly.length > 0 ? ledgerOnly : undefined,
    loadWarnings: warnings.length > 0 ? warnings : undefined,
    problems: queueProblem === undefined ? undefined : [queueProblem],
    note: 'Release it with action "release" as soon as the run is done; it is also released when this session ends. Only the granted amounts are yours: other jobs may run beside them. If the run needs more, release this lease and acquire a larger one.' + over + backgroundText(keptLeasesOf(c, who).map(h => h.lease)),
  })
}

/** What a tool call asks for, checked: the layout, the capacities whoever is at the machine, every id it names and what it wants of them. */
export type LeaseRequest = { l: Layout; caps: Record<string, Capacity>; ids: string[]; want: Extract<Want, { kind: 'tool' }> }

/** Reads the request of an acquire, a peek or a wait for `ids` (already resolved): checks `amounts`, or answers what is wrong with them. */
export async function leaseRequestOf(c: Ctx, $: EngineInterface, input: ToolInput, ids: readonly string[]): Promise<{ ok: true; req: LeaseRequest } | { ok: false; answer: ToolAnswer }> {
  const l = await layout(c, $)
  const caps = await fullCapacitiesFor(c, $, l, ids)
  const known = new Set(validIds(c))
  const checked = checkAmounts(input.amounts, id => known.has(id), id => capacityIn(caps, id).cap)
  if (!checked.ok) return { ok: false, answer: answer({ acquired: false, error: checked.error, resources: validIds(c) }) }
  const all = [...new Set([...ids, ...Object.keys(checked.amounts)])].sort()
  return { ok: true, req: { l, caps, ids: all, want: { kind: 'tool', amounts: wholeLoads(checked.amounts, caps), exclusive: input.exclusive === true, shares: c.cfg.shares } } }
}

/** Tries once, within `ms`, to take the tool's lease for a request (for a `wait`: handed to its `call`); with what a waiter for it asks of each resource. */
export async function attemptLease(c: Ctx, $: EngineInterface, who: Who, req: LeaseRequest, info: TakeInfo, ms: number, call?: WaitCall): Promise<{ res: LeaseTaken | LeaseRefusal | HeldSmaller; look: Look; asked: Record<string, Amount> }> {
  const deadline = (await $.clock.now()) + ms - STEP_MARGIN_MS
  const res = await within<LeaseTaken | LeaseRefusal | HeldSmaller>($, ms, abandoned => acquireLease(c, $, {
    who, ids: req.ids, want: req.want, hardware: info.hardware, reason: info.reason, minutes: info.minutes, shared: info.shared, deadline,
    abandoned: () => abandoned() || call?.isGone() === true, onTaken: t => { if (call) call.granted = { hold: t.hold, existing: t.existing, ledgerOnly: t.ledgerOnly, taken: [] } },
  }), {
    busy: () => busyLease('busy'), error: message => busyLease(message),
    late: late => {
      if (!late.ok) return
      if (call) call.granted = null
      if (!late.existing) void dropLease(c, $, late.hold)
    },
  })
  const now = await $.clock.now()
  tick(c, now)
  return { res, look: { l: req.l, now }, asked: (res.ok || res.kind === 'held-smaller' ? undefined : res.asked) ?? askedOf(planOf(req.want, req.ids, req.caps)) }
}

/**
 * The tool's acquire in lease mode for `ids` (already resolved): checks `amounts`, admits one pinned tool lease within
 * `ms`, and answers with what was granted; otherwise queues the owner (with what it asked of each resource) and names the
 * holders. Updates the status line.
 */
export async function acquireLeased(c: Ctx, $: EngineInterface, who: Who, input: ToolInput, ids: readonly string[], info: TakeInfo, ms: number): Promise<ToolAnswer> {
  const got = await leaseRequestOf(c, $, input, ids)
  if (!got.ok) return got.answer
  const all = got.req.ids
  const { res, look, asked } = await attemptLease(c, $, who, got.req, info, ms)
  if (res.ok) return grantedAnswer(c, $, look, who, res.hold, info, res.ledgerOnly)
  // Not queued: a reservation beside the lease the owner still holds would count both.
  if (res.kind === 'held-smaller') {
    return answer({
      acquired: false, queued: false, granted: res.held, error: 'you already hold a smaller lease, and a held lease cannot grow',
      note: 'Nothing changed: the lease you hold stays yours. To get the larger one, first release what you hold (action "release"), once no command of yours runs in it, then acquire everything the run needs in one call; that queues you when it does not fit at once.' + backgroundText(keptLeasesOf(c, who).map(h => h.lease)),
    })
  }
  const held = heldOf(c, who, all)
  if (held) return answer({ acquired: false, queued: false, granted: held, error: res.kind === 'busy' ? res.why : 'busy', note: 'The acquire could not be decided in time. Nothing changed: the lease you hold stays yours. Ask again.' })
  const queue = { who, ids: all, hardware: info.hardware, reason: info.reason, amounts: asked }
  await queueWithin(c, $, look, queue, 1_000)
  if (res.kind === 'busy') {
    const why = res.why === 'waiting for a reading' ? 'waiting for a reading' : 'busy'
    return answer({ acquired: false, queued: true, error: why, note: why === 'busy' ? `The lease could not be decided in time (the ledger guard or other lock work held it up). Nothing was taken and this owner is queued: it will be told when the resources are reserved for it. ${GO_ON_OR_WAIT}` : `A fresh memory reading is needed before admitting this lease and could not be had in time. Nothing was taken and this owner is queued. ${GO_ON_OR_WAIT}`, ownerBusy: res.ownerBusy })
  }
  const base = JSON.parse((await heldAnswer($, look, who, all, heldViewsOf(res))).result) as Record<string, unknown>
  // Its tool leases on these resources were answered above: what is left are its background jobs'.
  const own = res.own ? ownText(res.own, keptLeasesOf(c, who).map(h => h.lease), all).trim() : undefined
  return answer({ ...base, ownLeases: own, fitsWith: res.fitsWith, ownerBusy: res.ownerBusy })
}

/** Why a release freed nothing of a lease. */
export const NOT_FREED: Readonly<Record<Exclude<GivenUp, 'released'>, string>> = {
  deferred: 'in use by a running command; it is released when that command ends',
  'in-use': 'in use by a running command; release it again once that command has ended',
  failed: 'could not remove the lease',
}

/** The leases a release picks: the owner's own pinned ones (a subagent's are not the main loop's), each with the named ids it holds. */
const pickLeases = (c: Ctx, who: Who, ids: readonly string[] | null): { hold: LeaseHold; ids: string[] }[] =>
  [...c.s.leases.values()]
    .filter(h => h.pinned && ownerKeyOf(h.who) === ownerKeyOf(who))
    .map(h => ({ hold: h, ids: ids === null ? leaseIds(h) : leaseIds(h).filter(id => ids.includes(id)) }))
    .filter(p => p.ids.length > 0)

/**
 * Frees what `who` took on purpose in lease mode: the named resources (ids or aliases; a lease holding more keeps the
 * rest), or all of it. The owner leaves the queue first, but not when it names resources it keeps a lease on: that is how it
 * is told to make room for what it waits for, and its place stays (`stillQueued`). A lease a running command uses is unpinned and goes when that
 * command ends; a part of one stays, and is to be released again after that.
 */
export async function releaseLeasesFor(c: Ctx, $: EngineInterface, who: Who, named: string[]): Promise<ReleaseReport> {
  const l = await layout(c, $)
  const r = named.length > 0 ? resolveResources(named, c.s.disks, await sessionCwd(c, $), l.isWindows) : null
  if (r && r.unknown.length > 0) return { released: [], problems: [], leftQueue: false, error: `unknown resource(s): ${r.unknown.join(', ')}` }
  const makesRoom = r !== null && keptLeasesOf(c, who).some(h => leaseIds(h).some(id => r.ids.includes(id)))
  const leave = async () => !makesRoom && leaveQueueOnRelease(c, $, { l, now: await $.clock.now() }, who, r ? r.ids : null)
  const left = await leave().then(isLeft => ({ isLeft, problem: [] as string[] }), (err: unknown) => ({ isLeft: false, problem: [`the queue entry could not be removed (${messageOf(err)})`] }))
  const picks = pickLeases(c, who, r ? r.ids : null)
  const released: string[] = []
  const problems: string[] = []
  for (const p of picks) {
    const outcome = await giveUp(c, $, p.hold, p.ids)
    if (outcome === 'released') released.push(...p.ids)
    else problems.push(...p.ids.map(id => `${id}: ${NOT_FREED[outcome]}`))
  }
  const held = new Set([...c.s.leases.values()].filter(h => ownerKeyOf(h.who) === ownerKeyOf(who)).flatMap(leaseIds))
  const notHeld = r ? r.ids.filter(id => !released.includes(id) && !held.has(id) && !problems.some(p => p.startsWith(`${id}:`))).map(id => `${id}: not held by this owner`) : []
  setStatus(c, $)
  const waits = makesRoom ? c.s.waits.get(ownerKeyOf(who))?.resources : undefined
  return { released: [...new Set(released)].sort(), problems: [...problems, ...notHeld, ...left.problem], leftQueue: left.isLeft, ...(waits ? { stillQueued: waits } : {}) }
}

/**
 * `/hwlock break` in lease mode: renames away every lease holding one of `ids` (no guard: this only frees capacity),
 * this session's own included, then tidies their bridges inside the guard. Returns the ids of the leases broken.
 */
export async function breakLeases(c: Ctx, $: EngineInterface, ids: readonly string[]): Promise<string[]> {
  const v = v2Of(await layout(c, $))
  const scan = await scanLeases(c, $, v, await $.clock.now(), false)
  if (scan.kind === 'failed') return []
  const hit = scan.active.filter(e => Object.keys(e.lease.amounts).some(id => ids.includes(id)))
  const broken: string[] = []
  for (const e of hit) {
    const gone = e.lease.kind === 'external' ? await removeExternal($, v, e.name.slice(EXTERNAL_PREFIX.length)) : await removeLeaseDir($, v, e.name, 'break')
    if (gone) broken.push(...Object.keys(e.lease.amounts))
    c.s.leases.delete(e.lease.leaseId)
  }
  stopLeaseBeatIfIdle(c)
  await tidyBridges(c, $, v, [...new Set(broken)])
  return [...new Set(broken)].sort()
}
