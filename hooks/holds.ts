import type { EngineInterface } from 'claude-code'

import type { Owner } from './records'
import { HEARTBEAT_MS, RENAME_RETRY_MS, TAG } from './logic'
import type { Layout, Who } from './logic'
import { sortIds } from './resources'
import { TOAST_WARN_MS, note, pause, toast } from './io'
import { freeOwnLock, layout, placeOwner, readOwner, readOwnerSettled, resLayout } from './lockfs'
import type { OwnerRead } from './lockfs'
import { coveringHold, isMine, tick } from './judge'
import { setStatus } from './panelive'
import { holdKey, serial } from './state'
import type { Ctx, Hold } from './state'

// The holds this session keeps: their heartbeat, when one is lost, the release policy, and counting the commands using them.

/** Stops the heartbeat when this session holds nothing. */
export function stopHeartbeatIfIdle(c: Ctx) {
  if (c.s.holds.size === 0) { c.s.heartbeat?.cancel(); c.s.heartbeat = null }
}

/** The locks this session believed it held are gone or another's: forget them, and tell the model. */
async function lost(c: Ctx, $: EngineInterface, holds: Hold[]) {
  for (const h of holds) c.s.holds.delete(holdKey(h.who, h.id))
  stopHeartbeatIfIdle(c)
  setStatus(c, $)
  const names = sortIds(holds.map(h => h.id)).join(', ')
  toast($, `Hardware lock lost (${names}): it was cleared or taken over. Acquire it again before the heavy run (Hardware Lock).`, TOAST_WARN_MS)
  await note($, `${TAG} This session no longer holds the hardware lock for ${names} (it was cleared or taken over). If a heavy hardware run is still ahead, acquire it again with hardware_lock before running; a run already started is not stopped by the mod.`)
}

/** Where a hold stands on disk: still ours (with its record), lost (gone or another's), or not known now (unreadable). */
type HoldState = { kind: 'mine'; owner: Owner } | { kind: 'lost' } | { kind: 'unknown' }

/** Reads a hold's record; one that looks gone or another's is read once more, as a rename in flight can hide it for a moment. */
async function holdState(c: Ctx, $: EngineInterface, rl: Layout, h: Hold): Promise<HoldState> {
  const judge = (read: OwnerRead): HoldState | null =>
    read.kind === 'owner' && isMine(c, read.owner, h.who, h.id) ? { kind: 'mine', owner: read.owner } : read.kind === 'unreadable' ? { kind: 'unknown' } : null
  const first = judge(await readOwnerSettled($, rl.owner))
  if (first) return first
  await pause($, RENAME_RETRY_MS)
  return judge(await readOwnerSettled($, rl.owner)) ?? { kind: 'lost' }
}

/** Refreshes one hold's heartbeat in its record. 'lost' when the record is gone or another's; a hold released meanwhile, or unreadable now, is left to the next beat. */
async function refreshRecord(c: Ctx, $: EngineInterface, l: Layout, h: Hold): Promise<'lost' | 'kept'> {
  const key = holdKey(h.who, h.id)
  const rl = resLayout(l, h.id)
  const state = await holdState(c, $, rl, h)
  if (c.s.holds.get(key) !== h || state.kind === 'unknown') return 'kept'
  if (state.kind === 'lost') return 'lost'
  const ok = await placeOwner($, rl, { ...state.owner, heartbeatAt: await $.clock.now() },
    async () => c.s.holds.get(key) === h && isMine(c, await readOwner($, rl.owner), h.who, h.id))
  return !ok && c.s.holds.get(key) === h && (await holdState(c, $, rl, h)).kind === 'lost' ? 'lost' : 'kept'
}

