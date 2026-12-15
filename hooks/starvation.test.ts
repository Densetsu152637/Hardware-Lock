import { expect, test } from 'claude-code/testing'

import { lock, rig, shell } from './harness'
import type { World } from './harness'
import { LEASES, bridgeAs, leaseAs, leasesOn, machineIs } from './leaserig'
import { READ_SAMPLE_WINDOWS, parseWindowsSample } from './diskload'

// 0.4.2: waiters starved while capacity was free. A lease using far beyond its grant raised the outside baseline, which
// then stayed up for as long as any lease on the resource ran. Loads now take outside use from the fresh reading, the
// baseline always decays (memory not under its idle floor), and bridges of ended leases are swept under the guard.

/** Asks for `amounts` as agent `agentId` (one waiter, re-asking), after `advanceMs` so the reading is fresh. */
async function ask($: Parameters<typeof lock>[0], w: World, amounts: Record<string, number>, advanceMs = 11_000): Promise<Record<string, any>> {
  await w.clock.advance(advanceMs)
  const p = lock($, { action: 'acquire', amounts, reason: 'waiter', agentId: 'waiter' })
  await w.clock.advance(3_000)
  return p
}

test('starvation: a cpu lease far beyond its grant, then light while it stays active: a 6-core waiter is admitted', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  // The live case: 24 cores; cargo granted 6 runs -j 24 and keeps every core busy.
  leaseAs(w, 'cargo', { cpu: 6 })
  machineIs(w, 24, 65_536, 8_192, 100)
  expect((await ask($, w, { cpu: 6 })).acquired).toBe(false)
  // The same lease, still active, now keeps 9 cores busy: 3 beyond its grant. 3 + 6 + 6 = 15 of 24.
  machineIs(w, 24, 65_536, 8_192, 37.5)
  const got = await ask($, w, { cpu: 6 })
  expect(got.acquired).toBe(true)
  expect(leasesOn(w)).toHaveLength(2)
})

/** Disk counters integrating `busy.d1` for disk-1 (HDD) from the rig's start: any two readings give that share. */
const diskModel = (w: World, busy: { d1: number }) => {
  const t0 = w.clock.now()
  const raw = (t: number, idle1: number) => JSON.stringify({ ramFreeKb: 30 * 1024 * 1024, ramTotalKb: 32 * 1024 * 1024, cpu: 2, disks: [
    { name: '0 C:', idle: (t - 1000) * 1e7, read: 0, write: 0, sys: t * 1e7, perf: t * 1e7, freq: 1e7 },
    { name: '1 D: E:', idle: idle1 * 1e7, read: 0, write: 0, sys: t * 1e7, perf: t * 1e7, freq: 1e7 },
  ] })
  let idle = 0, last = 1000
  w.perfAt = now => {
    const t = 1000 + (now - t0) / 1000
    idle += (t - last) * (1 - busy.d1)
    last = t
    return raw(t, idle)
  }
}

test('starvation: a disk lease at the ceiling, then light while it stays active: a disk waiter is admitted', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const busy = { d1: 0.95 }
  diskModel(w, busy)
  leaseAs(w, 'copy', { 'disk-1': 10 })
  expect((await ask($, w, { 'disk-1': 30 })).acquired).toBe(false)
  // The copy, still active, now keeps the disk 30 % busy: 20 beyond its grant. 20 + 10 + 30 = 60 of 95.
  busy.d1 = 0.3
  const got = await ask($, w, { 'disk-1': 30 }, 20_000)
  expect(got.acquired).toBe(true)
})

test('starvation: memory decays back after an overuse spike, never under its idle floor: an overflowing job is still refused', { ...LEASES, timeoutMs: 20_000 }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  // Measured with no lease: 10 GiB used outside (the idle floor).
  machineIs(w, 16, 32_768, 10_240)
  expect((await lock($, { action: 'acquire', amounts: { ram: 1_024 }, reason: 'first' })).acquired).toBe(true)
  await lock($, { action: 'release' })
  const build = leaseAs(w, 'build', { ram: 8_192 })
  // Its heartbeat keeps it active throughout.
  const beat = () => { leaseAs(w, 'build', { ram: 8_192 }, { name: build }) }
  // The build spikes far beyond its grant, then uses 2 GiB of its 8 for a long while.
  machineIs(w, 16, 32_768, 28_000)
  expect((await ask($, w, { ram: 9_000 })).acquired).toBe(false)
  machineIs(w, 16, 32_768, 12_288)
  for (let i = 0; i < 8; i++) { beat(); expect((await ask($, w, { ram: 20_000 })).acquired).toBe(false) }
  beat()
  // 10 + 8 + 12 + 3.2 > 32: refused, though the reading (20 GiB free) would pass: the build may grow back to 8 GiB.
  expect((await ask($, w, { ram: 12_000 })).acquired).toBe(false)
  beat()
  // 10 + 8 + 9 + 3.2 fits: the spike no longer holds the waiter out.
  expect((await ask($, w, { ram: 9_000 })).acquired).toBe(true)
})

