import type { EngineInterface } from 'claude-code'

import { DEFAULT_EXPECTED_MIN, ownerKeyOf } from './logic'
import type { Who } from './logic'
import { run } from './io'
import { keptBy, queueWithin, startPoll, stopPollIfIdle } from './waiting'
import type { QueueAsk } from './waiting'
import { serial } from './state'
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

/** What a wait came to: its set (held from now on), the time is up (still in line), its owner keeps something else by now, its owner left the line, or its caller is gone. */
export type WaitOutcome = { kind: 'granted'; grant: WaitGrant } | { kind: 'timeout' } | { kind: 'keeps'; kept: string[] } | { kind: 'left' } | { kind: 'cancelled' }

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
 * Waits `ms`, or until the call is woken, without spending the hook's own time. The engine drops a hook after 10 s of its
 * own time (40 s in some builds), and a sleep on its clock or a bare promise counts; a running process does not. When no
 * process can be had the clock is used, and false says that the hook's own time is nearly spent.
 */
async function sleepApart($: EngineInterface, ms: number, isWindows: boolean, call: WaitCall): Promise<boolean> {
  const from = await $.clock.now()
  let isWoken = false
  await Promise.race([run($, sleepArgv(ms, isWindows)), call.woken.then(() => { isWoken = true })])
  if (isWoken || (await $.clock.now()) - from >= Math.min(ms, MIN_SLICE_MS)) return true
  const left = call.ownMs() - OWN_MARGIN_MS
  if (left <= 0) return false
  await $.clock.sleep(Math.min(ms, left))
  return true
}

/** Registers a call of the tool's `wait` for `who`: from here to {@link closeCall} the caller's end is noticed, whatever the call is doing. */
export function openCall(c: Ctx, who: Who, next: WaitNext): WaitCall {
  const key = ownerKeyOf(who)
  let isGone = false
  let wake = () => { /* replaced below */ }
  const woken = new Promise<void>(resolve => { wake = resolve })
  const call: WaitCall = {
    who, minutes: DEFAULT_EXPECTED_MIN, shared: false, before: c.s.waits.get(key), woken, isOver: false, granted: null, isSettling: false, hasUntold: false,
    isGone: () => isGone || next.signal?.aborted === true, leave: () => { isGone = true; wake() }, grant: g => { call.granted = g; wake() },
    ownMs: () => next.budget?.remainingMs ?? 0,
  }
  next.signal?.addEventListener?.('abort', () => wake())
  c.s.waitCalls.set(key, call)
  return call
}

/** The call has its answer: its owner may wait or acquire again. */
export function closeCall(c: Ctx, call: WaitCall): void {
  const key = ownerKeyOf(call.who)
  call.isOver = true
  if (c.s.waitCalls.get(key) === call) c.s.waitCalls.delete(key)
  stopPollIfIdle(c)
}

/** Puts the owner of an open `call` in line for `ask` (its place is kept if it is in line): from here on the poll hands its set to this call only. */
export async function standInLine(c: Ctx, $: EngineInterface, look: Look, ask: Omit<QueueAsk, 'call'>, info: { minutes: number; shared: boolean }, call: WaitCall): Promise<void> {
  call.minutes = info.minutes
  call.shared = info.shared
  await queueWithin(c, $, look, { ...ask, call }, QUEUE_WRITE_WAIT_MS)
}

/**
 * What the owner of a waiting call keeps besides, read on the lock chain, so that a grant to this very call in its last
 * step is not taken for it. The chain may be held up for long: it is waited for at most one slice, slept apart.
 * @returns what is kept; when the chain did not get to it, whether the hook's own time is nearly spent
 */
async function keptOnChain(c: Ctx, $: EngineInterface, isWindows: boolean, ms: number, call: WaitCall): Promise<{ kept: string[] } | { isSpent: boolean }> {
  if (keptBy(c, call.who).length === 0) return { kept: [] }
  const read = serial(c, async () => ({ kept: keptBy(c, call.who) }))
  return Promise.race([read, sleepApart($, Math.min(Math.max(ms, 0), SLICE_MS), isWindows, call).then(isSlept => ({ isSpent: !isSlept }))])
}

/**
 * Waits, after {@link standInLine}, until `call` is given its set, `ms` are over, or
 * the caller is gone. On a time-out the owner stays in line as after a refused acquire; so it does when it has come to
 * keep something else meanwhile (hold-and-wait), which ends the wait. A caller that is gone is left to {@link dropCall}.
 */
export async function waitInLine(c: Ctx, $: EngineInterface, look: Look, who: Who, ms: number, call: WaitCall): Promise<WaitOutcome> {
  const { s, generation } = c
  const key = ownerKeyOf(who)
  /** The outcome if there is one now: read and closed in one step, so no grant slips in between. */
  const settled = (kept: string[]): WaitOutcome | null => {
    const out = ((): WaitOutcome | null => {
      if (c.generation !== generation) return { kind: 'left' }
      if (call.isGone()) return { kind: 'cancelled' }
      if (call.granted) return { kind: 'granted', grant: call.granted }
      if (s.waits.get(key)?.call !== call) return { kind: 'left' }
      return kept.length > 0 ? { kind: 'keeps', kept } : null
    })()
    if (out) call.isOver = true
    return out
  }
  startPoll(c, $)
  const deadline = (await $.clock.now()) + ms
  for (;;) {
    const left = deadline - (await $.clock.now())
    const seen = await keptOnChain(c, $, look.l.isWindows, left, call)
    const out = settled('kept' in seen ? seen.kept : [])
    if (out) return out
    // A chain that is held up has used this round's slice already.
    const isOut = left <= 0 || ('kept' in seen ? !(await sleepApart($, Math.min(left, SLICE_MS), look.l.isWindows, call)) : seen.isSpent)
    if (isOut && !call.granted && !call.isGone()) { call.isOver = true; return { kind: 'timeout' } }
  }
}