async function beat(c: Ctx, $: EngineInterface) {
  if (c.s.ended) return
  try {
    const at = await $.clock.now()
    tick(c, at)
    const l = await layout(c, $)
    const gone: Hold[] = []
    const expired: Hold[] = []
    const idle: Hold[] = []
    // One hold at a time, each judged at its turn: a command may take a hold up while an earlier one is being read.
    for (const h of [...c.s.holds.values()]) {
      if (h.refs === 0 && h.reservedUntil > 0 && at > h.reservedUntil) { expired.push(h); continue }
      // An automatic hold no command uses: its release failed earlier. Kept alive, and released again below.
      if (h.refs === 0 && !h.pinned && h.reservedUntil === 0) idle.push(h)
      if (await refreshRecord(c, $, l, h) === 'lost') gone.push(h)
    }
    if (gone.length > 0) await lost(c, $, gone)
    for (const h of expired) await releaseHold(c, $, h, { kind: 'expired', at })
    for (const h of idle) await releaseHold(c, $, h, { kind: 'idle' })
  } catch { /* the next beat tries again; a lock stale for 2 minutes is taken over by others */ }
}

/** Starts the heartbeat (every HEARTBEAT_MS: refreshes each hold's record, notices lost ones, frees expired and idle ones), unless it runs or the session ended. */
export function ensureHeartbeat(c: Ctx, $: EngineInterface) {
  if (!c.s.heartbeat && !c.s.ended) c.s.heartbeat = $.clock.every(HEARTBEAT_MS, () => { void beat(c, $) })
}

/** Why a hold is being freed, which decides what happens when a command still uses it. */
export type ReleasePolicy =
  /** An automatic hold after its last command: kept when a command uses it again or it was pinned meanwhile. */
  | { kind: 'idle' }
  /** Freed with the tool or the pane: one a command uses is unpinned, and goes when that command ends. */
  | { kind: 'on-purpose' }
  /** A reservation nobody used by its time. */
  | { kind: 'expired'; at: number }
  /** Its owner ended (a subagent): freed whatever it left running. */
  | { kind: 'owner-gone' }
  /** A reservation whose owner left the queue or ended before it was told: freed unless a command uses it. */
  | { kind: 'cancelled' }

/** What a release did: freed it, unpinned it until its command ends, kept it (the policy no longer allows it), or could not confirm it. */
export type ReleaseOutcome = 'released' | 'deferred' | 'kept' | 'failed'

const decide = (h: Hold, policy: ReleasePolicy): 'release' | 'defer' | 'keep' => {
  switch (policy.kind) {
    case 'idle': return h.refs === 0 && !h.pinned ? 'release' : 'keep'
    case 'on-purpose': return h.refs === 0 ? 'release' : 'defer'
    case 'expired': return h.refs === 0 && h.reservedUntil > 0 && policy.at > h.reservedUntil ? 'release' : 'keep'
    case 'owner-gone': return 'release'
    case 'cancelled': return h.refs === 0 && h.reservedUntil > 0 ? 'release' : 'keep'
  }
}

/**
 * Frees one hold, if `policy` still allows it now (checked on the chain, so a command that took it up meanwhile keeps it).
 * It is forgotten first (a heartbeat in flight then abandons its write), then the lock directory is renamed away if the
 * record is still its own. A release that cannot be confirmed keeps the hold, so the heartbeat goes on and it is tried again.
 */
async function releaseHoldNow(c: Ctx, $: EngineInterface, h: Hold, policy: ReleasePolicy): Promise<ReleaseOutcome> {
  const l = await layout(c, $)
  const key = holdKey(h.who, h.id)
  if (c.s.holds.get(key) !== h) return 'released' // freed or lost already: not this session's any more
  switch (decide(h, policy)) {
    case 'keep': return 'kept'
    case 'defer': h.pinned = false; h.reservedUntil = 0; return 'deferred'
    case 'release': break
  }
  c.s.holds.delete(key)
  stopHeartbeatIfIdle(c)
  if (await freeOwnLock($, l, h.id, h.token)) return 'released'
  if (!c.s.holds.has(key) && !c.s.ended) { c.s.holds.set(key, h); ensureHeartbeat(c, $) }
  return 'failed'
}

