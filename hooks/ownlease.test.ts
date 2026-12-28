import { expect, test } from 'claude-code/testing'

import { SID, bash, bashLater, lock, rig, shell, waiterFile } from './harness'
import type { World } from './harness'
import { ownShareOf } from './queueclaims'
import type { Capacity } from './capacity'
import type { Lease } from './records'
import { LEASES, leaseAs, leasesOn, machineIs, v2Dir } from './leaserig'

// A request that its owner's own leases stand in the way of: nobody waits for itself, and whoever is told to release is
// told which background jobs a release would free as well. 24 cores, 64 GiB.

const BG = { run_in_background: true }
const JOB = 'cargo build -j 10'
const cpusOn = (w: World): number => leasesOn(w).reduce((sum, l) => sum + Number(l.lease.amounts.cpu ?? 0), 0)
const drop = (w: World, name: string): void => {
  w.dirs.delete(`${v2Dir(w)}/leases/${name}`)
  w.files.delete(`${v2Dir(w)}/leases/${name}/lease.json`)
}

test('a larger acquire beside a background build: the advice to release names the build, whose lease a release frees too', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 2_048)
  await bash($, JOB, 'Bash', BG)
  const small = await lock($, { action: 'acquire', amounts: { cpu: 1 }, reason: 'x' })
  expect(small.acquired).toBe(true)
  const refused = await lock($, { action: 'acquire', amounts: { cpu: 20 }, reason: 'x' })
  expect(refused).toMatchObject({ acquired: false, queued: false, granted: { cpu: 1 } })
  for (const { note } of [small, refused]) {
    expect(note).toContain('release only after these have ended')
    expect(note).toContain(`"${JOB}" (cpu 10, `)
  }
  expect(cpusOn(w)).toBe(11)
})

test('a command its owner\'s own lease blocks is told at once to release it, and is not queued behind it', LEASES, async ($, on) => {
  const seen = shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 2_048)
  await lock($, { action: 'acquire', amounts: { cpu: 10 }, reason: 'x' })
  const { deny } = await bash($, 'cargo build -j 20')
  expect(deny).toContain('What you hold yourself (cpu 10) is in its way, so this is not queued')
  expect(deny).toContain('Release what you hold')
  expect(deny).not.toContain('is queued for it')
  expect(deny).not.toContain('background')
  expect(waiterFile(w, SID)).toBeUndefined()
  await lock($, { action: 'release' })
  expect((await bash($, 'cargo build -j 20')).deny).toBeUndefined()
  expect(seen.ran).toHaveLength(1)
})

test('memory: a command that can never fit beside a lease of its own is blocked; one that only the measured use refuses is queued', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 2_048)
  await lock($, { action: 'acquire', amounts: { ram: 46_000 }, reason: 'x' })
  expect((await bash($, 'cargo build -j 20')).deny).toContain('What you hold yourself (ram 46000) is in its way')
  expect(waiterFile(w, SID)).toBeUndefined()
  await lock($, { action: 'release' })
  await lock($, { action: 'acquire', amounts: { ram: 44_000 }, reason: 'x' })
  // Its 14848 MiB fit the capacity of 58982, once other programs use less.
  const { deny } = await bashLater($, w, 'cargo build -j 18')
  expect(deny).toContain('What you hold yourself (ram 44000) counts against it too')
  expect(waiterFile(w, SID)).toBeDefined()
})

/** The person at the PC: the last input was `idleMs` ago; and what programs outside the leases use of the cores. */
const now = (w: World, idleMs: number, cpuPercent = 2): void => {
  machineIs(w, 24, 65_536, 2_048, cpuPercent)
  w.answers.readings = JSON.stringify({ ...JSON.parse(w.answers.readings ?? '{}'), idleMs })
}
const HOUR = 3_600_000
const reservedOn = (w: World) => leasesOn(w).filter(l => l.lease.kind === 'reservation').map(l => l.lease.amounts.cpu)

test('a queued command asked for again while the owner is at the PC keeps its place, and gets its turn once the owner has left', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  now(w, HOUR)
  const other = leaseAs(w, 'other', { cpu: 14 })
  await lock($, { action: 'acquire', amounts: { cpu: 6 }, reason: 'x' })
  await bashLater($, w, 'cargo build -j 16')
  const { registeredAt } = waiterFile(w, SID) ?? {}
  expect(registeredAt).toBeGreaterThan(0)
  now(w, 0)
  await w.clock.advance(20_000)
  const { deny } = await bashLater($, w, 'cargo build -j 16')
  expect(deny).toContain('owner active, 4 cores')
  expect(deny).toContain('is queued for it')
  expect(waiterFile(w, SID)?.registeredAt).toBe(registeredAt)
  drop(w, other)
  await w.clock.advance(20_000)
  expect(reservedOn(w)).toEqual([]) // 6 and 16 cores do not fit in the 20 the owner leaves
  now(w, HOUR)
  await w.clock.advance(40_000)
  expect(reservedOn(w)).toEqual([16])
})

