import type { EngineInterface } from 'claude-code'

import type { Amount, Owner, Waiter } from './records'
import { DEFAULT_EXPECTED_MIN, POLL_MS, QUEUE_SCAN, STALE_MS, freedNote, freedPrompt, hasLapsed, lapsedPrompt, ownerKeyOf, queueOf } from './logic'
import type { Who } from './logic'
import { agentNameOf, agentRunning } from './agents'
import { TOAST_MS, note, settleWithin, toast } from './io'
import { layout, resLayout, snapshot, sweepTombs } from './lockfs'
import { coveringHold, holderOf, legacyHolder, tick } from './judge'
import { dequeue, dropWaiter, readWaiters, readWaitersSettled, touchWaiter, waiterRecord } from './waiterfs'
import { setStatus } from './panelive'
import { dropHold, releaseHold, reservedHolds } from './holds'
import { dropLease, dropReservation, releaseLease } from './leasehold'
import { acquireLease, reservationOf, reserveLease, reservedBefore } from './leaseclaim'
import type { LeaseAsk } from './leaseclaim'
import { capacitiesFor } from './machine'
import { liveFor } from './sampler'
import { scanLeases } from './leasefs'
import { v2Of } from './ledgerguard'
import { fits } from './ledger'
import { judgeLedger, waiterRequest } from './queueclaims'
import { busyRule } from './busylive'
import { barredWaiter } from './busygate'
import type { BusySwitch } from './ownerbusy'
import { acquirePinned, acquireSetNow, busy, claimsByAge, servable } from './acquire-set'
import type { SetResult } from './acquire-set'
import { holdKey, serial, waiterSerial } from './state'
import type { Ctx, LeaseHold, Look, Wait, WaitCall } from './state'

// Waiting in line: queueing an owner, polling for its set, reserving it when it is first and free, and waking the owner.

/** How long a lease-mode poll waits for the guard to commit a reservation. */
const RESERVE_GUARD_MS = 4_000

/** What an owner queues for: the set, and the label and reason the others read. */
export type QueueAsk = { who: Who; ids: string[]; hardware: string; reason: string; /** Lease mode: what it waits for on each resource. */ amounts?: Record<string, Amount>; /** Lease mode: the job count its command asks for, if any. */ jobs?: number; /** Lease mode: the job count its build is held to, by which `amounts` is sized. */ limit?: number; /** The open `wait` call this queueing is for. */ call?: WaitCall }

/** One poll's look at the locks: their layout and time, the waiting list read, the live 0.1.x holder if any, and (lease mode) the owner's switch while it is on. */
type Round = Look & { all: readonly Waiter[]; legacy: Owner | null; busy: BusySwitch | null }

/** When the owner `key` registered in the waiting list on disk; `look.now` when it is not there or the list cannot be read. */
async function registeredOnDisk($: EngineInterface, look: Look, key: string): Promise<number> {
  const list = await readWaitersSettled($, look.l, look.now)
  return (list.kind === 'read' ? list.waiters.find(w => ownerKeyOf(w) === key)?.registeredAt : undefined) ?? look.now
}

/**
 * When the entry that a `wait` call found for its owner registered, if it is for the set that is queued now: the poll may
 * have reserved that set and taken the entry out of line meanwhile, and a call that did not get it after all has not lost its place.
 */
const registeredBefore = (ask: QueueAsk): number | undefined => {
  const before = ask.call?.before
  const amounts = Object.entries(ask.amounts ?? {})
  const isSame = before !== undefined && before.resources.length === ask.ids.length && ask.ids.every(id => before.resources.includes(id)) &&
    (before.amounts === undefined) === (ask.amounts === undefined) && amounts.every(([id, n]) => before.amounts?.[id] === n)
  return isSame ? before.registeredAt : undefined
}

/**
 * The job count the owner's build is held to, for an ask that does not say (a `wait` or an acquire): the one of the entry, or
 * of the reservation, whose place it takes over, while the cores are the same. They were sized for that count.
 */
