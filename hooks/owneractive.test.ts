import { expect, test } from 'claude-code/testing'

import { HOME_POSIX, MIN, SID, lock, rig, runCommand, shell, waiterFile } from './harness'
import type { World } from './harness'
import { LEASES, leaseAs, leasesOn, machineIs, v2Dir } from './leaserig'
import { READ_IDLE_WINDOWS, parseIoregIdle } from './idletime'
import { OWNER_ACTIVE_DEFAULTS, isActiveAt, reservedCores } from './owneractive'
import { READ_SAMPLE_WINDOWS, parseWindowsSample } from './diskload'
import { fits } from './ledger'

// Stepping back while the owner is at the machine: fake input (the sample's `idleMs`) under the fake clock.

/** The machine with 24 cores and 64 GiB of RAM, last used `idleMs` before each sample (null: the system does not say). */
const inputWas = (w: World, idleMs: number | null, usedMiB = 2_048): void => {
  machineIs(w, 24, 65_536, usedMiB)
  w.answers.readings = JSON.stringify({ ...JSON.parse(w.answers.readings ?? '{}'), idleMs })
}
const cpu = (n: number) => ({ action: 'acquire', amounts: { cpu: n }, reason: 'build' })
const samplesFile = (w: World): Record<string, unknown> => JSON.parse(w.files.get(`${v2Dir(w)}/samples.json`) ?? '{}')

test('the reserve is one core in six, at least 2, or the option; one core always stays usable', () => {
  expect([24, 32, 8, 4, 2, 1].map(n => reservedCores(n, OWNER_ACTIVE_DEFAULTS))).toEqual([4, 5, 2, 2, 1, 0])
  expect(reservedCores(24, { on: true, minutes: 5, cores: 9 })).toBe(9)
  expect(reservedCores(24, { on: true, minutes: 5, cores: 0 })).toBe(0)
  expect(reservedCores(4, { on: true, minutes: 5, cores: 9 })).toBe(3)
})

test('the owner is active for the minutes after the last input, and never where it is unknown or switched off', () => {
  const o = OWNER_ACTIVE_DEFAULTS, now = 100 * MIN
  expect(isActiveAt(now - 5 * MIN + 1, now, o)).toBe(true)
  expect(isActiveAt(now - 5 * MIN, now, o)).toBe(false)
  expect(isActiveAt(0, 1, o)).toBe(false)
  expect(isActiveAt(now, now, { ...o, on: false })).toBe(false)
})

test('the idle time comes with the existing Windows sample, and with the macOS registry', () => {
  expect(READ_SAMPLE_WINDOWS.startsWith(READ_IDLE_WINDOWS)).toBe(true)
  expect(READ_IDLE_WINDOWS).toContain('GetLastInputInfo')
  expect(READ_SAMPLE_WINDOWS).not.toContain('Add-Type')
  const at = (idleMs: unknown) => parseWindowsSample(JSON.stringify({ ramFreeKb: 1, ramTotalKb: 2, cpu: 1, idleMs, disks: [] })).idleMs
  expect([at(1_500), at(null), at(undefined)]).toEqual([1_500, null, null])
  expect(parseIoregIdle('  | {\n  |   "HIDIdleTime" = 2500000000\n')).toBe(2_500)
  expect([parseIoregIdle(null), parseIoregIdle('')]).toEqual([null, null])
})

test('active: new admissions leave 4 of 24 cores free, status says so; away for 5 minutes: all 24 count again', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  inputWas(w, 1_000)
  leaseAs(w, 'other', { cpu: 18 })
  const p = lock($, cpu(3))
  await w.clock.advance(7_000)
  expect((await p).acquired).toBe(false)
  await lock($, { action: 'release' })
  expect((await lock($, cpu(2))).granted).toEqual({ cpu: 2 })
  const status = await lock($, { action: 'status' })
  expect(status.owner).toBe('owner active, 4 cores and 10922 MiB of RAM reserved (a job that cannot be held to that runs alone)')
  expect(await runCommand($, 'hwlock', 'status')).toContain('owner active, 4 cores')
  await lock($, { action: 'release' })
  inputWas(w, 5 * MIN)
  await w.clock.advance(11_000)
  expect((await lock($, cpu(6))).granted).toEqual({ cpu: 6 })
  expect((await lock($, { action: 'status' })).owner).toBe('not active, nothing reserved')
})

