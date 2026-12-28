import type { EngineInterface } from 'claude-code'

import { HEARTBEAT_MS, TAG, holderText, moveArgv, ownerKeyOf, safeId } from './logic'
import type { Layout, Who } from './logic'
import { sortIds } from './resources'
import { TOAST_WARN_MS, note, rand, run, toast } from './io'
import { layout } from './lockfs'
import { tick } from './judge'
import { guardIsOurs, releaseGuard, takeGuard, v2Of } from './ledgerguard'
import type { V2 } from './ledgerguard'
import { removeLeaseDir, scanLeases, writeLeaseRecord } from './leasefs'
import { beatBridge, bridgeIdsFor, ensureBridge, isBridge, renewBridge, sweepBridges } from './bridge'
import type { Owner } from './records'
import { setStatus } from './panelive'
import { attributeLeases, learnRuns, runsOf } from './profilesio'
import { SAMPLE_EVERY_MS } from './sampler'
import type { Run } from './profiles'
import { serial } from './state'
import type { Ctx, LeaseHold } from './state'

// This session's leases in lease mode: which lease covers a command, the commands using each, their heartbeat (the
// record and the bridges it relies on), and releasing them (the record at once, the bridges inside the guard).

/** How long a release or a heartbeat waits for the guard to tidy or renew bridges; without it they stay to the next. */
const TIDY_GUARD_MS = 1_500

/** The resource ids a lease holds. */
export const leaseIds = (h: LeaseHold): string[] => sortIds(Object.keys(h.lease.amounts))

/** The text a bridge names for 0.3 sessions: who holds leases on it. */
export const holdersOf = (c: Ctx, id: string): string => {
  const on = [...c.s.leases.values()].filter(h => bridgeIdsFor(leaseIds(h)).includes(id))
  return on.map(h => `session ${h.who.sessionId}${h.who.agentId ? ` (agent ${h.who.agentId})` : ''}: ${h.lease.hardware}`).join('; ')
}

/** The pinned tool leases of `who`'s own (a main loop's are not its subagents'). */
export const toolLeasesOf = (c: Ctx, who: Who): LeaseHold[] =>
  [...c.s.leases.values()].filter(h => h.pinned && h.lease.kind === 'tool' && ownerKeyOf(h.who) === ownerKeyOf(who))

/** The leases of `who`'s own that end only when it releases them: its tool leases, and those its background jobs keep. */
export const keptLeasesOf = (c: Ctx, who: Who): LeaseHold[] =>
  [...c.s.leases.values()].filter(h => h.pinned && h.lease.kind !== 'reservation' && ownerKeyOf(h.who) === ownerKeyOf(who))

/** Whether a lease holds every one of `ids`. Pure. */
export const holdsAll = (h: LeaseHold, ids: readonly string[]): boolean => ids.every(id => id in h.lease.amounts)

/** The lease that covers `who` for every one of `ids`: its own pinned tool lease, or its main loop's shared one. */
export const coveringLease = (c: Ctx, who: Who, ids: readonly string[]): LeaseHold | undefined => {
  const own = toolLeasesOf(c, who).find(h => holdsAll(h, ids))
  return own ?? (who.agentId ? toolLeasesOf(c, { ...who, agentId: '' }).find(h => h.lease.shared && holdsAll(h, ids)) : undefined)
}

/** Stops the lease heartbeat when this session holds no lease. */
export function stopLeaseBeatIfIdle(c: Ctx) {
  if (c.s.leases.size === 0) { c.s.leaseBeat?.cancel(); c.s.leaseBeat = null; c.s.learnBeat?.cancel(); c.s.learnBeat = null }
}

/** Forgets leases this session lost (reclaimed, or a 0.3 session took a resource), and tells the model. */
async function lostLeases(c: Ctx, $: EngineInterface, holds: readonly LeaseHold[]) {
  for (const h of holds) c.s.leases.delete(h.lease.leaseId)
  stopLeaseBeatIfIdle(c)
  setStatus(c, $)
  const names = sortIds(holds.flatMap(leaseIds)).join(', ')
  toast($, `Hardware lease lost (${names}): it was reclaimed or a 0.3 session took the resource. Acquire it again before the heavy run (Hardware Lock).`, TOAST_WARN_MS)
  await note($, `${TAG} This session no longer holds its lease on ${names} (it was reclaimed, or a Hardware Lock 0.3 session took the resource). If a heavy hardware run is still ahead, acquire it again with hardware_lock before running; a run already started is not stopped by the mod.`)
}