const limitBefore = (c: Ctx, ask: QueueAsk, reserved: LeaseHold | undefined): number | undefined => {
  const cpu = ask.amounts?.cpu
  const entry = c.s.waits.get(ownerKeyOf(ask.who)) ?? ask.call?.before
  return [{ cores: entry?.amounts?.cpu, limit: entry?.limit }, { cores: reserved?.lease.amounts.cpu, limit: reserved?.limit }]
    .find(x => cpu !== undefined && x.cores === cpu && x.limit !== undefined)?.limit
}

/**
 * Puts an owner in line for a set (keeping its place if it is queued already) and starts polling for it. The owner is in
 * this session's line at once; its entry is written behind that (`written`), one write at a time, and a write that is
 * slow or fails is made again by the next poll. While a `wait` call of the owner is open its entry is that call's: a
 * command refused beside it does not replace it. A reservation the poll had made for the owner goes back once the owner
 * is in line again for all that it holds, with the place the reservation was made for: kept, it would idle and stand in
 * its owner's own way. A `wait` settles its reservation itself.
 */
async function queueOwner(c: Ctx, $: EngineInterface, look: Look, ask: QueueAsk): Promise<{ written: Promise<void> }> {
  const { who } = ask
  const key = ownerKeyOf(who)
  const isTaken = () => { const open = openCallOf(c.s.waits.get(key)); return open !== undefined && open !== ask.call }
  if (isTaken()) return { written: Promise.resolve() }
  const wanted = [...ask.ids, ...Object.keys(ask.amounts ?? {})]
  const before = reservedBefore(c, who, wanted)
  const place = before?.place
  const limit = ask.limit ?? limitBefore(c, ask, before)
  const registeredAt = c.s.waits.get(key)?.registeredAt ?? place ?? registeredBefore(ask) ?? (await registeredOnDisk($, look, key))
  // Read the line again after the awaits: a queueing of the same owner meanwhile keeps its place.
  const wait: Wait = { who, resources: ask.ids, hardware: ask.hardware, reason: ask.reason, registeredAt: c.s.waits.get(key)?.registeredAt ?? registeredAt, askedAt: look.now, agentName: await agentNameOf(c, $, who.agentId), ...(ask.amounts ? { amounts: ask.amounts } : {}), ...(ask.jobs !== undefined ? { jobs: ask.jobs } : {}), ...(limit !== undefined ? { limit } : {}), ...(ask.call ? { call: ask.call } : {}) }
  if (isTaken()) return { written: Promise.resolve() }
  c.s.waits.set(key, wait)
  const reserved = ask.call ? undefined : reservedBefore(c, who, wanted)
  if (reserved) void dropReservation(c, $, reserved).catch(() => undefined) // left over, it expires
  startPoll(c, $)
  setStatus(c, $)
  return { written: touchWaiter(c, $, look.l, key, wait, look.now).catch(() => undefined) }
}

/**
 * Queues an owner for a set (keeping its place if it is queued) and starts polling; waits for its entry to be written at
 * most `ms`, and the rest goes on behind the caller. Updates the status line.
 */
export async function queueWithin(c: Ctx, $: EngineInterface, look: Look, ask: QueueAsk, ms: number): Promise<void> {
  const q = await queueOwner(c, $, look, ask)
  await settleWithin($, q.written, ms)
}

/** Whether a `wait` call still waits for its set. */
export const isOpen = (call: WaitCall): boolean => !call.isOver && !call.granted && !call.isGone()

/** The call that queued this entry, while it waits. An entry of an earlier acquire has none: its set is not what the call asked for. */
const openCallOf = (wait: Wait | undefined): WaitCall | undefined => (wait?.call && isOpen(wait.call) ? wait.call : undefined)

/**
 * Ends a `wait` call whose caller is gone (interrupted, cancelled or ended): what it was granted is given back and its
 * owner leaves the queue, so no lease is held and no place kept for nobody. May run twice for one call. An entry its
 * owner queued since is left alone.
 */