test('a queued command asked for again while another program loads the cores keeps its place, and gets its turn once that has passed', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  now(w, HOUR)
  const other = leaseAs(w, 'other', { cpu: 14 })
  await lock($, { action: 'acquire', amounts: { cpu: 4 }, reason: 'x' })
  await bashLater($, w, 'cargo build -j 18')
  const { registeredAt } = waiterFile(w, SID) ?? {}
  expect(registeredAt).toBeGreaterThan(0)
  now(w, HOUR, 34)
  await w.clock.advance(20_000)
  drop(w, other)
  expect((await bashLater($, w, 'cargo build -j 18')).deny).toContain('is queued for it')
  expect(waiterFile(w, SID)?.registeredAt).toBe(registeredAt)
  now(w, HOUR)
  await w.clock.advance(40_000)
  expect(reservedOn(w)).toEqual([18])
})

test('the advice to release, followed to the letter, keeps the place in line, and the command gets its turn', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  now(w, HOUR)
  const other = leaseAs(w, 'other', { cpu: 16 })
  await lock($, { action: 'acquire', amounts: { cpu: 4 }, reason: 'x' })
  const { deny } = await bashLater($, w, 'cargo build -j 16')
  expect(deny).toContain('release it (action "release", resources ["cpu"])')
  const { registeredAt } = waiterFile(w, SID) ?? {}
  const got = await lock($, { action: 'release', resources: ['cpu'] })
  expect(got).toMatchObject({ released: ['cpu'] })
  expect(got.leftQueue).toBeUndefined()
  expect(waiterFile(w, SID)?.registeredAt).toBe(registeredAt)
  drop(w, other)
  await w.clock.advance(20_000)
  expect(reservedOn(w)).toEqual([16])
})

test('a release that names all the owner waits for keeps the place too while it held some of that; a release without names, or of what it does not hold, leaves the line', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  now(w, HOUR)
  leaseAs(w, 'other', { cpu: 16 })
  await lock($, { action: 'acquire', amounts: { cpu: 4 }, reason: 'x' })
  await bashLater($, w, 'cargo build -j 16')
  const ids = waiterFile(w, SID)?.resources
  const got = await lock($, { action: 'release', resources: ids })
  expect(got.released).toEqual(['cpu'])
  expect(got.note).toContain('Still in line for')
  expect(waiterFile(w, SID)).toBeDefined()
  expect((await lock($, { action: 'release', resources: ids })).leftQueue).toBe(true)
  expect(waiterFile(w, SID)).toBeUndefined()
  await lock($, { action: 'acquire', amounts: { cpu: 4 }, reason: 'x' })
  await bashLater($, w, 'cargo build -j 16')
  expect(waiterFile(w, SID)).toBeDefined()
  expect(await lock($, { action: 'release' })).toMatchObject({ released: ['cpu'], leftQueue: true })
  expect(waiterFile(w, SID)).toBeUndefined()
})

test('a larger command its owner\'s own lease blocks does not cost the smaller one in line its place', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  now(w, HOUR)
  leaseAs(w, 'other', { cpu: 14 })
  await lock($, { action: 'acquire', amounts: { cpu: 6 }, reason: 'x' })
  await bashLater($, w, 'cargo build -j 16')
  const before = waiterFile(w, SID)
  expect(before).toMatchObject({ amounts: { cpu: 16 } })
  expect((await bash($, 'cargo build -j 22')).deny).toContain('is in its way')
  expect(waiterFile(w, SID)).toMatchObject({ registeredAt: before?.registeredAt, amounts: { cpu: 16 } })
})

test('the whole cpu taken while the owner is active is booked with every core, and a peek for more than a held lease says to release it', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  now(w, 0)
  const got = await lock($, { action: 'acquire', amounts: { cpu: 24 }, reason: 'x' })
  expect(got).toMatchObject({ acquired: true, granted: { cpu: 24 }, exclusive: ['cpu'] })
  expect(got.note).toContain('leaves 20 cores')
  await lock($, { action: 'release' })
  expect((await lock($, { action: 'peek', amounts: { cpu: 1 } })).largestNow).toEqual({ cpu: 24 })
  await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'x' })
  expect(await lock($, { action: 'peek', amounts: { cpu: 4 } })).toMatchObject({ fitsNow: false, yours: { cpu: 2 } })
  expect(await lock($, { action: 'peek', amounts: { cpu: 2 } })).toMatchObject({ fitsNow: true, alreadyYours: { cpu: 2 } })
})