/**
 * Removes the bridges of `ids` that no active lease relies on any more, inside the guard (best effort: without the guard
 * in time they stay, to be adopted by the next admission or to go stale for 0.3 sessions). The guard token is checked
 * right before each removal. Never throws.
 */
export async function tidyBridges(c: Ctx, $: EngineInterface, v: V2, ids: readonly string[], runs: readonly Run[] = []): Promise<void> {
  if (ids.length === 0 && runs.length === 0) return
  const t = await takeGuard(c, $, v, (await $.clock.now()) + TIDY_GUARD_MS)
  if (!t) return
  try {
    // A released lease's runs update the shared profiles here, under the guard; without the guard they are dropped.
    if (runs.length > 0 && (await guardIsOurs($, v, t))) await learnRuns($, v, runs)
    const scan = await scanLeases(c, $, v, await $.clock.now(), true)
    if (scan.kind === 'failed' || scan.busy) return
    // Every bridge no active lease needs goes, not only `ids`'s: an expired or abandoned lease leaves its bridges behind.
    const needed = new Set(scan.active.flatMap(e => bridgeIdsFor(Object.keys(e.lease.amounts)).map(safeId)))
    for (const id of await sweepBridges($, v.base, needed, () => guardIsOurs($, v, t))) c.s.bridgeTokens.delete(id)
  } finally {
    await releaseGuard($, v, t)
  }
}

/** Frees a lease now: forgotten, its directory renamed away (no guard: this only frees capacity), then its bridges tidied. */
async function releaseLeaseNow(c: Ctx, $: EngineInterface, h: LeaseHold): Promise<boolean> {
  if (c.s.leases.get(h.lease.leaseId) !== h) return true
  const runs = runsOf(c, h)
  c.s.leases.delete(h.lease.leaseId)
  stopLeaseBeatIfIdle(c)
  const v = v2Of(await layout(c, $))
  if (!(await removeLeaseDir($, v, h.name, 'release'))) {
    if (!c.s.ended) { c.s.leases.set(h.lease.leaseId, h); ensureLeaseBeat(c, $) }
    return false
  }
  await tidyBridges(c, $, v, leaseIds(h), runs)
  return true
}

/**
 * Gives back a lease its caller never came to know, on the chain already: one a command uses goes with that command, and
 * one that cannot be removed now becomes a reservation that has expired, so the heartbeat removes it. Never throws.
 */
export async function dropLeaseNow(c: Ctx, $: EngineInterface, h: LeaseHold): Promise<void> {
  if (h.refs > 0) { h.pinned = false; return }
  await releaseLeaseNow(c, $, h).catch(() => false)
  if (c.s.leases.get(h.lease.leaseId) === h) h.lease = { ...h.lease, kind: 'reservation', reservedUntil: 0 }
}

/** As {@link dropLeaseNow}, on the lock chain. */
export function dropLease(c: Ctx, $: EngineInterface, h: LeaseHold): Promise<void> {
  return serial(c, () => dropLeaseNow(c, $, h))
}

/** Gives a reservation back, on the lock chain, unless its owner has used it meanwhile. */
export function dropReservation(c: Ctx, $: EngineInterface, h: LeaseHold): Promise<void> {
  return serial(c, async () => { if (h.lease.kind === 'reservation' && h.refs === 0) await dropLeaseNow(c, $, h) })
}

/** Frees a lease on the lock chain. True when it is gone. Rejects when the lock folder cannot be had. */
export function releaseLease(c: Ctx, $: EngineInterface, h: LeaseHold): Promise<boolean> {
  return serial(c, () => releaseLeaseNow(c, $, h))
}