export async function dropCall(c: Ctx, $: EngineInterface, call: WaitCall): Promise<void> {
  const key = ownerKeyOf(call.who)
  const { granted } = call
  call.isOver = true
  call.leave()
  if (granted?.hold && !granted.existing) await dropLease(c, $, granted.hold)
  for (const h of granted?.taken ?? []) await dropHold(c, $, h)
  await dropUntold(c, $, call)
  const wait = c.s.waits.get(key)
  if (wait && (wait.call === call || wait === call.before)) await dequeue(c, $, await layout(c, $), key, wait)
  stopPollIfIdle(c)
  setStatus(c, $)
}

/** Ends the `wait` calls whose dispatch was given up or whose subagent ended, when the call itself could not. */
async function dropDeadCalls(c: Ctx, $: EngineInterface): Promise<void> {
  for (const call of [...c.s.waitCalls.values()]) {
    if (call.isGone() || (call.who.agentId && !(await agentRunning($, call.who.agentId)))) await dropCall(c, $, call)
  }
}

/** What `who` would keep while it waits: what it took on purpose or kept for a background job, and its main loop's shared set. An unused reservation is not kept: it expires. */
export const keptBy = (c: Ctx, who: Who): string[] => {
  const mine = (o: Who, shared: boolean) => o.sessionId === who.sessionId && (o.agentId === who.agentId || (o.agentId === '' && shared))
  const leases = [...c.s.leases.values()].filter(h => h.pinned && h.lease.kind !== 'reservation' && mine(h.who, h.lease.shared)).flatMap(h => Object.keys(h.lease.amounts))
  const holds = [...c.s.holds.values()].filter(h => h.pinned && h.reservedUntil === 0 && mine(h.who, h.shared)).map(h => h.id)
  return [...new Set([...leases, ...holds])].sort()
}

/**
 * Leaves what the poll has just reserved to the open `wait` call of its owner, if there is one, and tells nobody: the call
 * takes it or gives it back once in line, and names it in its answer when it ends before that (see `untoldBy`).
 */
const leaveToCall = (c: Ctx, who: Who): boolean => {
  const call = c.s.waitCalls.get(ownerKeyOf(who))
  if (!call || call.isOver) return false
  call.hasUntold = true
  return true
}

/** What the poll reserved for `who` and nobody used yet, by resource id. */
const reservedIds = (c: Ctx, who: Who): string[] =>
  c.cfg.lockModel === 'leases' ? Object.keys(reservationOf(c, who)?.lease.amounts ?? {}) : reservedHolds(c, who).map(h => h.id)

/** What is reserved for the owner of a `call` that ended without settling it, and that nobody was told of. */
export const untoldBy = (c: Ctx, call: WaitCall): string[] => (call.hasUntold && !call.isSettling ? reservedIds(c, call.who) : [])

/** Gives back what the poll left to a call whose caller is gone. */
async function dropUntold(c: Ctx, $: EngineInterface, call: WaitCall): Promise<void> {
  if (untoldBy(c, call).length === 0) return
  const lease = reservationOf(c, call.who)
  if (lease) await dropLease(c, $, lease)
  for (const h of reservedHolds(c, call.who)) await dropHold(c, $, h)
}

/** What an owner is told: as a note to a turn that is running, and as the prompt that wakes an idle session. */
type Notice = { note: string; prompt: string }

/** Wake the waiting session: a note to a turn that is running, a prompt to one that is idle (or that ended meanwhile). */
async function wake(c: Ctx, $: EngineInterface, text: Notice) {
  if (c.s.mainTurn) {
    await note($, text.note)
    // The turn may have ended while the note was being stored, and then nothing reads it until the next prompt.
    if (!c.s.mainTurn) { try { await $.prompt.submit({ text: text.prompt }) } catch { /* the note stands */ } }
    return
  }
  try { await $.prompt.submit({ text: text.prompt }) } catch { await note($, text.note) }
}

