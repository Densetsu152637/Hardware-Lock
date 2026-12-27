import { expect, test } from 'claude-code/testing'

import { SID, bash, bashLater, lock, rig, shell, waiterFile } from './harness'
import type { World } from './harness'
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

test('memory: a lease of its own that the ledger could take but the readings could not blocks a command as well', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 2_048)
  await lock($, { action: 'acquire', amounts: { ram: 46_000 }, reason: 'x' })
  expect((await bash($, 'cargo build -j 20')).deny).toContain('What you hold yourself (ram 46000) is in its way')
  expect(waiterFile(w, SID)).toBeUndefined()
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