/** What came of giving up a lease or a part of it: `deferred` goes when the running command ends, `in-use` stays until it is released again after that, `failed` could not be written. */
export type GivenUp = 'released' | 'deferred' | 'in-use' | 'failed'

/**
 * Gives up `ids` of a lease on purpose, on the lock chain: the record is rewritten without them, which only frees
 * capacity; a lease left with nothing is released. While a command runs in it nothing is freed: a whole lease is unpinned
 * and goes with its last command, a part stays. Rejects when the lock folder cannot be had.
 */
export function giveUp(c: Ctx, $: EngineInterface, h: LeaseHold, ids: readonly string[]): Promise<GivenUp> {
  return serial(c, async () => {
    const left = Object.fromEntries(Object.entries(h.lease.amounts).filter(([id]) => !ids.includes(id)))
    const whole = Object.keys(left).length === 0
    // Read on the chain: a command that starts takes its place in the lease there.
    if (h.refs > 0) {
      if (whole) h.pinned = false
      return whole ? 'deferred' : 'in-use'
    }
    if (whole) return (await releaseLeaseNow(c, $, h)) ? 'released' : 'failed'
    const v = v2Of(await layout(c, $))
    const next = { ...h.lease, amounts: left, exclusive: h.lease.exclusive.filter(id => !ids.includes(id)), heartbeatAt: await $.clock.now() }
    if (await writeLeaseRecord($, v, h.name, next) !== 'kept') return 'failed'
    h.lease = next
    await tidyBridges(c, $, v, ids)
    return 'released'
  })
}

/** Refreshes each lease's record; returns the ones whose directory is gone. */
async function beatRecords(c: Ctx, $: EngineInterface, v: V2, now: number): Promise<LeaseHold[]> {
  const gone: LeaseHold[] = []
  for (const h of [...c.s.leases.values()]) {
    const next = { ...h.lease, heartbeatAt: now }
    const out = await writeLeaseRecord($, v, h.name, next)
    if (c.s.leases.get(h.lease.leaseId) !== h) continue
    if (out === 'kept') h.lease = next
    else if (out === 'lost') gone.push(h)
  }
  return gone
}

/** Renews and restores bridges under the guard (best effort: without it in time they wait for the next beat). Returns the ids a 0.3 owner holds now. */
async function fixBridges(c: Ctx, $: EngineInterface, v: V2, renew: readonly { id: string; token: string }[], restore: readonly string[]): Promise<{ id: string; holder: Owner }[]> {
  if (renew.length === 0 && restore.length === 0) return []
  const t = await takeGuard(c, $, v, (await $.clock.now()) + TIDY_GUARD_MS)
  if (!t) return []
  const taken: { id: string; holder: Owner }[] = []
  try {
    for (const r of renew) {
      const fresh = (await guardIsOurs($, v, t)) ? await renewBridge($, v.base, r.id, r.token, holdersOf(c, r.id)) : null
      if (fresh) { c.s.bridgeTokens.set(r.id, fresh.token); c.s.overlaps.delete(r.id) }
    }
    for (const id of restore) {
      if (!(await guardIsOurs($, v, t))) break
      const step = await ensureBridge(c, $, v.base, id, holdersOf(c, id), true)
      if (step.ok) { c.s.bridgeTokens.set(id, step.ref.token); c.s.overlaps.delete(id) }
      else if (step.holder && !isBridge(step.holder)) taken.push({ id, holder: step.holder })
    }
  } finally { await releaseGuard($, v, t) }
  return taken
}

/** Tells the model once per resource that a 0.3 session holds it while this session's lease on it still runs (and is still counted). */
async function reportOverlaps(c: Ctx, $: EngineInterface, taken: readonly { id: string; holder: Owner }[]) {
  const now = await $.clock.now()
  const fresh = taken.filter(x => !c.s.overlaps.has(x.id))
  for (const x of taken) c.s.overlaps.set(x.id, holderText(x.holder, now))
  if (fresh.length === 0) return
  const names = sortIds(fresh.map(x => x.id)).join(', ')
  toast($, `Hardware Lock: a 0.3 session took ${names} while your lease runs; the jobs overlap (Hardware Lock).`, TOAST_WARN_MS)
  await note($, `${TAG} A Hardware Lock 0.3 session took ${names} (its bridge was lost) while this session's lease on it is still running; the lease stays counted, and the two jobs overlap until one ends (one of the races that remain). Nothing of the 0.3 session's was removed.`)
}