/** Tells the owner of a wait something (by default that its set is reserved): the main loop through a note or prompt, a subagent through a message to its running loop. */
async function deliver(c: Ctx, $: EngineInterface, wait: Wait, text: Notice = { note: freedNote(wait.resources), prompt: freedPrompt(wait.resources) }) {
  if (wait.who.agentId === '') { await wake(c, $, text); return }
  try { await $.session.send({ to: { agentId: wait.who.agentId }, text: text.note }) } catch { /* it need not know: its next command asks again, or uses the reservation */ }
}

/** Whether the waiter is first among the live waiters of every resource it wants, so a large set is not overtaken forever. */
async function isHeadOfAll(c: Ctx, $: EngineInterface, look: Look, all: readonly Waiter[], me: Waiter): Promise<boolean> {
  const { now } = look
  for (const r of me.resources) {
    for (const w of queueOf(all.filter(x => x.resources.includes(r)), now).slice(0, QUEUE_SCAN)) {
      if (ownerKeyOf(w) === ownerKeyOf(me)) break
      if (await servable(c, $, look, w) || claimsByAge(c, w, { sessionId: me.sessionId, agentId: me.agentId }, now)) return false // a waiter ahead that could run (or has waited long) goes first
    }
  }
  return true
}

/** Takes a waiter's set for it as a reservation, on the chain, unless its entry was replaced: pinned until used or until it expires. */
function reserveFor(c: Ctx, $: EngineInterface, wait: Wait, now: number): Promise<SetResult> {
  return serial(c, async () => {
    if (c.s.waits.get(ownerKeyOf(wait.who)) !== wait) return busy()
    const got = await acquireSetNow(c, $, wait.who, wait.resources, { hardware: wait.hardware, reason: wait.reason, minutes: DEFAULT_EXPECTED_MIN, shared: false })
    if (!got.ok) return got
    for (const id of wait.resources) {
      const h = c.s.holds.get(holdKey(wait.who, id))
      if (h && h.refs === 0 && !h.pinned) { h.pinned = true; h.reservedUntil = now + STALE_MS }
    }
    return got
  })
}

/** Whether every resource of a wait is free now (or covered by a hold of its owner), with no live 0.1.x lock. */
async function setIsFree(c: Ctx, $: EngineInterface, round: Round, wait: Wait): Promise<boolean> {
  if (round.legacy !== null) return false
  for (const id of wait.resources) {
    if (coveringHold(c, wait.who, id)) continue
    if (holderOf(c, await snapshot($, resLayout(round.l, id)), round.now) !== null) return false
  }
  return true
}

/** One poll for one wait: reserve its set when it is first in line and all of it is free, else refresh its entry. */
async function pollWait(c: Ctx, $: EngineInterface, round: Round, key: string, wait: Wait) {
  const { l, all, now } = round
  const me = waiterRecord(wait, now)
  const queue = all.some(w => ownerKeyOf(w) === key) ? all : [...all, me]
  if (!(await setIsFree(c, $, round, wait)) || !(await isHeadOfAll(c, $, round, queue, me))) { await touchWaiter(c, $, l, key, wait, now); return }
  // First in line for all of it and all of it is free: take it for this owner, as a reservation, then tell it.
  if (wait.who.agentId && !(await agentRunning($, wait.who.agentId))) { await dequeue(c, $, l, key, wait); return } // the subagent ended: nothing to reserve for
  const call = openCallOf(wait)
  if (call) {
    // Handed over in the step that takes it, or given back there when the call timed out or was given up meanwhile.
    const res = await acquirePinned(c, $, wait.who, wait.resources, {
      hardware: wait.hardware, reason: wait.reason, minutes: call.minutes, shared: call.shared,
      abandoned: () => c.s.waits.get(key) !== wait || !isOpen(call), onTaken: taken => call.grant({ hold: null, existing: false, ledgerOnly: [], taken }),
    })
    if (res.ok) await dequeue(c, $, l, key, wait)
    else await touchWaiter(c, $, l, key, wait, now)
    return
  }
  const got = await reserveFor(c, $, wait, now)
  if (!got.ok) { await touchWaiter(c, $, l, key, wait, now); return }
  if (leaveToCall(c, wait.who)) { await dequeue(c, $, l, key, wait); return }
  if (c.s.waits.get(key) !== wait || (wait.who.agentId && !(await agentRunning($, wait.who.agentId)))) {
    // It was dequeued, or it ended, while its set was being taken: give back what was reserved for it.
    for (const id of wait.resources) {
      const h = c.s.holds.get(holdKey(wait.who, id))
      if (h && h.reservedUntil > 0) await releaseHold(c, $, h, { kind: 'cancelled' })
    }
    await dequeue(c, $, l, key, wait)
    return
  }
  await dequeue(c, $, l, key, wait)
  toast($, `The hardware lock is free (${wait.resources.join(', ')}) and reserved for you (Hardware Lock).`, TOAST_MS)
  await deliver(c, $, wait)
}

