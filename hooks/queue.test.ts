import { expect, test } from 'claude-code/testing'

import { MIN, SID, addWaiter, bash, bashLater, lock, notes, rig, shell, waiterFile } from './harness'
import type { World } from './harness'
import { LEASES, leaseAs, leasesOn, machineIs, v2Dir } from './leaserig'

// Lease mode (S5): the weighted queue. Waiters ahead claim their demand when they could run or once aged (A12); a 0.3
// waiter wants its resources whole (contract 6); the poll commits a reservation lease, and the owner's next command or
// acquire converts it on the lock chain (F8).

const BG = { run_in_background: true }
const JOBS = { options: { lockModel: 'leases', resourcePatterns: JSON.stringify([{ pattern: '\\bjob[AB]\\b', resources: ['cpu'], label: 'job', demand: { cpu: 8 } }]) } }
const cpuOnDisk = (w: World): number => leasesOn(w).reduce((sum, l) => sum + Number(l.lease.amounts.cpu ?? 0), 0)

/** A waiter of another session with lease amounts. */
const weightedWaiter = (w: World, id: string, registeredAt: number, amounts: Record<string, number | 'all'>): void => {
  addWaiter(w, id, registeredAt, w.clock.now(), Object.keys(amounts))
  const path = `${w.waiters}/${id}.json`
  w.files.set(path, JSON.stringify({ ...JSON.parse(w.files.get(path) ?? '{}'), amounts }))
}

test('A12: small jobs backfill around a large waiter until it has waited 5 minutes; then its whole demand is claimed', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  leaseAs(w, 'holder', { cpu: 4 })
  weightedWaiter(w, 'big', w.clock.now() - 1 * MIN, { cpu: 16 })
  expect((await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'small' })).acquired).toBe(true)
  await lock($, { action: 'release' })
  weightedWaiter(w, 'big', w.clock.now() - 6 * MIN, { cpu: 16 })
  const got = await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'small' })
  expect(got.acquired).toBe(false)
  expect(got.holders[0]).toMatchObject({ resource: 'cpu', queuedFor: { sessionId: 'big' } })
})

test('A12: one session streaming background builds gets no exemption: an aged waiter stops the next one', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  expect((await bash($, 'cargo build -j 2', 'Bash', BG)).deny).toBeUndefined()
  weightedWaiter(w, 'big', w.clock.now() - 6 * MIN, { cpu: 16 })
  const next = await bashLater($, w, 'cargo build -j 2', 'Bash', BG)
  expect(next.deny).toContain('next in line for session big')
  expect(leasesOn(w)).toHaveLength(1)
})

test('F7: an owner whose tool lease an aged waiter waits for is exempt from its whole claim', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  expect((await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'tool' })).acquired).toBe(true)
  weightedWaiter(w, 'big', w.clock.now() - 6 * MIN, { cpu: 16, ram: 'all' })
  expect((await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'more', agentId: '' })).acquired).toBe(true)
  // big cannot run before this owner lets its cores go. Refused the ram its job needs it never would: each waited for the other.
  expect((await lock($, { action: 'acquire', amounts: { ram: 1_024 }, reason: 'ram' })).acquired).toBe(true)
})

test('F7: an owner that keeps a background job an aged waiter waits for still gets what else it needs', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  expect((await bash($, 'cargo build -j 2', 'Bash', BG)).deny).toBeUndefined()
  // big came after the job: it waits until this owner releases that lease, which it does once its work with the job is done.
  await w.clock.advance(7 * MIN)
  weightedWaiter(w, 'big', w.clock.now() - 6 * MIN, { cpu: 16 })
  const next = await bashLater($, w, 'cargo build -j 2')
  expect(next.deny).toBeUndefined()
})

test('F7: an owner whose tool lease is not in an aged waiter\'s way is held back by all of its claim', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  expect((await lock($, { action: 'acquire', resources: ['device'], reason: 'tool' })).acquired).toBe(true)
  leaseAs(w, 'holder', { cpu: 2 })
  weightedWaiter(w, 'big', w.clock.now() - 6 * MIN, { cpu: 16, ram: 'all' })
  expect((await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'more' })).acquired).toBe(false)
  expect((await lock($, { action: 'acquire', amounts: { ram: 1_024 }, reason: 'ram' })).acquired).toBe(false)
})

