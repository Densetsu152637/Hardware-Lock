import type { EngineInterface } from 'claude-code'

import type { Layout } from './logic'
import type { Lease, Waiter } from './records'
import { v2Of } from './ledgerguard'
import { scanLeases } from './leasefs'
import { leaseUsage, ledgerUsed } from './ledger'
import { capacityIn } from './capacity'
import { capacitiesFor } from './machine'
import { busiestOf, countedLeases } from './diskuse'
import { judgeLedger } from './queueclaims'
import { busyRule } from './busylive'
import { barredWaiter } from './busygate'
import { boundOf, diskUseOf, probeUnavailable, readSamples } from './sampler'
import { isFresh, liveReading, probeOf, usedIn } from './samples'
import { noteInput } from './owneractive'
import type { Ctx } from './state'

// What status, the pane and the tool show of each resource in lease mode: its holders with their amounts, the ledger's
// use of its capacity, the measured use, whether it is judged on the ledger alone, and an over-use warning.

/** One holder of a resource: the lease and what it holds there. */
export type LeaseHolder = { lease: Lease; amount: number; /** What an admission counts of it now: less than `amount` for an old, idle share of a solid-state disk. */ counted: number }

/** One resource in lease mode, as people see it. */
export type LeaseRow = {
  holders: LeaseHolder[]
  /** What the holders were granted. */
  used: number
  /** What an admission counts of that now. */
  counted: number
  /** Idle shares of it count in full now, because a waiter of a session before 0.4.10 has a claim on it. */
  olderWaits: boolean
  capacity: number
  unit: string
  /** The latest measured use (memory MiB, load units, busy cores), when a sample has it. */
  measured?: number
  /** Disks: the busiest span of the last minutes, busy or throughput share, when it was watched without a gap. */
  busiest?: number
  /** No probe measures it on this machine: admitted on the ledger alone. */
  ledgerOnly: boolean
  /** Measured memory use exceeds what the ledger expects (outside baseline + grants): outside use grew. */
  overuse: boolean
}

/** The lease-mode view of `ids` with `waiters` in line: holders, ledger use, capacity and measurements; empty when the leases cannot be listed. Never throws. */
export async function leaseRows(c: Ctx, $: EngineInterface, l: Layout, ids: readonly string[], waiters: readonly Waiter[]): Promise<Map<string, LeaseRow>> {
  const v = v2Of(l)
  const now = await $.clock.now()
  const scan = await scanLeases(c, $, v, now, false)
  const s = await readSamples($, v)
  noteInput(c, s)
  const caps = await capacitiesFor(c, $, l, ids)
  const active = scan.kind === 'read' ? scan.active.map(e => e.lease) : []
  const freshOf = (id: string): number | undefined => (s && isFresh(s.at, now) ? usedIn(s.derived, id) : undefined)
  const use = s ? diskUseOf(c, s) : {}
  const count = { use, measured: Object.fromEntries(ids.map(id => [id, freshOf(id)])), caps, disks: c.s.disks, now }
  // As it counts for somebody who asks now, behind everybody in line. A waiter the owner's switch bars claims nothing.
  const busy = await busyRule(c, $)
  const live = Object.fromEntries(ids.flatMap(id => {
    const cap = caps[id], r = s && cap && isFresh(s.at, now) ? liveReading(s, id, boundOf(c, id, cap, s.derived.mem[id])) : undefined
    return r ? [[id, r] as const] : []
  }))
  const older = ids.filter(id => probeOf(id) === 'disk').map(id => judgeLedger({
    waiters: busy ? waiters.filter(w => !barredWaiter(busy.sw, w)) : waiters, me: '', ids: [id], now, caps, exempt: [], live, active, count, sampledIds: s?.leaseIds ?? [], ledger: { caps, locked: [] },
  }))
  const inFull = older.flatMap(j => j.inFull), slowOn = older.flatMap(j => j.slowOn)
  const idle = ledgerUsed(countedLeases(active, count), caps, [])
  const counting = new Map(countedLeases(active, { ...count, inFull, slowOn }).map(x => [x.leaseId, x]))
  const none = new Set<string>()
  for (const id of ids) if (probeOf(id) !== undefined && !capacityIn(caps, id).mutex && (await probeUnavailable(c, $, l, id, s))) none.add(id)
  return new Map(ids.map((id): [string, LeaseRow] => {
    const cap = capacityIn(caps, id)
    const holders = active.filter(x => id in x.amounts).map(lease => ({ lease, amount: leaseUsage(lease, caps)[id] ?? 0, counted: leaseUsage(counting.get(lease.leaseId) ?? lease, caps)[id] ?? 0 })).sort((a, b) => b.amount - a.amount)
    const used = holders.reduce((sum, h) => sum + h.amount, 0)
    const counted = holders.reduce((sum, h) => sum + h.counted, 0)
    const measured = freshOf(id)
    const busiest = probeOf(id) === 'disk' ? busiestOf(use, id, now) : undefined
    const baseline = s?.baseline[id]
    const isMem = probeOf(id) === 'ram' || probeOf(id) === 'vram'
    return [id, {
      holders, used, counted, olderWaits: inFull.includes(id) && (idle[id] ?? 0) < counted, ...(busiest !== undefined ? { busiest } : {}), capacity: cap.cap, unit: cap.unit, ...(measured !== undefined ? { measured } : {}),
      ledgerOnly: none.has(id),
      overuse: isMem && measured !== undefined && baseline !== undefined && measured > baseline + used + 1,
    }]
  }))
}

/** A row's use for people: `8/16 core granted`, what counts of it where that is less, measured use, ledger only, and the over-use warning. */
export const useText = (r: LeaseRow): string => [
  `${r.used}/${r.capacity} ${r.unit} granted`,
  r.counted < r.used ? `${r.counted} counted (idle disk shares count at the busiest of the last 3 min, ${Math.round(r.busiest ?? 0)}, plus a margin)` : '',
  r.olderWaits ? 'idle disk shares count in full while a waiter of a session before 0.4.10 is in line' : '',
  r.measured !== undefined ? `measured ${Math.round(r.measured)} ${r.unit}` : '',
  r.ledgerOnly ? 'ledger only (no probe)' : '',
  r.overuse ? 'measured use exceeds the ledger\'s expectation (outside use grew)' : '',
].filter(Boolean).join(' · ')
