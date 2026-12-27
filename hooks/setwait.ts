import type { EngineInterface } from 'claude-code'

import type { Who } from './logic'
import { messageOf, within } from './io'
import { layout } from './lockfs'
import { tick } from './judge'
import { loadCheck } from './probes'
import { setStatus } from './panelive'
import { dropHold, dropHoldNow, reservedHolds } from './holds'
import { acquirePinned, acquireSetNow, busy } from './acquire-set'
import type { SetResult } from './acquire-set'
import type { TakeInfo } from './take'
import { leaveQueueFor, stopPollIfIdle } from './waiting'
import { SNAPSHOT, answer, heldRows, keepsAnswer, placeInLine, timeoutAnswer, waitersAhead } from './toolviews'
import type { ToolAnswer, ToolInput } from './toolviews'
import { CANCELLED, LEFT, keptBy, waitInLine, waitMsOf } from './waitcall'
import { holdKey, minutesOf, serial } from './state'
import type { Ctx, Look, WaitCall } from './state'

// Mutex mode: the hardware_lock tool's take of a set, and its peek and wait, on the one acquisition of acquire-set.ts.

/** A take that came too late for its caller: what it took is given back. */
function releaseLate(c: Ctx, $: EngineInterface, who: Who, late: SetResult) {
  if (!late.ok) return
  for (const id of late.taken) {
    const h = c.s.holds.get(holdKey(who, id))
    if (h) void dropHold(c, $, h)
  }
}

/** Gives back what the poll reserved for `who` and nobody used yet, on the lock chain. */
function dropReserved(c: Ctx, $: EngineInterface, who: Who): Promise<void> {
  return serial(c, async () => {
    for (const h of reservedHolds(c, who)) await dropHoldNow(c, $, h)
  })
}

/** The answer to an acquire that took its set: the lock is held, so the bookkeeping and advice here cannot fail it. */
export async function acquiredAnswer(c: Ctx, $: EngineInterface, look: Look, who: Who, ask: { ids: string[]; info: TakeInfo; waitedMs?: number }): Promise<ToolAnswer> {
  const queueProblem = await leaveQueueFor(c, $, look, who, ask.ids).then(() => undefined, (err: unknown) => `the queue entry could not be updated (${messageOf(err)})`)
  stopPollIfIdle(c)
  setStatus(c, $)
  const warnings = await loadCheck(c, $, ask.ids)
  return answer({
    acquired: true, resources: ask.ids, expectedMinutes: ask.info.minutes,
    sharedWithSubagents: ask.info.shared || undefined,
    waitedMinutes: ask.waitedMs === undefined ? undefined : minutesOf(ask.waitedMs),
    loadWarnings: warnings.length > 0 ? warnings : undefined,
    problems: queueProblem === undefined ? undefined : [queueProblem],
    note: 'Release it with action "release" as soon as the run is done; it is also released when this session ends.',
  })
}

/** Takes the named set for `who` within `ms`, all or none (for a `wait`: handed to its `call`); what comes too late is given back. */
export function takeSet(c: Ctx, $: EngineInterface, who: Who, ids: string[], info: TakeInfo, ms: number, call?: WaitCall): Promise<SetResult> {
  return within<SetResult>($, ms, abandoned => acquirePinned(c, $, who, ids, {
    ...info, abandoned: () => abandoned() || call?.isGone() === true, onTaken: taken => { if (call) call.granted = { hold: null, existing: false, ledgerOnly: [], taken } },
  }), {
    busy, error: message => ({ ok: false, held: [], error: message }),
    late: late => {
      if (call && late.ok) call.granted = null
      releaseLate(c, $, who, late)
    },
  })
}

/** The tool's `peek` in mutex mode: the acquisition's own look at every resource, with nothing taken, queued or written. */
export async function peekSet(c: Ctx, $: EngineInterface, who: Who, ids: string[], info: TakeInfo): Promise<ToolAnswer> {
  const res = await acquireSetNow(c, $, who, ids, { ...info, look: true })
  const look: Look = { l: await layout(c, $), now: await $.clock.now() }
  if (!res.ok && res.error) return answer({ peek: true, fitsNow: 'unknown', error: res.error, note: SNAPSHOT })
  return answer({ peek: true, fitsNow: res.ok, resources: ids, holders: res.ok ? undefined : heldRows(res.held, look.now), waitersAhead: await waitersAhead($, look, ids, who), note: SNAPSHOT })
}

/** The tool's `wait` in mutex mode: an acquire that, refused, stays in line within the one call until the set is held (see waitLeased). */
export async function waitSet(c: Ctx, $: EngineInterface, who: Who, ids: string[], info: TakeInfo, input: ToolInput, ms: number, call: WaitCall): Promise<ToolAnswer> {
  const l = await layout(c, $)
  const lookNow = async (): Promise<Look> => { const now = await $.clock.now(); tick(c, now); return { l, now } }
  const first = await takeSet(c, $, who, ids, info, ms, call)
  const from = await lookNow()
  if (first.ok) return acquiredAnswer(c, $, from, who, { ids, info })
  if (first.error && first.error !== 'busy') return answer({ acquired: false, error: first.error, note: 'The lock could not be taken: do not wait for it; tell the user.' })
  const kept = keptBy(c, who)
  if (kept.length > 0) return keepsAnswer(c, who, kept, ids)
  // An unused reservation would be held while waiting too: it goes back.
  if (!first.error) await dropReserved(c, $, who)
  const out = await waitInLine(c, $, from, { who, ids, hardware: info.hardware, reason: info.reason }, info, waitMsOf(input.maxWaitMinutes), call)
  const look = await lookNow()
  const waitedMs = look.now - from.now
  switch (out.kind) {
    case 'granted': return acquiredAnswer(c, $, look, who, { ids, info, waitedMs })
    case 'left': {
      // The poll may have reserved the set just before this call was in line: it is taken now, as any acquire would.
      if (!c.s.ended && ids.every(id => c.s.holds.has(holdKey(who, id))) && (await takeSet(c, $, who, ids, info, ms, call)).ok) return acquiredAnswer(c, $, look, who, { ids, info, waitedMs })
      return answer({ acquired: false, queued: false, error: LEFT })
    }
    case 'keeps': return keepsAnswer(c, who, out.kept, ids)
    case 'cancelled': return answer({ acquired: false, queued: false, error: CANCELLED })
    case 'timeout': {
      const seen = await acquireSetNow(c, $, who, ids, { ...info, look: true })
      return timeoutAnswer(who, await placeInLine($, look, ids, who), seen.ok ? [] : heldRows(seen.held, look.now), waitedMs)
    }
  }
}
