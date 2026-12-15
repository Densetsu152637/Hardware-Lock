import { expect, test } from 'claude-code/testing'

import { fits, largestFit, ledgerUsed, nextBaseline, nextFloor, outsideOf, realizedOf } from './ledger'
import type { Capacity } from './capacity'
import type { Lease } from './records'

// Lease mode, the pure ledger: sums, the fit of a request under both clauses of section 2a, the elastic search and the
// outside baseline. The protocol on disk (guard, commit, reclaim) is tested through the hooks in leases.test.ts.

const CAPS: Record<string, Capacity> = { cpu: { cap: 8, unit: 'core', mutex: false }, ram: { cap: 28_000, unit: 'MiB', total: 32_768, mutex: false } }

test('ledger: pure sums: exclusive leases count as capacity, 0.3 locks as whole, and the elastic search takes the largest fit', () => {
  const lease = (amounts: Record<string, number>, exclusive: string[] = []): Lease => ({
    v: 2, leaseId: 'x', sessionId: 's', agentId: '', hardware: '', reason: '', class: '', amounts, exclusive, kind: 'command',
    reservedUntil: 0, shared: false, acquiredAt: 0, expectedEndAt: 0, heartbeatAt: 0, token: 't',
  })
  expect(ledgerUsed([lease({ cpu: 2 }), lease({ cpu: 1, ram: 100 })], CAPS, [])).toEqual({ cpu: 3, ram: 100 })
  expect(ledgerUsed([lease({ cpu: 1 }, ['cpu'])], CAPS, []).cpu).toBe(8)
  expect(ledgerUsed([], CAPS, ['ram']).ram).toBe(28_000)
  const req = (n: number) => ({ req: { amounts: { cpu: n }, exclusive: [] }, used: { cpu: 3 }, claimed: { cpu: 1 }, caps: CAPS, live: {} })
  expect(fits(req(4)).ok).toBe(true)
  expect(fits(req(5))).toEqual({ ok: false, short: [{ id: 'cpu', reason: 'ledger', need: 5, free: 4 }] })
  expect(fits({ req: { amounts: { cpu: 8 }, exclusive: ['cpu'] }, used: { cpu: 1 }, claimed: {}, caps: CAPS, live: {} })).toMatchObject({ ok: false, short: [{ reason: 'exclusive' }] })
  expect(largestFit(2, 8, j => j <= 5)).toBe(5)
  expect(largestFit(2, 8, () => false)).toBeNull()
})

test('ledger: the live clause counts every active grant in full: late growth and back-to-back admissions cannot overcommit', () => {
  // 32 GiB, outside use 20 GiB (the baseline), margin 3.2 GiB. A holds 8 GiB but uses 2 GiB now.
  const live = { ram: { total: 32_768, used: 20_480 + 2_048, baseline: 20_480, margin: 3_277 } }
  const input = (need: number, used: number) => ({ req: { amounts: { ram: need }, exclusive: [] }, used: { ram: used }, claimed: {}, caps: CAPS, live })
  expect(outsideOf(live.ram, 8_192)).toBe(20_480)
  expect(realizedOf(live.ram, 8_192)).toBe(2_048)
  // B asks 6 GiB: 20 + 8 + 6 + 3.2 > 32: refused, though the reading alone (10 GiB free) would pass.
  expect(fits(input(6_144, 8_192))).toMatchObject({ ok: false, short: [{ id: 'ram', reason: 'live' }] })
  expect(fits(input(512, 8_192)).ok).toBe(true)
  // Back-to-back against one fixed reading: the first grant counts for the second.
  const reading = { ram: { total: 32_768, used: 10_240, baseline: 10_240, margin: 3_277 } }
  const at = (used: number) => fits({ req: { amounts: { ram: 12_000 }, exclusive: [] }, used: { ram: used }, claimed: {}, caps: CAPS, live: reading })
  expect(at(0).ok).toBe(true)
  expect(at(12_000).ok).toBe(false)
  // The baseline rises at once when use beyond the grants exceeds it, and otherwise decays toward it, leases active or not.
  expect(nextBaseline(10_000, 15_000, 2_000)).toBe(13_000)
  expect(nextBaseline(10_000, 4_000, 2_000)).toBe(7_600)
  // Memory: never decays under its idle floor. A load's outside use is the fresh reading beyond the grants alone.
  expect(nextBaseline(10_000, 4_000, 2_000, 9_000)).toBe(9_700)
  expect(nextFloor(9_000, 12_000, 2_000)).toBe(9_000)
  expect(nextFloor(9_000, 14_000, 0)).toBe(10_500)
  // Never above the measured use: outside use that shrank during a lease does not stay in the floor.
  expect(nextFloor(9_000, 4_000, 2_000)).toBe(4_000)
  expect(outsideOf({ total: 24, used: 9, baseline: 18, margin: 0, load: true }, 6)).toBe(3)
  expect(outsideOf({ total: 24, used: 9, baseline: 18, margin: 0 }, 6)).toBe(18)
  expect(nextBaseline(10_000, 5_000, 0)).toBe(8_500)
})