test('active: what runs is never stopped, and a refusal says why there is less', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  inputWas(w, 6 * MIN)
  leaseAs(w, 'other', { cpu: 21 })
  expect((await lock($, cpu(3))).acquired).toBe(true)
  await lock($, { action: 'release' })
  const before = leasesOn(w)
  inputWas(w, 0)
  await w.clock.advance(11_000)
  const p = lock($, cpu(3))
  await w.clock.advance(7_000)
  const got = await p
  expect(got.acquired).toBe(false)
  expect(got.ownerBusy).toContain('owner active, 4 cores')
  expect(leasesOn(w)).toEqual(before)
})

test('no starvation: a job queued for more cores than are left is served with those that are, while the owner stays active', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  inputWas(w, 6 * MIN)
  const other = leaseAs(w, 'other', { cpu: 10 })
  expect((await lock($, cpu(24))).queued).toBe(true)
  expect(waiterFile(w, SID)?.amounts).toEqual({ cpu: 'all' })
  inputWas(w, 0)
  for (const k of [...w.files.keys(), ...w.dirs.keys()]) if (k.includes(other)) { w.files.delete(k); w.dirs.delete(k) }
  await w.clock.advance(60_000)
  expect(waiterFile(w, SID)).toBeFalsy()
  expect((await lock($, cpu(24))).granted).toEqual({ cpu: 24 })
})

test('no starvation: the RAM reserve holds beside other jobs and gives way to one that could not run beside it even alone', () => {
  const caps = { ram: { cap: 90, unit: 'MiB', total: 100, mutex: false } }
  const live = { ram: { total: 100, used: 40, baseline: 40, margin: 10, reserve: 20 } }
  const fit = (need: number, used = 0, firmReserve = false) =>
    fits({ req: { amounts: { ram: need }, exclusive: [] }, used: { ram: used }, claimed: {}, caps, live: { ram: { ...live.ram, used: 40 + used } }, firmReserve }).ok
  expect(fit(30, 10)).toBe(true)
  expect(fit(36, 5)).toBe(false)
  expect(fit(45)).toBe(true)
  expect(fit(45, 0, true)).toBe(false)
  expect(fit(51)).toBe(false)
})

test('off: ownerActive off and ownerReserveCores 0 keep nothing free', { options: { lockModel: 'leases', ownerActive: 'off' } }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  inputWas(w, 0)
  expect((await lock($, cpu(24))).granted).toEqual({ cpu: 24 })
  expect((await lock($, { action: 'status' })).owner).toContain('ownerActive off')
})

test('options: the minutes and the reserve are the owner\'s to set', { options: { lockModel: 'leases', ownerActiveMinutes: '30', ownerReserveCores: '10' } }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  inputWas(w, 29 * MIN)
  const got = await lock($, cpu(24))
  expect(got.capacity).toEqual({ cpu: { amount: 14, unit: 'core' } })
  expect(got.note).toContain('-j 14')
})

test('unknown input (null on Windows, no answer elsewhere) counts as not active', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  inputWas(w, null)
  expect((await lock($, cpu(24))).granted).toEqual({ cpu: 24 })
  expect(samplesFile(w).inputAt).toBe(0)
  expect((await lock($, { action: 'status' })).owner).toContain('not known to be active')
})

test('unknown input: a POSIX system without an answer admits on the full capacity', { options: { lockModel: 'leases', capacity: '{"cpu": 8}' } }, async ($, on) => {
  shell(on)
  await rig($, on, { home: HOME_POSIX })
  expect((await lock($, cpu(8))).granted).toEqual({ cpu: 8 })
})

test('an older session writes the samples without the last input: it is measured again at most once a minute, and kept', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  inputWas(w, 0)
  const older = () => {
    const { inputAt: _gone, ...rest } = samplesFile(w)
    w.files.set(`${v2Dir(w)}/samples.json`, JSON.stringify({ ...rest, at: w.clock.now() }))
  }
  const samples = () => w.ran.filter(r => r.includes('PerfDisk')).length
  expect((await lock($, cpu(1))).acquired).toBe(true)
  await lock($, { action: 'release' })
  const first = samples()
  older()
  expect((await lock($, cpu(24))).note).toContain('leaves 20 cores')
  expect(samples()).toBe(first)
  await lock($, { action: 'release' })
  await w.clock.advance(61_000)
  older()
  expect((await lock($, cpu(24))).note).toContain('leaves 20 cores')
  expect(samples()).toBe(first + 1)
})

test('an older session\'s lease on every core stands: nothing is admitted beside it and it is left alone', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  inputWas(w, 0)
  leaseAs(w, 'older', { cpu: 24 })
  const before = leasesOn(w)
  const p = lock($, cpu(1))
  await w.clock.advance(7_000)
  expect((await p).acquired).toBe(false)
  expect(leasesOn(w)).toEqual(before)
})
