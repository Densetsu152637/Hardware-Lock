import { expect, test } from 'claude-code/testing'

import { SID, holdAs, lock, notes, ownerOf, rig, runCommand, shell } from './harness'
import type { World } from './harness'
import { LEASES, bridgeAs, guardAs, leaseAs, leasesOn, machineIs, v2Dir } from './leaserig'

// Lease mode, the protocol on disk (S2, S3), driven through the tool with other sessions as files: the ledger guard
// (stale takeover without put-back, the sleep rule, withdrawal after losing it), reclaim, and bridges to 0.3 locks.

const CAP = 16
const cpuOnDisk = (w: World): number => leasesOn(w).reduce((sum, l) => sum + Number(l.lease.amounts.cpu ?? 0), 0)
const guardToken = (w: World): string | undefined => {
  const t = w.files.get(`${v2Dir(w)}/guard/owner.json`)
  return t ? String(JSON.parse(t).token) : undefined
}
const dropLease = (w: World, name: string) => { w.dirs.delete(`${v2Dir(w)}/leases/${name}`); w.files.delete(`${v2Dir(w)}/leases/${name}/lease.json`) }

/** A small seeded random generator: the property run is the same every time. */
const seeded = (seed: number) => () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648 }

/** Acquires cores with the tool while the clock runs (a held guard makes it wait). */
async function acquireCpu($: Parameters<typeof lock>[0], w: World, n: number, agent = ''): Promise<Record<string, any>> {
  const p = lock($, { action: 'acquire', amounts: { cpu: n }, reason: `n=${n}`, ...(agent ? { agentId: agent } : {}) })
  await w.clock.advance(10_000)
  return p
}

test('A3 property: racing rivals, crashes holding the guard and guard takeovers never put more than capacity in the ledger', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, CAP, 32_768, 2_048)
  const rnd = seeded(11)
  let ours = 0
  for (let step = 0; step < 24; step++) {
    const r = rnd()
    if (r < 0.25) {
      // A rival obeying the protocol: it takes the free guard, decides against the ledger, commits, and releases it.
      const n = 1 + Math.floor(rnd() * 6)
      if (guardToken(w) === undefined && cpuOnDisk(w) + n <= CAP) leaseAs(w, `rival${step}`, { cpu: n })
    } else if (r < 0.35) {
      // A rival crashes holding the guard: it blocks admissions until it goes stale.
      if (guardToken(w) === undefined) guardAs(w, `crash${step}`, 0)
    } else if (r < 0.5) {
      const l = leasesOn(w)[Math.floor(rnd() * leasesOn(w).length)]
      if (l && !String(l.lease.sessionId).startsWith(SID)) dropLease(w, l.name)
      else await lock($, { action: 'release' })
    } else {
      const got = await acquireCpu($, w, 1 + Math.floor(rnd() * 6))
      if (got.acquired) ours++
    }
    expect(cpuOnDisk(w)).toBeLessThanOrEqual(CAP)
    await w.clock.advance(3_000)
  }
  expect(ours).toBeGreaterThan(2)
})

test('A8: a crash holding the guard blocks others for at most 10 s plus one takeover; the tombstone is deleted, not put back', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, CAP, 32_768, 2_048)
  guardAs(w, 'crashed', 0)
  const first = await acquireCpu($, w, 2)
  expect(first).toMatchObject({ acquired: false, error: 'busy' })
  await w.clock.advance(3_000)
  const second = await acquireCpu($, w, 2)
  expect(second.acquired).toBe(true)
  expect(w.ran.some(r => /rmdir .*stale-guard-/.test(r))).toBe(true)
  expect(w.ran.some(r => /move .*stale-guard-\S* \S*v2\\guard$/.test(r))).toBe(false)
  expect(guardToken(w)).toBeUndefined()
})

test('F4: a holder whose guard a successor took over withdraws its lease before it is used', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, CAP, 32_768, 2_048)
  w.onWrite = { match: '/lease.json', run: () => guardAs(w, 'successor', 0) }
  const got = await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'x' })
  expect(got).toMatchObject({ acquired: false, error: 'busy' })
  expect(leasesOn(w)).toEqual([])
  expect(guardToken(w)).toBe('successor')
})

test('F5 sleep rule: a guard seen unchanged for 10 s of this process is stale, across two attempts', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, CAP, 32_768, 2_048)
  // Dated 9 s ahead: by its own time it never looks older than 10 s here.
  guardAs(w, 'ahead', -9_000)
  expect((await acquireCpu($, w, 2)).acquired).toBe(false)
  expect((await acquireCpu($, w, 2)).acquired).toBe(true)
})

