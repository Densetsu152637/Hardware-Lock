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
import { releaseHold } from './holds'
import { giveUp, leaseIds, releaseLease } from './leasehold'
import { reserveLease } from './leaseclaim'
import { capacitiesFor } from './machine'
import { liveFor } from './sampler'
import { scanLeases } from './leasefs'
import { v2Of } from './ledgerguard'
import { fits } from './ledger'
import { judgeLedger, waiterRequest } from './queueclaims'
import { busyRule } from './busylive'
import { barredWaiter } from './busygate'
import type { BusySwitch } from './ownerbusy'
import { acquireSetNow, claimsByAge, servable } from './acquire-set'
import type { SetResult } from './acquire-set'
import { holdKey, serial, waiterSerial } from './state'
import type { Ctx, Look, Wait } from './state'

// Waiting in line: queueing an owner, polling for its set, reserving it when it is first and free, and waking the owner.

/** How long a lease-mode poll waits for the guard to commit a reservation. */
const RESERVE_GUARD_MS = 4_000

/** What an owner queues for: the set, and the label and reason the others read. */
export type QueueAsk = { who: Who; ids: string[]; hardware: string; reason: string; /** Lease mode: what it waits for on each resource. */ amounts?: Record<string, Amount>; /** Lease mode: the job count its command asks for, if any. */ jobs?: number }

/** One poll's look at the locks: their layout and time, the waiting list read, the live 0.1.x holder if any, and (lease mode) the owner's switch while it is on. */
type Round = Look & { all: readonly Waiter[]; legacy: Owner | null; busy: BusySwitch | null }

/** When the owner `key` registered in the waiting list on disk; `look.now` when it is not there or the list cannot be read. */
async function registeredOnDisk($: EngineInterface, look: Look, key: string): Promise<number> {
  const list = await readWaitersSettled($, look.l, look.now)
  return (list.kind === 'read' ? list.waiters.find(w => ownerKeyOf(w) === key)?.registeredAt : undefined) ?? look.now
}

/**
 * Puts an owner in line for a set (keeping its place if it is queued already) and starts polling for it. The owner is in
 * this session's line at once; its entry is written behind that (`written`), one write at a time, and a write that is
 * slow or fails is made again by the next poll.
 */
async function queueOwner(c: Ctx, $: EngineInterface, look: Look, ask: QueueAsk): Promise<{ written: Promise<void> }> {
  const { who } = ask
  const key = ownerKeyOf(who)
  const registeredAt = c.s.waits.get(key)?.registeredAt ?? (await registeredOnDisk($, look, key))
  // Read the line again after the awaits: a queueing of the same owner meanwhile keeps its place.
  const wait: Wait = { who, resources: ask.ids, hardware: ask.hardware, reason: ask.reason, registeredAt: c.s.waits.get(key)?.registeredAt ?? registeredAt, askedAt: look.now, agentName: await agentNameOf(c, $, who.agentId), ...(ask.amounts ? { amounts: ask.amounts } : {}), ...(ask.jobs !== undefined ? { jobs: ask.jobs } : {}) }
  c.s.waits.set(key, wait)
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

/** Takes a waiter's set for it as a reservation, on the chain: pinned until used or until it expires. */
function reserveFor(c: Ctx, $: EngineInterface, wait: Wait, now: number): Promise<SetResult> {
  return serial(c, async () => {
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
  const got = await reserveFor(c, $, wait, now)
  if (!got.ok) { await touchWaiter(c, $, l, key, wait, now); return }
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

/** One lease-mode poll for one wait: when its demand fits behind the waiters ahead, a reservation lease is committed for it under the guard (F8), and it is told. */
async function pollLeaseWait(c: Ctx, $: EngineInterface, round: Round, key: string, wait: Wait) {
  const { l, now } = round
  // Barred by the owner's switch: no reservation is made for it; it stays in line and is looked at again at the next poll.
  if (round.busy && barredWaiter(round.busy, wait)) { await touchWaiter(c, $, l, key, wait, now); return }
  if (round.legacy !== null || !(await leaseWaitFits(c, $, round, key, wait))) { await touchWaiter(c, $, l, key, wait, now); return }
  if (wait.who.agentId && !(await agentRunning($, wait.who.agentId))) { await dequeue(c, $, l, key, wait); return }
  const got = await reserveLease(c, $, {
    who: wait.who, ids: wait.resources, hardware: wait.hardware, reason: wait.reason, minutes: DEFAULT_EXPECTED_MIN, shared: false, deadline: now + RESERVE_GUARD_MS,
    want: { kind: 'tool', amounts: wait.amounts ?? {}, exclusive: wait.amounts === undefined, shares: c.cfg.shares },
  })
  if (!got.ok) { await touchWaiter(c, $, l, key, wait, now); return }
  if (c.s.waits.get(key) !== wait || (wait.who.agentId && !(await agentRunning($, wait.who.agentId)))) {
    await giveUp(c, $, got.hold, leaseIds(got.hold)).catch(() => 'failed')
    await dequeue(c, $, l, key, wait)
    return
  }
  await dequeue(c, $, l, key, wait)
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
  if (c.s.polling || c.s.waits.size === 0 || c.s.ended) return
  c.s.polling = true
  const gen = c.generation
  try {
    const l = await layout(c, $)
    const now = await $.clock.now()
    tick(c, now)
    const list = await readWaitersSettled($, l, now)
    if (list.kind === 'failed') return // the list cannot be read now: nobody is taken out of line; the next poll looks again
    const round: Round = { l, now, all: list.waiters, legacy: await legacyHolder(c, $, l), busy: c.cfg.lockModel === 'leases' ? (await busyRule(c, $))?.sw ?? null : null }
    for (const [key, wait] of [...c.s.waits]) {
      if (c.generation !== gen) return
      if (c.cfg.lockModel === 'leases') await pollLeaseWait(c, $, round, key, wait)
      else await pollWait(c, $, round, key, wait)
      await tellLapse(c, $, round, key, wait)
    }
    if (c.s.waits.size === 0) stopPoll(c)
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
    if (c.s.waits.size === 0) stopPoll(c)
    return true
  })
}

/** Frees everything a subagent holds and takes it out of the queue: it has ended. Rejects when the lock folder cannot be had. */
export async function releaseAgent(c: Ctx, $: EngineInterface, agentId: string) {
  const l = await layout(c, $)
  for (const h of [...c.s.leases.values()].filter(x => x.who.agentId === agentId)) await releaseLease(c, $, h)
  for (const h of [...c.s.holds.values()].filter(x => x.who.agentId === agentId)) await releaseHold(c, $, h, { kind: 'owner-gone' })
  for (const [key, w] of [...c.s.waits]) {
    if (w.who.agentId === agentId) await dequeue(c, $, l, key, w)
  }
  if (c.s.waits.size === 0) stopPoll(c)
  setStatus(c, $)
}