/** Beats the bridges this session's leases rely on: refreshes young ones, renews aging ones and restores late ones under the guard, and reports 0.3 owners. Leases are never dropped here. */
async function beatBridges(c: Ctx, $: EngineInterface, v: V2): Promise<void> {
  const ids = [...new Set([...c.s.leases.values()].flatMap(h => bridgeIdsFor(leaseIds(h))))].sort()
  const renew: { id: string; token: string }[] = []
  const restore: string[] = []
  const taken: { id: string; holder: Owner }[] = []
  for (const id of ids) {
    const b = await beatBridge($, v.base, id, c.s.bridgeTokens.get(id) ?? '', holdersOf(c, id))
    if (b.kind === 'kept') { c.s.bridgeTokens.set(id, b.ref.token); c.s.overlaps.delete(id) }
    else if (b.kind === 'renew') renew.push({ id, token: b.token })
    else if (b.kind === 'restore') restore.push(b.id)
    else taken.push({ id: b.id, holder: b.holder })
  }
  const late = await fixBridges(c, $, v, renew, restore)
  await reportOverlaps(c, $, [...taken, ...late])
}

/** One lease heartbeat: records, then bridges; lost leases are forgotten (their directories released) and reported. */
async function beatLeases(c: Ctx, $: EngineInterface) {
  if (c.s.ended || c.s.leases.size === 0) return
  try {
    const now = await $.clock.now()
    tick(c, now)
    const v = v2Of(await layout(c, $))
    // A reservation nobody used by its time is released.
    for (const h of [...c.s.leases.values()].filter(x => x.lease.kind === 'reservation' && x.refs === 0 && now > x.lease.reservedUntil)) await releaseLeaseNow(c, $, h)
    await attributeLeases(c, $, v)
    const gone = await beatRecords(c, $, v, now)
    await beatBridges(c, $, v)
    if (gone.length > 0) await lostLeases(c, $, gone)
  } catch { /* the next beat tries again; a lease stale for 2 minutes is reclaimed by others */ }
}

/**
 * One learning tick: attributes the newest machine sample to this session's leases. Samples come every SAMPLE_EVERY_MS;
 * learning only at the 30 s heartbeat saw about one in four, and a RAM run learns its peak, which falls between them.
 */
async function learnTick(c: Ctx, $: EngineInterface) {
  if (c.s.ended || c.s.leases.size === 0 || !c.cfg.learn) return
  try { await attributeLeases(c, $, v2Of(await layout(c, $))) } catch { /* the next tick tries again */ }
}

/**
 * Starts the lease heartbeat (every HEARTBEAT_MS) and the learning tick (every SAMPLE_EVERY_MS), both on the lock chain
 * so they cannot undo a conversion or race a release, unless they run or the session ended.
 */
export function ensureLeaseBeat(c: Ctx, $: EngineInterface) {
  if (c.s.ended) return
  if (!c.s.leaseBeat) c.s.leaseBeat = $.clock.every(HEARTBEAT_MS, () => { void serial(c, () => beatLeases(c, $)).catch(() => undefined) })
  if (!c.s.learnBeat) c.s.learnBeat = $.clock.every(SAMPLE_EVERY_MS, () => { void serial(c, () => learnTick(c, $)).catch(() => undefined) })
}

/** The session ends: each lease's directory is renamed away once (no guard, no retry); tombstones and bridges are left to others. Never throws. */
export async function endLeases($: EngineInterface, l: Layout, holds: readonly LeaseHold[]): Promise<void> {
  const v = v2Of(l)
  const now = await $.clock.now()
  await Promise.all(holds.map(h => run($, moveArgv(`${v.leases}/${h.name}`, `${v.root}/stale-end-${now}-${rand()}`, v.isWindows))))
}