test('N5: a lease read that fails once during a replace still counts; an unreadable young record holds admission up; an old one is reclaimed', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, CAP, 32_768, 2_048)
  const name = leaseAs(w, 'other', { cpu: 15 })
  w.failReads = { match: `${name}/lease.json`, count: 1 }
  expect((await acquireCpu($, w, 2)).acquired).toBe(false)
  expect(leasesOn(w).map(l => l.name)).toEqual([name])
  w.files.set(`${v2Dir(w)}/leases/${name}/lease.json`, '{ half')
  expect(await acquireCpu($, w, 2)).toMatchObject({ acquired: false, error: 'busy' })
  expect(w.dirs.has(`${v2Dir(w)}/leases/${name}`)).toBe(true)
  await w.clock.advance(121_000)
  expect((await acquireCpu($, w, 2)).acquired).toBe(true)
  expect(w.dirs.has(`${v2Dir(w)}/leases/${name}`)).toBe(false)
})

test('A8 reclaim: a lease with no heartbeat for 2 minutes is reclaimed, a younger one counts, a record-less directory goes at once', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, CAP, 32_768, 2_048)
  const old = leaseAs(w, 'gone', { cpu: 10 }, { ageMs: 121_000 })
  const young = leaseAs(w, 'alive', { cpu: 8 }, { ageMs: 119_000 })
  w.dirs.set(`${v2Dir(w)}/leases/empty-1-x`, w.clock.now())
  expect((await acquireCpu($, w, 8)).acquired).toBe(true)
  const names = leasesOn(w).map(l => l.name)
  expect(names).not.toContain(old)
  expect(names).toContain(young)
  expect(w.dirs.has(`${v2Dir(w)}/leases/empty-1-x`)).toBe(false)
  expect(cpuOnDisk(w)).toBe(16)
})

test('S3: a lease bridges its 0.3 locks; a running job with no admissions keeps its bridge live past 120 s', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, CAP, 32_768, 2_048)
  expect((await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'long' })).acquired).toBe(true)
  const first = ownerOf(w, 'cpu')
  expect(first?.sessionId).toBe('hardware-lock-v2')
  for (let i = 0; i < 6; i++) await w.clock.advance(30_000)
  const later = ownerOf(w, 'cpu')
  expect(later?.sessionId).toBe('hardware-lock-v2')
  expect(w.clock.now() - Number(later?.heartbeatAt)).toBeLessThan(60_000)
  // A 0.3 session judging staleness would not take it over.
  expect(w.clock.now() - Number(later?.heartbeatAt)).toBeLessThan(120_000)
})

test('S3: an aging bridge (missed heartbeats) is renewed under the guard with a fresh token', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, CAP, 32_768, 2_048)
  await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'long' })
  const token = String(ownerOf(w, 'cpu')?.token)
  bridgeAs(w, 'cpu', token, 45_000)
  await w.clock.advance(30_000)
  const renewed = ownerOf(w, 'cpu')
  expect(renewed?.sessionId).toBe('hardware-lock-v2')
  expect(renewed?.token).not.toBe(token)
  expect(w.clock.now() - Number(renewed?.heartbeatAt)).toBeLessThan(31_000)
})

test('N3/F2: a heartbeat that finds a 0.3 owner in a bridge keeps the lease counted, reports the overlap, and removes nothing of 0.3', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, CAP, 32_768, 2_048)
  await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'long' })
  holdAs(w, 'old', 0, {}, 'cpu')
  await w.clock.advance(30_000)
  expect(leasesOn(w)).toHaveLength(1)
  expect(notes(w).some(n => n.includes('took cpu') && n.includes('overlap'))).toBe(true)
  expect(ownerOf(w, 'cpu')?.sessionId).toBe('old')
  expect(await runCommand($, 'hwlock', 'status')).toContain('overlap   cpu')
})

test('F2: a heartbeat that finds its bridge past STALE_MS restores it under the guard and keeps the lease', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, CAP, 32_768, 2_048)
  await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'long' })
  bridgeAs(w, 'cpu', 'old-token', 125_000)
  await w.clock.advance(30_000)
  expect(leasesOn(w)).toHaveLength(1)
  expect(ownerOf(w, 'cpu')).toMatchObject({ sessionId: 'hardware-lock-v2' })
  expect(ownerOf(w, 'cpu')?.token).not.toBe('old-token')
  expect(notes(w).some(n => n.includes('no longer holds'))).toBe(false)
})

