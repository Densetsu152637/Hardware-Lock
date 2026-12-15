import type { EngineInterface } from 'claude-code'

import { DEFAULT_EXPECTED_MIN, POLL_MS, QUEUE_SCAN, STALE_MS, freedNote, freedPrompt, ownerKeyOf, queueOf } from './logic'
import type { Layout, Owner, Waiter, Who } from './logic'
import { agentNameOf, agentRunning } from './agents'
import { note, settleWithin, toast } from './io'
import { layout, resLayout, snapshot, sweepTombs } from './lockfs'
import { coveringHold, holderOf, legacyHolder, tick } from './judge'
import { dequeue, dropWaiter, readWaiters, readWaitersSettled, touchWaiter, waiterRecord } from './waiterfs'
import { setStatus } from './panelive'
import { releaseHold } from './holds'
import { acquireSetNow, claimsByAge, servable } from './acquire-set'
import type { SetResult } from './acquire-set'
import { holdKey, serial, waiterSerial } from './state'
import type { Ctx, Wait } from './state'

// Waiting in line: queueing an owner, polling for its set, reserving it when it is first and free, and waking the owner.

/**
 * Puts an owner in line for a set (keeping its place if it is queued already) and starts polling for it. The owner is in
 * this session's line at once; its entry is written behind that (`written`), one write at a time, and a write that is
 * slow or fails is made again by the next poll.
 */
async function queueOwner(c: Ctx, $: EngineInterface, l: Layout, who: Who, ids: string[], hardware: string, reason: string, now: number): Promise<{ written: Promise<void> }> {
  const key = ownerKeyOf(who)
  let registeredAt = c.s.waits.get(key)?.registeredAt
  if (registeredAt === undefined) {
    const list = await readWaitersSettled($, l, now)
    registeredAt = (list.kind === 'read' ? list.waiters.find(w => ownerKeyOf(w) === key)?.registeredAt : undefined) ?? now
  }
  const wait: Wait = { who, resources: ids, hardware, reason, registeredAt: c.s.waits.get(key)?.registeredAt ?? registeredAt, agentName: await agentNameOf(c, $, who.agentId) }
  c.s.waits.set(key, wait)
  startPoll(c, $)
  setStatus(c, $)
  return { written: touchWaiter(c, $, l, key, wait, now).catch(() => undefined) }
}

/**
 * Queues an owner for a set (keeping its place if it is queued) and starts polling; waits for its entry to be written at
 * most `ms`, and the rest goes on behind the caller. Updates the status line.
 */
export async function queueWithin(c: Ctx, $: EngineInterface, l: Layout, who: Who, ids: string[], hardware: string, reason: string, now: number, ms: number): Promise<void> {
  const q = await queueOwner(c, $, l, who, ids, hardware, reason, now)
  await settleWithin($, q.written, ms)
}

/** Wake the waiting session: a note to a turn that is running, a prompt to one that is idle (or that ended meanwhile). */
async function wake(c: Ctx, $: EngineInterface, resources: string[]) {
  if (c.s.mainTurn) {
    await note($, freedNote(resources))
    // The turn may have ended while the note was being stored, and then nothing reads it until the next prompt.
    if (!c.s.mainTurn) { try { await $.prompt.submit({ text: freedPrompt(resources) }) } catch { /* the note stands */ } }
    return
  }
  try { await $.prompt.submit({ text: freedPrompt(resources) }) } catch { await note($, freedNote(resources)) }
}

/** Tells the owner its set is reserved: the main loop through a note or prompt, a subagent through a message to its running loop. */
async function deliver(c: Ctx, $: EngineInterface, wait: Wait) {
  if (wait.who.agentId === '') { await wake(c, $, wait.resources); return }
  try { await $.session.send({ to: { agentId: wait.who.agentId }, text: freedNote(wait.resources) }) } catch { /* the reservation alone suffices: its next command uses it */ }
}

/** Whether the waiter is first among the live waiters of every resource it wants, so a large set is not overtaken forever. */
async function isHeadOfAll(c: Ctx, $: EngineInterface, l: Layout, all: readonly Waiter[], me: Waiter, now: number): Promise<boolean> {
  for (const r of me.resources) {
    for (const w of queueOf(all.filter(x => x.resources.includes(r)), now).slice(0, QUEUE_SCAN)) {
      if (ownerKeyOf(w) === ownerKeyOf(me)) break
      if (await servable(c, $, l, w, now) || claimsByAge(c, w, { sessionId: me.sessionId, agentId: me.agentId }, now)) return false // a waiter ahead that could run (or has waited long) goes first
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

/** One poll for one wait: reserve its set when it is first in line and all of it is free, else refresh its entry. */
async function pollWait(c: Ctx, $: EngineInterface, l: Layout, all: readonly Waiter[], legacy: Owner | null, key: string, wait: Wait, now: number) {
  const me = waiterRecord(wait, now)
  const queue = all.some(w => ownerKeyOf(w) === key) ? all : [...all, me]
  let free = legacy === null
  for (const id of wait.resources) {
    if (!free) break
    if (coveringHold(c, wait.who, id)) continue
    free = holderOf(c, await snapshot($, resLayout(l, id)), now) === null
  }
  if (!free || !(await isHeadOfAll(c, $, l, queue, me, now))) { await touchWaiter(c, $, l, key, wait, now); return }
  // First in line for all of it and all of it is free: take it for this owner, as a reservation, then tell it.
  if (wait.who.agentId && !(await agentRunning($, wait.who.agentId))) { await dequeue(c, $, l, key, wait); return } // the subagent ended: nothing to reserve for
  const got = await reserveFor(c, $, wait, now)
  if (!got.ok) { await touchWaiter(c, $, l, key, wait, now); return }
  if (c.s.waits.get(key) !== wait || (wait.who.agentId && !(await agentRunning($, wait.who.agentId)))) {
    // It was dequeued, or it ended, while its set was being taken: give back what was reserved for it.
    for (const id of wait.resources) {
      const h = c.s.holds.get(holdKey(wait.who, id))
      if (h && h.reservedUntil > 0) await releaseHold(c, $, h, { kind: 'expired', at: Number.MAX_SAFE_INTEGER })
    }
    await dequeue(c, $, l, key, wait)
    return
  }
  await dequeue(c, $, l, key, wait)
  toast($, `The hardware lock is free (${wait.resources.join(', ')}) and reserved for you (Hardware Lock).`, 8000)
  await deliver(c, $, wait)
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
    const legacy = await legacyHolder(c, $, l)
    for (const [key, wait] of [...c.s.waits]) {
      if (c.generation !== gen) return
      await pollWait(c, $, l, list.waiters, legacy, key, wait, now)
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
 * it in line. Throws when the waiting list cannot be read
 */
export function leaveQueueFor(c: Ctx, $: EngineInterface, l: Layout, who: Who, ids: readonly string[], now: number): Promise<void> {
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

/** Frees everything a subagent holds and takes it out of the queue: it has ended. Throws when the lock folder cannot be had */
export async function releaseAgent(c: Ctx, $: EngineInterface, agentId: string) {
  const l = await layout(c, $)
  for (const h of [...c.s.holds.values()].filter(x => x.who.agentId === agentId)) await releaseHold(c, $, h, { kind: 'owner-gone' })
  for (const [key, w] of [...c.s.waits]) {
    if (w.who.agentId === agentId) await dequeue(c, $, l, key, w)
  }
  if (c.s.waits.size === 0) stopPoll(c)
  setStatus(c, $)
}