test('S1: back-to-back against one load reading, a grant committed after it counts in full: no overcommit', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  // 16 cores, 10 busy outside, no lease.
  machineIs(w, 16, 32_768, 2_048, 62.5)
  expect((await lock($, { action: 'acquire', amounts: { cpu: 6 }, reason: 'A', agentId: 'a' })).acquired).toBe(true)
  // The same reading again: A's grant is not in it, so 10 + 6 + 6 > 16.
  const b = await lock($, { action: 'acquire', amounts: { cpu: 6 }, reason: 'B', agentId: 'b' })
  expect(b.acquired).toBe(false)
  expect(leasesOn(w)).toHaveLength(1)
})

test('S2: outside memory that shrinks while a RAM lease stays active no longer holds a fitting waiter out; late growth still refuses', { ...LEASES, timeoutMs: 20_000 }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  // Measured with no lease: 20 GiB used outside.
  machineIs(w, 16, 32_768, 20_480)
  expect((await lock($, { action: 'acquire', amounts: { ram: 1_024 }, reason: 'first' })).acquired).toBe(true)
  await lock($, { action: 'release' })
  const build = leaseAs(w, 'build', { ram: 8_192 })
  const beat = () => { leaseAs(w, 'build', { ram: 8_192 }, { name: build }) }
  // The outside program exits: 9 GiB used in all, the build's included.
  machineIs(w, 16, 32_768, 9_000)
  for (let i = 0; i < 3; i++) { beat(); expect((await ask($, w, { ram: 20_000 })).acquired).toBe(false) }
  beat()
  // At most 9 GiB outside + 8 granted + 8 asked + 3.2 margin fits in 32.
  expect((await ask($, w, { ram: 8_000 })).acquired).toBe(true)
})

test('counter fallback: a parsed sample without % Processor Time uses LoadPercentage; with neither it queues', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  w.answers.readings = JSON.stringify({ ramFreeKb: 30 * 1024 * 1024, ramTotalKb: 32 * 1024 * 1024, cpu: null, load: 100 })
  const full = await lock($, { action: 'acquire', amounts: { cpu: 4 }, reason: 'x' })
  expect(full.acquired).toBe(false)
  expect(JSON.stringify(full.holders)).toContain('measured use')
  w.answers.readings = JSON.stringify({ ramFreeKb: 30 * 1024 * 1024, ramTotalKb: 32 * 1024 * 1024, cpu: null, load: 2 })
  expect((await ask($, w, { cpu: 4 })).acquired).toBe(true)
  await lock($, { action: 'release', agentId: 'waiter' })
  w.answers.readings = JSON.stringify({ ramFreeKb: 30 * 1024 * 1024, ramTotalKb: 32 * 1024 * 1024, cpu: null, load: null })
  expect(await ask($, w, { cpu: 4 })).toMatchObject({ acquired: false, error: 'waiting for a reading' })
})

test('orphaned bridges: an admission under the guard removes bridges no active lease needs, an expired lease\'s too', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  // An agent's lease is gone but its bridges stayed; another lease expired with its owner; a third is alive.
  bridgeAs(w, 'disk-0', 'orphan-0', 60_000)
  bridgeAs(w, 'ram', 'orphan-ram', 60_000)
  leaseAs(w, 'gone', { 'disk-1': 10 }, { ageMs: 600_000 })
  bridgeAs(w, 'disk-1', 'expired', 600_000)
  leaseAs(w, 'alive', { device: 1 })
  bridgeAs(w, 'device', 'alive')
  expect((await lock($, { action: 'acquire', amounts: { cpu: 1 }, reason: 'x' })).acquired).toBe(true)
  expect(w.files.has(`${w.locks}/disk-0/owner.json`)).toBe(false)
  expect(w.files.has(`${w.locks}/ram/owner.json`)).toBe(false)
  expect(w.files.has(`${w.locks}/disk-1/owner.json`)).toBe(false)
  expect(w.files.has(`${w.locks}/device/owner.json`)).toBe(true)
  expect(w.files.has(`${w.locks}/cpu/owner.json`)).toBe(true)
  // Released, the last lease on cpu takes its bridge with it.
  await lock($, { action: 'release' })
  expect(w.files.has(`${w.locks}/cpu/owner.json`)).toBe(false)
  expect(w.files.has(`${w.locks}/device/owner.json`)).toBe(true)
})

test('Windows CPU sample: the \\Processor(_Total)\\% Processor Time counter; LoadPercentage only where it is absent; both null is a failed sample', () => {
  expect(READ_SAMPLE_WINDOWS).toContain('Win32_PerfFormattedData_PerfOS_Processor')
  expect(READ_SAMPLE_WINDOWS).toContain('_Total')
  expect(READ_SAMPLE_WINDOWS).toContain('PercentProcessorTime')
  // LoadPercentage is queried only when the counter is null.
  expect(READ_SAMPLE_WINDOWS).toContain('if ($null -eq $c) { (Get-CimInstance Win32_Processor')
  const at = (cpu: unknown, load: unknown = null) => parseWindowsSample(JSON.stringify({ ramFreeKb: 1024, ramTotalKb: 2048, cpu, load, disks: [] }))
  expect(at(21, 38)).toMatchObject({ cpuPercent: 21, parsed: true })
  expect(at(null, 38)).toMatchObject({ cpuPercent: 38, parsed: true })
  expect(at(null).cpuPercent).toBeUndefined()
  expect(parseWindowsSample('{ broken').parsed).toBe(false)
})