test('contract 6: a 0.3 waiter (no amounts) ahead counts as wanting its resources whole', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  addWaiter(w, 'old', w.clock.now() - 30_000, w.clock.now(), ['cpu'])
  const got = await lock($, { action: 'acquire', amounts: { cpu: 1 }, reason: 'x' })
  expect(got.acquired).toBe(false)
  expect(got.holders[0]).toMatchObject({ resource: 'cpu', queuedFor: { sessionId: 'old' } })
})

test('F8: the poll commits a reservation lease when the demand fits; an acquire within it converts it in place', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const rival = leaseAs(w, 'rival', { cpu: 16 })
  expect((await lock($, { action: 'acquire', amounts: { cpu: 8 }, reason: 'wait' })).queued).toBe(true)
  expect(waiterFile(w, SID)).toMatchObject({ amounts: { cpu: 8 } })
  w.dirs.delete(`${v2Dir(w)}/leases/${rival}`)
  w.files.delete(`${v2Dir(w)}/leases/${rival}/lease.json`)
  await w.clock.advance(16_000)
  const reserved = leasesOn(w)
  expect(reserved).toHaveLength(1)
  expect(reserved[0]?.lease).toMatchObject({ kind: 'reservation', amounts: { cpu: 8 } })
  expect(notes(w).concat(w.submitted).some(n => n.includes('reserved for you'))).toBe(true)
  const got = await lock($, { action: 'acquire', amounts: { cpu: 4 }, reason: 'use' })
  expect(got).toMatchObject({ acquired: true, granted: { cpu: 4 } })
  expect(leasesOn(w).map(l => [l.name, l.lease.kind, l.lease.amounts.cpu])).toEqual([[reserved[0]?.name, 'tool', 4]])
})

test('F8: a larger demand is admitted under the guard with the reservation counted free and removed in the same step', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const rival = leaseAs(w, 'rival', { cpu: 16 })
  await lock($, { action: 'acquire', amounts: { cpu: 8 }, reason: 'wait' })
  w.dirs.delete(`${v2Dir(w)}/leases/${rival}`)
  w.files.delete(`${v2Dir(w)}/leases/${rival}/lease.json`)
  await w.clock.advance(16_000)
  leaseAs(w, 'second', { cpu: 4 })
  const got = await lock($, { action: 'acquire', amounts: { cpu: 12 }, reason: 'more' })
  expect(got).toMatchObject({ acquired: true, granted: { cpu: 12 } })
  expect(leasesOn(w).map(l => l.lease.kind).sort()).toEqual(['command', 'tool'])
  expect(cpuOnDisk(w)).toBe(16)
})

test('F8: two concurrent commands of the owner convert one reservation once; the second is admitted normally or refused', JOBS, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const rival = leaseAs(w, 'rival', { cpu: 16 }, { name: 'rival-1-a' })
  await lock($, { action: 'acquire', amounts: { cpu: 8 }, reason: 'wait' })
  w.files.set(`${v2Dir(w)}/leases/${rival}/lease.json`, (w.files.get(`${v2Dir(w)}/leases/${rival}/lease.json`) ?? '').replace('"cpu":16', '"cpu":8'))
  await w.clock.advance(16_000)
  expect(leasesOn(w).map(l => l.lease.kind).sort()).toEqual(['command', 'reservation'])
  const both = Promise.all([bash($, 'jobA', 'Bash', BG), bash($, 'jobB', 'Bash', BG)])
  await w.clock.advance(8_000)
  const [a, b] = await both
  expect([a.deny === undefined, b.deny === undefined].filter(Boolean)).toHaveLength(1)
  expect(cpuOnDisk(w)).toBe(16)
  expect(leasesOn(w).map(l => l.lease.kind).sort()).toEqual(['background', 'command'])
})

test('F8: a reservation nobody uses is released after 2 minutes', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const rival = leaseAs(w, 'rival', { cpu: 16 })
  await lock($, { action: 'acquire', amounts: { cpu: 8 }, reason: 'wait' })
  w.dirs.delete(`${v2Dir(w)}/leases/${rival}`)
  w.files.delete(`${v2Dir(w)}/leases/${rival}/lease.json`)
  await w.clock.advance(16_000)
  expect(leasesOn(w)).toHaveLength(1)
  for (let i = 0; i < 5; i++) await w.clock.advance(30_000)
  expect(leasesOn(w)).toEqual([])
})