test('F4: a bridge within the safety margin of STALE_MS is not renamed in place; once stale it is taken with the 0.3 protocol', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, CAP, 32_768, 2_048)
  await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'long' })
  const token = String(ownerOf(w, 'cpu')?.token)
  bridgeAs(w, 'cpu', token, 70_000)
  await w.clock.advance(30_000)
  // 100 s old at the beat: inside the margin, left alone.
  expect(ownerOf(w, 'cpu')?.token).toBe(token)
  expect(leasesOn(w)).toHaveLength(1)
  await w.clock.advance(30_000)
  // 130 s old: stale, taken over and made afresh.
  expect(ownerOf(w, 'cpu')?.token).not.toBe(token)
  expect(ownerOf(w, 'cpu')?.sessionId).toBe('hardware-lock-v2')
})

test('design test 6: no probe runs in guard tenure: between taking and releasing the guard only mkdir, move, rmdir and del run', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, CAP, 32_768, 2_048)
  w.answers.gpus = '0, 5 %, 1024 MiB, 24576 MiB'
  const from = w.ran.length
  expect((await lock($, { action: 'acquire', amounts: { cpu: 2, ram: 1_024, vram: 1_024 }, reason: 'x' })).acquired).toBe(true)
  const ran = w.ran.slice(from)
  const take = ran.findIndex(r => /mkdir \S*v2\\guard$/.test(r))
  const release = ran.findIndex((r, i) => i > take && /move \S*v2\\guard \S*stale-release-/.test(r))
  expect(take).toBeGreaterThanOrEqual(0)
  expect(release).toBeGreaterThan(take)
  const inside = ran.slice(take, release + 1)
  expect(inside.every(r => /^cmd \/c (mkdir|move|rmdir|del) /.test(r))).toBe(true)
  expect(ran.slice(0, take).some(r => r.startsWith('powershell') || r.startsWith('nvidia-smi'))).toBe(true)
})

test('interleaved admitters: a rival that commits through the guard while this session waits for it is seen by the decision', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, CAP, 32_768, 2_048)
  // When this session first finds the ledger, 16 cores are free; a rival holds the guard and commits 12 of them.
  guardAs(w, 'rival', 0)
  const p = lock($, { action: 'acquire', amounts: { cpu: 8 }, reason: 'mine' })
  await w.clock.advance(2_000)
  leaseAs(w, 'rival', { cpu: 12 })
  w.dirs.delete(`${v2Dir(w)}/guard`)
  w.files.delete(`${v2Dir(w)}/guard/owner.json`)
  await w.clock.advance(8_000)
  const got = await p
  expect(got.acquired).toBe(false)
  expect(cpuOnDisk(w)).toBe(12)
})

test('N4: a releaser does not remove a bridge another session\'s lease still relies on', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, CAP, 32_768, 2_048)
  await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'mine' })
  leaseAs(w, 'other', { cpu: 3 })
  await lock($, { action: 'release' })
  expect(ownerOf(w, 'cpu')?.sessionId).toBe('hardware-lock-v2')
  expect(leasesOn(w).map(l => l.lease.sessionId)).toEqual(['other'])
})

test('S3 rollback: a set refused by a 0.3 lock on one resource leaves no bridge behind on the others', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, CAP, 32_768, 2_048)
  holdAs(w, 'old', 1_000, {}, 'ram')
  const got = await lock($, { action: 'acquire', amounts: { cpu: 2, ram: 1_024 }, reason: 'set' })
  expect(got.acquired).toBe(false)
  expect(w.dirs.has(`${w.locks}/cpu`)).toBe(false)
  expect(ownerOf(w, 'ram')?.sessionId).toBe('old')
})

test('S3: a young bridge is adopted with its token kept; a lease on GPU 0 bridges gpu and vram', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, CAP, 32_768, 2_048)
  w.answers.gpus = '0, 5 %, 1024 MiB, 24576 MiB'
  leaseAs(w, 'other', { cpu: 1 })
  bridgeAs(w, 'cpu', 'theirs', 10_000)
  expect((await lock($, { action: 'acquire', amounts: { cpu: 2, vram: 2_048 }, reason: 'gpu' })).acquired).toBe(true)
  expect(ownerOf(w, 'cpu')?.token).toBe('theirs')
  expect(ownerOf(w, 'gpu')?.sessionId).toBe('hardware-lock-v2')
  expect(ownerOf(w, 'vram')?.sessionId).toBe('hardware-lock-v2')
})
