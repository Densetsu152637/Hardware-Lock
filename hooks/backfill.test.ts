import { expect, test } from 'claude-code/testing'

import { MIN, SID, lock, rig, shell } from './harness'
import type { World } from './harness'
import { LEASES, leaseAs, leasesOn, machineIs } from './leaserig'
import { AGING_MS } from './logic'
import { claimsOf } from './queueclaims'
import type { Waiter } from './records'
import type { Capacity } from './capacity'

// 0.4.5: backfill. A waiter at the head that cannot be admitted (measured outside load refuses it, or it is not worth
// reserving for) no longer holds back the smaller requests behind it that fit now; an aged head still reserves its
// demand when the leases that drain can make room for it, so it is not starved; a lease holder's own waiter never
// claims. The policy is written at the top of queueclaims.ts and in the README.

/** Another session waiting for `amounts`, registered `waitedMs` ago, its heartbeat fresh. */
const waiterAs = (w: World, sessionId: string, amounts: Record<string, number>, waitedMs: number, agentId = ''): void => {
  const now = w.clock.now()
  w.dirs.set(w.waiters, now)
  w.files.set(`${w.waiters}/${agentId ? `${sessionId}_${agentId}` : sessionId}.json`, JSON.stringify({
    sessionId, agentId, resources: Object.keys(amounts), amounts, hardware: 'big build', reason: 'other', registeredAt: now - waitedMs, heartbeatAt: now,
  }))
}

/** Asks for `amounts` as agent `waiter`, after `advanceMs` so the reading is fresh. */
async function ask($: Parameters<typeof lock>[0], w: World, amounts: Record<string, number>, advanceMs = 11_000): Promise<Record<string, any>> {
  await w.clock.advance(advanceMs)
  const p = lock($, { action: 'acquire', amounts, reason: 'small', agentId: 'small' })
  await w.clock.advance(3_000)
  return p
}

// 24 cores; the owner's game keeps 18 busy (75 %): 6 free. A 8-core build does not fit, a 4-core one does.
const GAME = 75

test('backfill: a small request behind a head that outside load refuses is admitted now', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 8_192, GAME)
  waiterAs(w, 'big', { cpu: 8 }, 30_000)
  expect((await ask($, w, { cpu: 4 })).acquired).toBe(true)
  expect(leasesOn(w)).toHaveLength(1)
})

test('backfill: an aged head that outside load alone refuses reserves nothing either', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 8_192, GAME)
  waiterAs(w, 'big', { cpu: 8 }, AGING_MS + 2 * MIN)
  expect((await ask($, w, { cpu: 4 })).acquired).toBe(true)
})

test('starvation: an aged head that the leases hold back reserves its demand, so backfill stops at T', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 8_192, 2)
  const cargo = leaseAs(w, 'cargo', { cpu: 6 })
  const beat = () => { leaseAs(w, 'cargo', { cpu: 6 }, { name: cargo }) }
  // Younger than T: the 20-core head cannot run beside cargo, and a 6-core request is backfilled past it.
  waiterAs(w, SID, { cpu: 20 }, 60_000, 'big')
  expect((await ask($, w, { cpu: 6 })).acquired).toBe(true)
  await lock($, { action: 'release', agentId: 'small' })
  // Older than T: the head claims 20, and the same request now waits behind it.
  beat()
  waiterAs(w, SID, { cpu: 20 }, AGING_MS + MIN, 'big')
  const held = await ask($, w, { cpu: 6 })
  expect(held.acquired).toBe(false)
  expect(leasesOn(w)).toHaveLength(1)
  // The leases drain: the head is not overtaken and runs as soon as it asks.
  w.files.delete(`${w.root}/v2/leases/${cargo}/lease.json`)
  await w.clock.advance(11_000)
  const p = lock($, { action: 'acquire', amounts: { cpu: 20 }, reason: 'big', agentId: 'big' })
  await w.clock.advance(3_000)
  expect((await p).acquired).toBe(true)
})

test('self-blocking: an aged waiter whose owner holds a lease claims nothing', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 8_192, 2)
  leaseAs(w, 'cargo', { cpu: 6 })
  // cargo queues a second, 20-core request of its own, long ago: it may be waiting for its own lease.
  waiterAs(w, 'cargo', { cpu: 20 }, AGING_MS + MIN)
  expect((await ask($, w, { cpu: 6 })).acquired).toBe(true)
})

test('self-blocking: an owner holding an unrelated lease still has its aged head reserved for', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 8_192, 2)
  leaseAs(w, 'cargo', { cpu: 6 })
  leaseAs(w, 'root', { cpu: 1 })
  // root holds 1 core and has waited long for 20: 1 + 20 fits once cargo drains, so a reservation helps it.
  waiterAs(w, 'root', { cpu: 20 }, AGING_MS + MIN)
  expect((await ask($, w, { cpu: 6 })).acquired).toBe(false)
})

