import type { EngineInterface } from 'claude-code'

import { unknownOwner } from './records'
import type { Owner } from './records'
import { STALE_MS, TICK_GAP_MS, isStale } from './logic'
import type { Layout, Who } from './logic'
import { snapshot } from './lockfs'
import type { Snapshot } from './lockfs'
import { holdKey } from './state'
import type { Ctx, Hold } from './state'

// Judging a lock: whether it may be called stale now (not right after the machine slept), who holds it, and which of
// this session's holds covers an owner.

/**
 * Notes that this session is alive and running. A tick that arrives long after the last one means the machine slept
 * (every heartbeat on it looks old, the holders' own included): no lock is judged stale for STALE_MS after it. A time
 * read before the last tick changes nothing.
 */
export const tick = (c: Ctx, now: number) => {
  if (now <= c.s.lastTick) return
  if (c.s.lastTick > 0 && now - c.s.lastTick > TICK_GAP_MS) c.s.suspectUntil = now + STALE_MS
  c.s.lastTick = now
}

/** Whether a lock or lease may be judged stale now: not for STALE_MS after a gap in this session's own ticks. Every entry point ticks first. */
export const canJudge = (c: Ctx, now: number): boolean => now >= c.s.suspectUntil

/** Whether the lock in `snap` is stale and may be judged so now (not right after this session's timers stopped). */
export const staleNow = (c: Ctx, snap: Snapshot, now: number) => snap.exists && canJudge(c, now) && isStale(snap.owner, snap.mtime, now)

/** The lock as it stands: its holder (an unreadable one included), or null when free (absent or stale). */
export const holderOf = (c: Ctx, snap: Snapshot, now: number): Owner | null => {
  if (!snap.exists || staleNow(c, snap, now)) return null
  return snap.owner ?? unknownOwner(snap.mtime, now)
}

/** Whether `a` and `b` are the same owner: the same session and the same subagent ('' for the main loop). */
export const sameOwner = (a: Who, b: Who): boolean => a.sessionId === b.sessionId && a.agentId === b.agentId

/** Whether `owner` is the hold this process keeps for `who` on `id`: same owner, and the token of that hold. */
export const isMine = (c: Ctx, owner: Owner | null | undefined, who: Who, id: string): boolean => {
  if (!owner || !sameOwner(owner, who)) return false
  const hold = c.s.holds.get(holdKey(who, id))
  return hold !== undefined && owner.token === hold.token
}

/** The hold that covers `who` on `id`: its own, or the main loop's when that was taken with shareWithSubagents. */
export const coveringHold = (c: Ctx, who: Who, id: string): Hold | undefined => {
  const own = c.s.holds.get(holdKey(who, id))
  if (own) return own
  if (who.agentId) {
    const main = c.s.holds.get(holdKey({ sessionId: who.sessionId, agentId: '' }, id))
    if (main?.shared) return main
  }
  return undefined
}

/** The 0.1.x single lock, while a session of that version holds it with a fresh heartbeat: it stands for every resource. Never written. */
export async function legacyHolder(c: Ctx, $: EngineInterface, l: Layout): Promise<Owner | null> {
  const snap = await snapshot($, l)
  return holderOf(c, snap, await $.clock.now())
}