test('an entry from an earlier try goes once only its owner\'s own lease is left in the way', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 2_048)
  leaseAs(w, 'other', { cpu: 14 })
  expect((await bashLater($, w, 'cargo build -j 20')).deny).toContain('is queued for it')
  expect(waiterFile(w, SID)).toBeDefined()
  expect((await lock($, { action: 'acquire', amounts: { cpu: 10 }, reason: 'x' })).acquired).toBe(true)
  expect((await bash($, 'cargo build -j 20')).deny).toContain('is in its way')
  expect(waiterFile(w, SID)).toBeUndefined()
})

test('a command that fits beside its owner\'s own lease once others end is queued, told of that lease, and gets its turn', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 2_048)
  const other = leaseAs(w, 'other', { cpu: 14 })
  await lock($, { action: 'acquire', amounts: { cpu: 4 }, reason: 'x' })
  const { deny } = await bashLater($, w, 'cargo build -j 8')
  expect(deny).toContain('is queued for it')
  expect(deny).toContain('What you hold yourself (cpu 4) counts against it too')
  drop(w, other)
  await w.clock.advance(16_000)
  expect(leasesOn(w).map(l => l.lease.kind).sort()).toEqual(['reservation', 'tool'])
})

test('a lease of its own on a resource that is not short is not blamed', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 2_048)
  leaseAs(w, 'other', { cpu: 20 })
  await lock($, { action: 'acquire', amounts: { ram: 1_024 }, reason: 'x' })
  const { deny } = await bashLater($, w, 'cargo build -j 8')
  expect(deny).toContain('is queued for it')
  expect(deny).not.toContain('What you hold yourself')
})

test('the lease a background job keeps is named in the same way, for a command and for an acquire; they are queued, since that job ends', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 2_048)
  await bash($, JOB, 'Bash', BG)
  const { deny } = await bashLater($, w, 'cargo build -j 20')
  const got = await lock($, { action: 'acquire', amounts: { cpu: 20 }, reason: 'x' })
  expect(got).toMatchObject({ acquired: false, queued: true })
  for (const text of [deny, got.ownLeases]) {
    expect(text).toContain('What you hold yourself (cpu 10')
    expect(text).toContain(`"${JOB}" (cpu 10, `)
  }
  expect(deny).toContain('is queued for it')
  expect(cpusOn(w)).toBe(10)
})

test('the owner\'s switch passes too: a command its core limit alone holds out beside its owner\'s lease is queued', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  now(w, HOUR)
  await lock($, { action: 'acquire', amounts: { cpu: 4 }, reason: 'x' })
  w.files.set(`${w.root}/owner-busy.json`, JSON.stringify({ v: 1, on: true, since: w.clock.now(), cores: 4, gpuBlocked: true }))
  const { deny } = await bashLater($, w, 'cargo build -j 3')
  expect(deny).toContain('is queued for it')
  expect(deny).toContain('What you hold yourself (cpu 4) counts against it too')
  expect(waiterFile(w, SID)).toBeDefined()
})

test('an own share of a solid-state disk blocks nothing, since it counts for less once idle; one of a mechanical disk does', () => {
  const caps: Record<string, Capacity> = { 'disk-0': { cap: 95, unit: 'load', total: 95, mutex: false } }
  const mine: Lease = { ...({} as Lease), leaseId: 'mine', kind: 'tool', amounts: { 'disk-0': 80 }, exclusive: [] }
  const req = { amounts: { 'disk-0': 30 }, exclusive: [] }
  const short = [{ id: 'disk-0', reason: 'ledger' as const, need: 30, free: 15 }]
  const on = (media: string, bus: string, lease = mine) => ownShareOf(req, short, ['mine'], { counting: [lease], full: caps, disks: [{ id: 'disk-0', label: 'x', media, bus, letters: [], mounts: [] }] })
  expect(on('SSD', 'NVMe')).toBe('counts')
  expect(on('HDD', 'SATA')).toBe('blocks')
  expect(on('SSD', 'NVMe', { ...mine, exclusive: ['disk-0'] })).toBe('blocks')
})