test('backfill: a head refused on a resource the asker does not use claims nothing', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  // 40 of 64 GiB used outside: the head's 30 GiB of RAM is refused by the live clause, its 22 cores fit.
  machineIs(w, 24, 65_536, 40_000, 2)
  waiterAs(w, 'big', { cpu: 22, ram: 30_000 }, 30_000)
  expect((await ask($, w, { cpu: 4 })).acquired).toBe(true)
})

test('all or none: a request one of whose resources does not fit takes nothing', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 8_192, 2)
  waiterAs(w, 'big', { cpu: 20 }, 30_000)
  const got = await ask($, w, { cpu: 2, ram: 80_000 })
  expect(got.acquired).toBe(false)
  expect(leasesOn(w)).toHaveLength(0)
})

test('exclusive and device: another holder keeps them, backfill or not', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 8_192, 2)
  leaseAs(w, 'flash', { device: 1 })
  waiterAs(w, 'big', { cpu: 20 }, 30_000)
  expect((await ask($, w, { device: 1 })).acquired).toBe(false)
  expect((await ask($, w, { cpu: 2 })).acquired).toBe(true)
})

// ---- claimsOf, pure ----------------------------------------------------------------------------------------------

const CAPS: Record<string, Capacity> = { cpu: { cap: 24, unit: 'core', mutex: false } }
const NOW = 10_000_000
const head = (amounts: Record<string, number | 'all'>, waitedMs: number, sessionId = 'big'): Waiter =>
  ({ sessionId, agentId: '', resources: Object.keys(amounts), amounts, hardware: 'h', reason: 'r', registeredAt: NOW - waitedMs, heartbeatAt: NOW }) as Waiter
const input = (waiters: Waiter[], used: Record<string, number>, extra: Partial<Parameters<typeof claimsOf>[0]> = {}) =>
  ({ waiters, me: 'me', ids: ['cpu'], now: NOW, used, caps: CAPS, exempt: [], ...extra })
const live = (outside: number) => ({ cpu: { total: 24, used: outside, baseline: 0, margin: 0, load: true } })

test('claims: a head the ledger fits but the reading refuses claims nothing; with no readings it claims as before', () => {
  const w = [head({ cpu: 8 }, 1_000)]
  expect(claimsOf(input(w, {}, { live: live(18) })).claimed).toEqual({})
  expect(claimsOf(input(w, {})).claimed).toEqual({ cpu: 8 })
  expect(claimsOf(input(w, {}, { live: live(2) })).claimed).toEqual({ cpu: 8 })
})

test('claims: an aged head claims only while leases are what hold it back', () => {
  const aged = [head({ cpu: 20 }, AGING_MS + 1)]
  const young = [head({ cpu: 20 }, AGING_MS - 1)]
  expect(claimsOf(input(aged, { cpu: 6 }, { live: live(0), sampled: { cpu: 6 } })).claimed).toEqual({ cpu: 20 })
  expect(claimsOf(input(young, { cpu: 6 }, { live: live(0), sampled: { cpu: 6 } })).claimed).toEqual({})
  // 4 cores outside plus 20 asked fits an empty ledger exactly; 5 outside does not.
  expect(claimsOf(input(aged, { cpu: 6 }, { live: live(10), sampled: { cpu: 6 } })).claimed).toEqual({ cpu: 20 })
  expect(claimsOf(input(aged, { cpu: 6 }, { live: live(11), sampled: { cpu: 6 } })).claimed).toEqual({})
})

test('claims: an exclusive head still claims the whole resource once aged, and a lease holder\'s aged waiter does not', () => {
  const excl = [head({ cpu: 'all' }, AGING_MS + 1)]
  expect(claimsOf(input(excl, { cpu: 2 })).claimed).toEqual({ cpu: 24 })
  const lease = (sessionId: string, cpu: number, extra: Record<string, unknown> = {}) => ({ sessionId, agentId: '', amounts: { cpu }, exclusive: [], shared: false, ...extra }) as never
  // The owner's own 2 cores do not stop a reservation that fits beside them; they are kept in the check.
  expect(claimsOf(input([head({ cpu: 22 }, AGING_MS + 1)], { cpu: 3 }, { leases: [lease('big', 2), lease('other', 1)] })).claimed).toEqual({ cpu: 22 })
  expect(claimsOf(input([head({ cpu: 22 }, AGING_MS + 1)], { cpu: 3 }, { leases: [lease('big', 3)] })).claimed).toEqual({})
  // A subagent is held back by its main loop's shared lease too.
  const sub = { ...head({ cpu: 22 }, AGING_MS + 1), sessionId: 'big', agentId: 'a1' }
  expect(claimsOf(input([sub], { cpu: 3 }, { leases: [lease('big', 3, { shared: true })] })).claimed).toEqual({})
  expect(claimsOf(input([sub], { cpu: 3 }, { leases: [lease('big', 3)] })).claimed).toEqual({ cpu: 22 })
})