/** Whether a lease-mode wait fits now on the ledger, behind the waiters ahead of it (a read: no guard, stale leases skipped). */
async function leaseWaitFits(c: Ctx, $: EngineInterface, round: Round, key: string, wait: Wait): Promise<boolean> {
  const caps = await capacitiesFor(c, $, round.l, wait.resources)
  const scan = await scanLeases(c, $, v2Of(round.l), round.now, false)
  if (scan.kind === 'failed') return false
  const exempt = [...c.s.leases.values()].filter(h => h.pinned && h.lease.kind === 'tool' && ownerKeyOf(h.who) === key).flatMap(h => Object.keys(h.lease.amounts))
  // The readings let the claims tell a head that leases hold back (reserved) from one that outside load refuses (not).
  const allIds = [...new Set([...wait.resources, ...round.all.flatMap(w => [...w.resources, ...Object.keys(w.amounts ?? {})])])]
  const allCaps = { ...(await capacitiesFor(c, $, round.l, allIds)), ...caps }
  const inputs = await liveFor(c, $, v2Of(round.l), allIds, allCaps).catch(() => null)
  const live = inputs ? inputs.live : {} // a resource still waiting for a reading has none: judged on the ledger alone
  // Counted as the admission will count it: an old lease's idle share of a disk at what is still used of it.
  const count = { use: inputs?.use ?? {}, measured: Object.fromEntries(Object.entries(live).map(([id, r]) => [id, r.used])), caps: allCaps, disks: c.s.disks, now: await $.clock.now() }
  // A waiter the owner's switch bars is not ahead of anybody: it claims nothing while it is barred.
  const sw = round.busy
  const ahead = sw ? round.all.filter(w => !barredWaiter(sw, w)) : round.all
  const { used, claims } = judgeLedger({
    waiters: ahead, me: key, ids: wait.resources, now: round.now, caps: allCaps, exempt, live,
    active: scan.active.map(e => e.lease), count, sampledIds: inputs?.leaseIds ?? [], ledger: { caps, locked: [] },
  })
  return fits({ req: waiterRequest(waiterRecord(wait, round.now), caps), used, claimed: claims.claimed, caps, live: {} }).ok
}

