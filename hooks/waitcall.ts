import type { EngineInterface } from 'claude-code'

import { ownerKeyOf } from './logic'
import type { Who } from './logic'
import { run } from './io'
import { dropCall, queueWithin, startPoll } from './waiting'
import type { QueueAsk } from './waiting'
import type { Ctx, Look, WaitCall, WaitGrant } from './state'

// The tool's `wait`: one call that stays open, in line like any queued owner, until the poll hands it its set.

/**
 * How long one call may wait. The engine sets no limit to the calls of `$` a tool's own hook makes, but its other time is
 * short (see sleepApart); 9 minutes stays under the 10 that shell commands and other hosts' watchdogs commonly allow.
 */
export const WAIT_CAP_MS = 9 * 60_000
/** The queue entry is waited for this long; the poll writes it again if it is not there. */
const QUEUE_WRITE_WAIT_MS = 1_000
/** One look at the call: whether its caller is still there. The grant itself wakes it at once. */
const SLICE_MS = 10_000
/** A slice that came back sooner than this did not sleep. */
const MIN_SLICE_MS = 500
/** The hook's own time kept for its answer. */
const OWN_MARGIN_MS = 5_000
const MINUTE_MS = 60_000

/** The errors of a wait that ended without a set. */
export const LEFT = 'this owner left the queue while it waited (released, or the session ended)'
export const CANCELLED = 'the wait was cancelled: nothing is held and this owner left the queue'

/** What this file reads of a hook's `next`: whether the dispatch was given up, and the hook's own time left. */
export type WaitNext = {
  signal?: { aborted: boolean; addEventListener?: (type: 'abort', fn: () => void) => void }
  budget?: { remainingMs: number }
}

/** What a wait came to: its set (held from now on), the time is up (still in line), its owner left the line, or its caller is gone. */
export type WaitOutcome = { kind: 'granted'; grant: WaitGrant } | { kind: 'timeout' } | { kind: 'left' } | { kind: 'cancelled' }

/** The time a call may wait: `maxWaitMinutes` when it is a number above 0, at most WAIT_CAP_MS; WAIT_CAP_MS without it. */
export const waitMsOf = (maxWaitMinutes: unknown): number => {
  const asked = Number(maxWaitMinutes)
  return Number.isFinite(asked) && asked > 0 ? Math.min(asked * MINUTE_MS, WAIT_CAP_MS) : WAIT_CAP_MS
}

/** A process that only sleeps `ms` (whole seconds). `ping` on Windows: `timeout` refuses to run without a console. */
const sleepArgv = (ms: number, isWindows: boolean): string[] => {
  const seconds = Math.max(Math.ceil(ms / 1_000), 1)
  return isWindows ? ['ping', '-n', String(seconds + 1), '127.0.0.1'] : ['sleep', String(seconds)]
}

/**
 * Waits `ms`, or until `woken`, without spending the hook's own time. The engine drops a hook after 10 s of its own time
 * (40 s in some builds), and a sleep on its clock or a bare promise counts; a running process does not. When no process
 * can be had the clock is used, and false says that the hook's own time is nearly spent.
 */
async function sleepApart($: EngineInterface, ms: number, isWindows: boolean, woken: Promise<void>, next: WaitNext): Promise<boolean> {
  const from = await $.clock.now()
  let isWoken = false
  await Promise.race([run($, sleepArgv(ms, isWindows)), woken.then(() => { isWoken = true })])
  if (isWoken || (await $.clock.now()) - from >= Math.min(ms, MIN_SLICE_MS)) return true
  const left = (next.budget?.remainingMs ?? 0) - OWN_MARGIN_MS
  if (left <= 0) return false
  await $.clock.sleep(Math.min(ms, left))
  return true
}

/**
 * Queues `ask.who` (its place is kept if it is in line) and waits until the poll has taken its set for it, `ms` are over, or
 * the caller is gone. On a time-out the owner stays in line as after a refused acquire. A caller that is gone leaves the
 * queue, and what was granted to it is given back.
 */
export async function waitInLine(c: Ctx, $: EngineInterface, look: Look, ask: Omit<QueueAsk, 'call'>, info: { minutes: number; shared: boolean }, ms: number, next: WaitNext): Promise<WaitOutcome> {
  const { s, generation } = c
  const key = ownerKeyOf(ask.who)
  let wake = () => { /* replaced below */ }
  const woken = new Promise<void>(resolve => { wake = resolve })
  const call: WaitCall = {
    who: ask.who, minutes: info.minutes, shared: info.shared, aborted: () => next.signal?.aborted === true, isOver: false, granted: null,
    grant: g => { call.granted = g; wake() },
  }
  s.waitCalls.set(key, call)
  next.signal?.addEventListener?.('abort', () => wake())
  const close = () => { call.isOver = true; if (s.waitCalls.get(key) === call) s.waitCalls.delete(key) }
  /** The outcome if there is one now: read and closed in one step, so no grant slips in between. */
  const settled = (): WaitOutcome | null => {
    if (c.generation !== generation) { close(); return { kind: 'left' } }
    if (call.aborted() || (call.isOver && !call.granted)) return { kind: 'cancelled' }
    if (call.granted) { close(); return { kind: 'granted', grant: call.granted } }
    if (!s.waits.has(key)) { close(); return { kind: 'left' } }
    return null
  }
  try {
    await queueWithin(c, $, look, { ...ask, call }, QUEUE_WRITE_WAIT_MS)
    startPoll(c, $)
    const deadline = (await $.clock.now()) + ms
    for (;;) {
      const left = deadline - (await $.clock.now())
      const out = settled()
      if (out?.kind === 'cancelled') await dropCall(c, $, call)
      if (out) return out
      const isOut = left <= 0 || !(await sleepApart($, Math.min(left, SLICE_MS), look.l.isWindows, woken, next))
      if (isOut && !settledNow(call)) { close(); return { kind: 'timeout' } }
    }
  } catch (err) {
    await dropCall(c, $, call).catch(() => undefined)
    throw err
  }
}

/** Whether a call has something to report before it may time out. */
const settledNow = (call: WaitCall): boolean => call.granted !== null || call.aborted() || call.isOver

/** What `who` would keep while it waits: what it took on purpose or kept for a background job, and its main loop's shared set. An unused reservation is not kept: it expires. */
export const keptBy = (c: Ctx, who: Who): string[] => {
  const mine = (o: Who, shared: boolean) => o.sessionId === who.sessionId && (o.agentId === who.agentId || (o.agentId === '' && shared))
  const leases = [...c.s.leases.values()].filter(h => h.pinned && h.lease.kind !== 'reservation' && mine(h.who, h.lease.shared)).flatMap(h => Object.keys(h.lease.amounts))
  const holds = [...c.s.holds.values()].filter(h => h.pinned && h.reservedUntil === 0 && mine(h.who, h.shared)).map(h => h.id)
  return [...new Set([...leases, ...holds])].sort()
}
