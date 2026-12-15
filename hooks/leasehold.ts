import type { EngineInterface } from 'claude-code'

import { HEARTBEAT_MS, TAG, moveArgv, ownerKeyOf } from './logic'
import type { Layout, Who } from './logic'
import { sortIds } from './resources'
import { TOAST_WARN_MS, note, rand, run, toast } from './io'
import { layout } from './lockfs'
import { tick } from './judge'
import { guardIsOurs, releaseGuard, takeGuard, v2Of } from './ledgerguard'
import type { V2 } from './ledgerguard'
import { removeLeaseDir, scanLeases, writeLeaseRecord } from './leasefs'
import { beatBridge, bridgeIdsFor, removeBridge, renewBridge } from './bridge'
import { setStatus } from './panelive'
import { attributeLeases, learnRuns, runsOf } from './profilesio'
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

/** The lease that covers `who` for every one of `ids`: its own pinned tool lease, or its main loop's shared one. */
export const coveringLease = (c: Ctx, who: Who, ids: readonly string[]): LeaseHold | undefined => {
  const covers = (h: LeaseHold) => h.pinned && h.lease.kind === 'tool' && ids.every(id => id in h.lease.amounts)
  const leases = [...c.s.leases.values()]
  return leases.find(h => ownerKeyOf(h.who) === ownerKeyOf(who) && covers(h))
    ?? (who.agentId ? leases.find(h => h.who.sessionId === who.sessionId && h.who.agentId === '' && h.lease.shared && covers(h)) : undefined)
}

/** Stops the lease heartbeat when this session holds no lease. */
export function stopLeaseBeatIfIdle(c: Ctx) {
  if (c.s.leases.size === 0) { c.s.leaseBeat?.cancel(); c.s.leaseBeat = null }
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
    const needed = new Set(scan.active.flatMap(e => bridgeIdsFor(Object.keys(e.lease.amounts))))
    for (const id of bridgeIdsFor(ids)) {
      if (needed.has(id) || !(await guardIsOurs($, v, t))) continue
      if (await removeBridge($, v.base, id)) c.s.bridgeTokens.delete(id)
    }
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

/** Frees a lease on the lock chain. True when it is gone. Rejects when the lock folder cannot be had. */
export function releaseLease(c: Ctx, $: EngineInterface, h: LeaseHold): Promise<boolean> {
  return serial(c, () => releaseLeaseNow(c, $, h))
}

/**
 * Gives up `ids` of a lease (a release that names part of it): the record is rewritten without them, which only frees
 * capacity; a lease left with nothing is released. True when done. Rejects when the lock folder cannot be had.
 */
export function shrinkLease(c: Ctx, $: EngineInterface, h: LeaseHold, ids: readonly string[]): Promise<boolean> {
  return serial(c, async () => {
    const left = Object.fromEntries(Object.entries(h.lease.amounts).filter(([id]) => !ids.includes(id)))
    if (Object.keys(left).length === 0) return releaseLeaseNow(c, $, h)
    const v = v2Of(await layout(c, $))
    const next = { ...h.lease, amounts: left, exclusive: h.lease.exclusive.filter(id => !ids.includes(id)), heartbeatAt: await $.clock.now() }
    if (await writeLeaseRecord($, v, h.name, next) !== 'kept') return false
    h.lease = next
    await tidyBridges(c, $, v, ids)
    return true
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

/** Beats the bridges this session's leases rely on; renews aging ones under the guard. Returns the leases lost with a bridge. */
async function beatBridges(c: Ctx, $: EngineInterface, v: V2): Promise<LeaseHold[]> {
  const ids = [...new Set([...c.s.leases.values()].flatMap(h => bridgeIdsFor(leaseIds(h))))].sort()
  const renew: { id: string; token: string }[] = []
  const lostIds: string[] = []
  for (const id of ids) {
    const b = await beatBridge($, v.base, id, c.s.bridgeTokens.get(id) ?? '', holdersOf(c, id))
    if (b.kind === 'kept') c.s.bridgeTokens.set(id, b.ref.token)
    else if (b.kind === 'renew') renew.push({ id, token: b.token })
    else lostIds.push(id)
  }
  if (renew.length > 0) {
    const t = await takeGuard(c, $, v, (await $.clock.now()) + TIDY_GUARD_MS)
    if (t) {
      try {
        for (const r of renew) {
          const fresh = (await guardIsOurs($, v, t)) ? await renewBridge($, v.base, r.id, r.token, holdersOf(c, r.id)) : null
          if (fresh) c.s.bridgeTokens.set(r.id, fresh.token)
        }
      } finally { await releaseGuard($, v, t) }
    }
  }
  return [...c.s.leases.values()].filter(h => bridgeIdsFor(leaseIds(h)).some(id => lostIds.includes(id)))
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
    const bridgeLost = await beatBridges(c, $, v)
    for (const h of bridgeLost) await removeLeaseDir($, v, h.name, 'lost')
    const lost = [...new Set([...gone, ...bridgeLost])]
    if (lost.length > 0) await lostLeases(c, $, lost)
  } catch { /* the next beat tries again; a lease stale for 2 minutes is reclaimed by others */ }
}

/** Starts the lease heartbeat (every HEARTBEAT_MS, on the lock chain so it cannot undo a conversion), unless it runs or the session ended. */
export function ensureLeaseBeat(c: Ctx, $: EngineInterface) {
  if (!c.s.leaseBeat && !c.s.ended) c.s.leaseBeat = $.clock.every(HEARTBEAT_MS, () => { void serial(c, () => beatLeases(c, $)).catch(() => undefined) })
}

/** The session ends: each lease's directory is renamed away once (no guard, no retry); tombstones and bridges are left to others. Never throws. */
export async function endLeases($: EngineInterface, l: Layout, holds: readonly LeaseHold[]): Promise<void> {
  const v = v2Of(l)
  const now = await $.clock.now()
  await Promise.all(holds.map(h => run($, moveArgv(`${v.leases}/${h.name}`, `${v.root}/stale-end-${now}-${rand()}`, v.isWindows))))
}