/** One lease-mode poll for one wait: when its demand fits behind the waiters ahead, a reservation lease is committed for it under the guard (F8), and it is told. An owner whose `wait` call is open gets the lease itself, handed to that call. */
async function pollLeaseWait(c: Ctx, $: EngineInterface, round: Round, key: string, wait: Wait) {
  const { l, now } = round
  // Barred by the owner's switch: no reservation is made for it; it stays in line and is looked at again at the next poll.
  if (round.busy && barredWaiter(round.busy, wait)) { await touchWaiter(c, $, l, key, wait, now); return }
  if (round.legacy !== null || !(await leaseWaitFits(c, $, round, key, wait))) { await touchWaiter(c, $, l, key, wait, now); return }
  if (wait.who.agentId && !(await agentRunning($, wait.who.agentId))) { await dequeue(c, $, l, key, wait); return }
  const call = openCallOf(wait)
  const ask: LeaseAsk = {
    who: wait.who, ids: wait.resources, hardware: wait.hardware, reason: wait.reason, minutes: call?.minutes ?? DEFAULT_EXPECTED_MIN, shared: call?.shared ?? false, deadline: now + RESERVE_GUARD_MS,
    want: { kind: 'tool', amounts: wait.amounts ?? {}, exclusive: wait.amounts === undefined, shares: c.cfg.shares },
    // Decided in the step that takes it: once the call is over, or the entry replaced, the lease goes back there.
    abandoned: () => c.s.waits.get(key) !== wait || (call !== undefined && !isOpen(call)),
    onTaken: got => {
      if (call) call.grant({ hold: got.hold, existing: got.existing, ledgerOnly: got.ledgerOnly, taken: [] })
      else Object.assign(got.hold, { place: wait.registeredAt, limit: wait.limit })
    },
  }
  const got = call ? await acquireLease(c, $, ask) : await reserveLease(c, $, ask)
  if (!got.ok) { await touchWaiter(c, $, l, key, wait, now); return }
  await dequeue(c, $, l, key, wait)
  if (call || leaveToCall(c, wait.who)) return // the call has it, or answers for it
  if (reservationOf(c, wait.who) !== got.hold) return // used or given back meanwhile
  if (wait.who.agentId && !(await agentRunning($, wait.who.agentId))) { await dropLease(c, $, got.hold); return }
  toast($, `The hardware is free (${wait.resources.join(', ')}) and reserved for you (Hardware Lock).`, TOAST_MS)
  await deliver(c, $, wait)
}

/** Tells the owner, once, that its wait claims nothing any more; not while the owner's switch bars it, when asking again would not help. */
async function tellLapse(c: Ctx, $: EngineInterface, round: Round, key: string, wait: Wait) {
  if (c.s.waits.get(key) !== wait || wait.lapseTold || !hasLapsed(wait, round.now) || (round.busy && barredWaiter(round.busy, wait))) return
  wait.lapseTold = true
  const text = lapsedPrompt(wait.resources)
  await deliver(c, $, wait, { note: text, prompt: text })
}

async function pollOnce(c: Ctx, $: EngineInterface) {
  if (c.s.polling || (c.s.waits.size === 0 && c.s.waitCalls.size === 0) || c.s.ended) return
  c.s.polling = true
  const gen = c.generation
  try {
    const l = await layout(c, $)
    const now = await $.clock.now()
    tick(c, now)
    await dropDeadCalls(c, $)
    const list = await readWaitersSettled($, l, now)
    if (list.kind === 'failed') return // the list cannot be read now: nobody is taken out of line; the next poll looks again
    const round: Round = { l, now, all: list.waiters, legacy: await legacyHolder(c, $, l), busy: c.cfg.lockModel === 'leases' ? (await busyRule(c, $))?.sw ?? null : null }
    for (const [key, wait] of [...c.s.waits]) {
      if (c.generation !== gen) return
      if (c.cfg.lockModel === 'leases') await pollLeaseWait(c, $, round, key, wait)
      else await pollWait(c, $, round, key, wait)
      await tellLapse(c, $, round, key, wait)
    }
    stopPollIfIdle(c)
    setStatus(c, $)
    await sweepTombs($, l, now)
  } catch { /* the next poll tries again */ } finally {
    c.s.polling = false
  }
}

/** Starts polling the waits every POLL_MS, unless it runs or the session ended. */
export function startPoll(c: Ctx, $: EngineInterface) {
  if (!c.s.poll && !c.s.ended) c.s.poll = $.clock.every(POLL_MS, () => { void pollOnce(c, $) })
}

/** Stops polling the waits. */
export const stopPoll = (c: Ctx) => { c.s.poll?.cancel(); c.s.poll = null }