/** Frees one hold on the lock chain, as releaseHoldNow. Rejects when the lock folder cannot be had. */
export function releaseHold(c: Ctx, $: EngineInterface, h: Hold, policy: ReleasePolicy): Promise<ReleaseOutcome> {
  return serial(c, () => releaseHoldNow(c, $, h, policy))
}

/** What the poll has reserved for `who` and nobody used yet (mutex mode). */
export const reservedHolds = (c: Ctx, who: Who): Hold[] =>
  [...c.s.holds.values()].filter(h => h.reservedUntil > 0 && h.refs === 0 && h.who.sessionId === who.sessionId && h.who.agentId === who.agentId)

/**
 * Gives back a hold its caller never came to know, on the chain already: one a command uses goes with that command, and
 * one that cannot be freed now is left unpinned, so the heartbeat frees it. Never throws.
 */
export async function dropHoldNow(c: Ctx, $: EngineInterface, h: Hold): Promise<void> {
  const outcome = await releaseHoldNow(c, $, h, { kind: 'on-purpose' }).catch(() => 'failed' as const)
  if (outcome === 'failed') { h.pinned = false; h.reservedUntil = 0 }
}

/** As {@link dropHoldNow}, on the lock chain. */
export function dropHold(c: Ctx, $: EngineInterface, h: Hold): Promise<void> {
  return serial(c, () => dropHoldNow(c, $, h))
}

/** Gives back holds a caller no longer wants (its wait was given up): each only if nothing else uses it or pinned it. */
export function giveBack(c: Ctx, $: EngineInterface, who: Who, ids: readonly string[]) {
  for (const id of ids) {
    const h = c.s.holds.get(holdKey(who, id))
    if (h) void releaseHold(c, $, h, { kind: 'idle' }).catch(() => undefined)
  }
}

/** One hold a command uses, and whether it is to be pinned once the command has run (a background job keeps it). */
export type Claim = { hold: Hold; pinAfter: boolean }

/** How a command runs: to its end inside the hook, or detached in the background, keeping its locks after the hook. */
export type RunKind = 'foreground' | 'background'

/** Whether a command that held claims started: it ran, or it was refused, failed or threw first. */
export type RunOutcome = 'ran' | 'not-run'

/**
 * Counts the command on each hold it uses (null, counting nothing, when one is missing). A reservation made for this
 * owner is used now: it is no longer one. Mutates the shared holds on purpose, and is synchronous: call it where no
 * release can interleave.
 */
export const claimHolds = (c: Ctx, who: Who, ids: readonly string[], run: RunKind): Claim[] | null => {
  const holds = ids.map(id => coveringHold(c, who, id))
  if (holds.some(h => h === undefined)) return null
  return holds.filter((h): h is Hold => h !== undefined).map(h => {
    h.refs++
    const own = h.who.agentId === who.agentId
    if (own && h.reservedUntil > 0) { h.reservedUntil = 0; h.pinned = false }
    return { hold: h, pinAfter: run === 'background' && own && !h.pinned }
  })
}

/**
 * The command ended: its count is taken off each hold (pinned first when it ran as a background job), and a hold nobody
 * uses is freed. The counts drop before anything is awaited. Returns the frees started, each rejecting as releaseHold.
 */
export function unclaim(c: Ctx, $: EngineInterface, claims: readonly Claim[], outcome: RunOutcome): Promise<unknown>[] {
  // One pass in order: each hold's count drops, and its free starts, before the next claim is looked at.
  const frees: Promise<unknown>[] = []
  for (const claim of claims) {
    if (outcome === 'ran' && claim.pinAfter) claim.hold.pinned = true
    claim.hold.refs = Math.max(claim.hold.refs - 1, 0)
    if (claim.hold.refs === 0 && !claim.hold.pinned && c.s.holds.get(holdKey(claim.hold.who, claim.hold.id)) === claim.hold) frees.push(releaseHold(c, $, claim.hold, { kind: 'idle' }))
  }
  return frees
}