/** Stops polling once nobody is in line and no `wait` call is open (the poll also ends the calls whose caller is gone). */
export const stopPollIfIdle = (c: Ctx) => { if (c.s.waits.size === 0 && c.s.waitCalls.size === 0) stopPoll(c) }

/**
 * After a take with the tool: the queue entry goes when what it waited for is now held; acquiring something else leaves
 * it in line. Rejects when the waiting list cannot be read.
 */
export function leaveQueueFor(c: Ctx, $: EngineInterface, look: Look, who: Who, ids: readonly string[]): Promise<void> {
  const { l, now } = look
  return waiterSerial(c, async () => {
    const key = ownerKeyOf(who)
    const local = c.s.waits.get(key)?.resources
    const resources = local ?? (await readWaiters($, l, now)).find(w => ownerKeyOf(w) === key)?.resources
    if (resources && resources.every(r => ids.includes(r))) {
      c.s.waits.delete(key)
      await dropWaiter($, l, who)
    }
  })
}

/** Whether an entry (`amount` of a resource, undefined: not asked for) asks for at least `other`. */
const asksAtLeast = (amount: Amount | undefined, other: Amount): boolean => amount === 'all' || (amount !== undefined && other !== 'all' && amount >= other)

/**
 * After a command its owner's own leases block: takes the owner out of the queue when its entry asks for at least the same
 * `amounts`, since they block that too. An entry for less, which may still get its turn, keeps its place. Rejects when the
 * waiting list cannot be read.
 */
export function leaveQueueIfAsking(c: Ctx, $: EngineInterface, look: Look, who: Who, amounts: Readonly<Record<string, Amount>>): Promise<void> {
  const { l, now } = look
  return waiterSerial(c, async () => {
    const key = ownerKeyOf(who)
    const entry = c.s.waits.get(key) ?? (await readWaiters($, l, now)).find(w => ownerKeyOf(w) === key)
    if (!entry || !Object.entries(amounts).every(([id, n]) => asksAtLeast(entry.amounts ? entry.amounts[id] : entry.resources.includes(id) ? 'all' : undefined, n))) return
    c.s.waits.delete(key)
    await dropWaiter($, l, who)
    stopPollIfIdle(c)
  })
}

/**
 * After a release: takes `who` out of the queue, so it is not woken and reserved for hardware it gave up. With `named`
 * null (release everything) the entry always goes; with ids it goes only when every resource it waits for is named,
 * the same rule as {@link leaveQueueFor}. Stops polling once nothing waits.
 * @returns whether an entry was removed
 * @throws when the waiting list cannot be read
 */
export function leaveQueueOnRelease(c: Ctx, $: EngineInterface, look: Look, who: Who, named: readonly string[] | null): Promise<boolean> {
  const { l, now } = look
  return waiterSerial(c, async () => {
    const key = ownerKeyOf(who)
    const local = c.s.waits.get(key)?.resources
    const resources = local ?? (await readWaiters($, l, now)).find(w => ownerKeyOf(w) === key)?.resources
    if (!resources || (named !== null && !resources.every(r => named.includes(r)))) return false
    c.s.waits.delete(key)
    await dropWaiter($, l, who)
    stopPollIfIdle(c)
    return true
  })
}

/** Frees everything a subagent holds and takes it out of the queue: it has ended. Rejects when the lock folder cannot be had. */
export async function releaseAgent(c: Ctx, $: EngineInterface, agentId: string) {
  for (const call of [...c.s.waitCalls.values()]) if (call.who.agentId === agentId) call.leave()
  const l = await layout(c, $)
  for (const h of [...c.s.leases.values()].filter(x => x.who.agentId === agentId)) await releaseLease(c, $, h)
  for (const h of [...c.s.holds.values()].filter(x => x.who.agentId === agentId)) await releaseHold(c, $, h, { kind: 'owner-gone' })
  for (const [key, w] of [...c.s.waits]) {
    if (w.who.agentId === agentId) await dequeue(c, $, l, key, w)
  }
  stopPollIfIdle(c)
  setStatus(c, $)
}
