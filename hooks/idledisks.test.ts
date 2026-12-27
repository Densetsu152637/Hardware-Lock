import { expect, test } from 'claude-code/testing'

import { MIN, NOW, SID, addWaiter, bash, lock, rig, rowOf, runCommand, shell, waiterFile } from './harness'
import type { World } from './harness'
import { LEASES, guardAs, leaseAs, leasesOn, machineIs, v2Dir } from './leaserig'
import { askFor, disksDo, engineOf, noting, oldLease, pass } from './idlerig'
import type { DiskWork } from './idlerig'
import { capacitiesOf } from './capacity'
import { IDLE_AFTER_MS, IDLE_FLOOR, IDLE_MARGIN, NVME_IDLE_AFTER_MS, USE_WINDOW_MS, advanceUse, busiestOf, countedLeases, mergeUse } from './diskuse'
import type { CountInput, DiskUse } from './diskuse'
import { admit } from './admit'
import { leaseOf } from './admitcore'
import { claimsOf, judgeLedger, waiterRequest } from './queueclaims'
import { fits, ledgerUsed } from './ledger'
import { layout } from './lockfs'
import { detectDisks } from './probes'
import { newCtx } from './state'
import type { Lease, Waiter } from './records'
import { parseSamples } from './samples'

// 0.4.10: a disk lease held for more than five minutes counts for admission only with what the disk was measured to do
// over the last three, plus a margin. The numbers follow what was seen live: 89 of 95 units of an SSD granted, nothing used.

const LONG = { ...LEASES, timeoutMs: 60_000 }
const SSD = { id: 'disk-0', label: 'C:', letters: ['C'], mounts: [], media: 'SSD', bus: 'NVMe' }
const HDD = { id: 'disk-1', label: 'D:', letters: ['D'], mounts: [], media: 'HDD', bus: 'SATA' }
const MIB = 1024
const CAPS = capacitiesOf({ cores: 16, ramTotalMiB: 64 * MIB }, ['disk-0', 'disk-1'], { minFreeRamPercent: 10, minFreeVramMiB: 1024, diskMaxUtil: 95, gpuMaxUtil: 100, cpuMaxUtil: 100, overrides: {} })

/** A lease held for `heldMs` at NOW. */
const held = (id: string, amounts: Record<string, number>, heldMs: number, more: Partial<Lease> = {}): Lease => ({
  ...leaseOf({ sessionId: id, agentId: '', hardware: 'job', reason: '', class: 'job', kind: 'command', shared: false, minutes: 30, reserveMs: 0 }, { amounts, exclusive: [] }, NOW - heldMs), leaseId: id, ...more,
})

/** Evidence for disk `id` at NOW: `loads` in 8 s spans, the last one ending `ageMs` before NOW. */
const evidence = (id: string, loads: readonly number[], ageMs = 0): DiskUse => {
  const end = NOW - ageMs
  return { [id]: { at: end, raw: { ti: 0, tb: 0, read: 1, write: 1, idle: 0 }, spans: loads.map((load, i) => ({ from: end - (loads.length - i) * 8_000, to: end - (loads.length - i - 1) * 8_000, load })) } }
}
const QUIET = Array.from({ length: 25 }, () => 0)
const input = (more: Partial<CountInput> = {}): CountInput => ({ use: evidence('disk-0', QUIET), measured: { 'disk-0': 0, 'disk-1': 0 }, caps: CAPS, disks: [SSD, HDD], now: NOW, ...more })
const sumOn = (leases: readonly Lease[], id: string): number => leases.reduce((n, l) => n + (l.amounts[id] ?? 0), 0)
const SIX = [25, 20, 14, 10, 10, 10]
const seen = (heldMs = 20 * MIN): Lease[] => SIX.map((n, i) => held(`h${i}`, { 'disk-0': n, cpu: 1 }, heldMs))

test('goal 1: six old leases of 89 units on an idle SSD count at their floors; a young one in full; other resources never change', () => {
  const counted = countedLeases(seen(), input())
  expect(sumOn(counted, 'disk-0')).toBe(6 * IDLE_FLOOR)
  expect(sumOn(counted, 'cpu')).toBe(6)
  expect(counted.every(l => (l.amounts['disk-0'] ?? 0) >= IDLE_FLOOR)).toBe(true)
  const young = held('young', { 'disk-0': 25 }, NVME_IDLE_AFTER_MS)
  expect(sumOn(countedLeases([...seen(), young], input()), 'disk-0')).toBe(6 * IDLE_FLOOR + 25)
  // A grant under the floor counts as it is, never more.
  expect(sumOn(countedLeases([held('small', { 'disk-0': 2 }, 20 * MIN), held('big', { 'disk-0': 80 }, 20 * MIN)], input()), 'disk-0')).toBe(IDLE_MARGIN)
})

test('goal 1: what was measured counts, with the margin, up to the grants and never beyond', () => {
  const at = (load: number) => sumOn(countedLeases(seen(), input({ use: evidence('disk-0', [...QUIET, load]) })), 'disk-0')
  expect(at(30.2)).toBe(31 + IDLE_MARGIN)
  expect(at(60)).toBe(60 + IDLE_MARGIN)
  expect(at(100)).toBe(89)
  for (const load of [0, 7, 22, 41, 66, 78]) {
    const counted = countedLeases(seen(), input({ use: evidence('disk-0', [...QUIET, load]) }))
    counted.forEach((l, i) => { expect((l.amounts['disk-0'] ?? 0) <= (SIX[i] ?? 0)).toBe(true) })
  }
})

test('goal 2: no evidence, a short, old or gapped one, or no fresh reading: every lease counts in full', () => {
  const full = (more: Partial<CountInput>) => expect(sumOn(countedLeases(seen(), input(more)), 'disk-0')).toBe(89)
  full({ use: {} })
  full({ use: evidence('disk-0', [0]) })
  full({ use: evidence('disk-0', QUIET.slice(0, 20)) })
  full({ use: evidence('disk-0', QUIET, 11_000) })
  full({ measured: {} })
  // One busy span in the window counts though the newest are quiet; once it is out of the window it does not.
  const spans = (burstAgo: number) => QUIET.map((_, i) => (QUIET.length - i === burstAgo ? 50 : 0))
  expect(busiestOf(evidence('disk-0', spans(20)), 'disk-0', NOW)).toBe(50)
  expect(busiestOf(evidence('disk-0', spans(25)), 'disk-0', NOW)).toBe(0)
})

test('goal 2: counters that fail, stand still, run back or never counted anything are not evidence of an idle disk', () => {
  type Raw = { ti: number; tb: number; read: number; write: number; idle: number }
  const run = (step: (r: Raw, i: number) => Raw, first: Raw = { ti: 0, tb: 0, read: 5e9, write: 5e9, idle: 0 }) => {
    let use: DiskUse = {}, raw = first
    for (let i = 0; i < 40; i++) {
      use = advanceUse(use, { raw: { 'disk-0': raw }, rawAt: NOW + i * 8_000 }, [SSD])
      raw = step(raw, i)
    }
    return busiestOf(use, 'disk-0', NOW + 39 * 8_000)
  }
  const on = (r: Raw, idle: number, bytes = 0): Raw => ({ ti: r.ti + 8, tb: r.tb + 8, read: r.read + bytes, write: r.write, idle: r.idle + idle })
  expect(run(r => on(r, 8))).toBe(0)
  // Every counter stands still, or all but the clock: nothing, or a disk that was never idle.
  expect(run(r => r)).toBeUndefined()
  expect(run(r => on(r, 0))).toBe(100)
  expect(run(r => on(r, 8), { ti: 0, tb: 0, read: 0, write: 0, idle: 0 })).toBeUndefined()
  expect(run((r, i) => (i === 30 ? { ...on(r, 8), read: 0 } : on(r, 8)))).toBeUndefined()
  // A reading missed for a minute could hide a burst in its average.
  const two = advanceUse(advanceUse({}, { raw: { 'disk-0': on({ ti: 0, tb: 0, read: 1, write: 1, idle: 0 }, 8) }, rawAt: NOW }, [SSD]), { raw: { 'disk-0': { ti: 68, tb: 68, read: 1, write: 1, idle: 68 } }, rawAt: NOW + 60_000 }, [SSD])
  expect(two['disk-0']?.spans).toEqual([])
})

test('goal 2: small synced writes keep an SSD busy at a tiny throughput: the busy share is what counts as use', () => {
  // Measured live: 4 KiB synced writes, 8 MB/s and 79 % busy; the throughput share alone reads as idle.
  const raw = (i: number) => ({ 'disk-0': { ti: i * 8, tb: i * 8, read: 1e9, write: 1e9 + i * 8 * 8e6, idle: i * 8 * 0.21 } })
  let use: DiskUse = {}
  for (let i = 0; i < 40; i++) use = advanceUse(use, { raw: raw(i), rawAt: NOW + i * 8_000 }, [SSD])
  expect(Math.round(busiestOf(use, 'disk-0', NOW + 39 * 8_000) ?? 0)).toBe(79)
})

test('goal 4: whole-disk leases, reservations, external holders, mechanical and unknown disks count in full', () => {
  const one = (more: Partial<Lease>, n = 40, disk = 'disk-0', disks = [SSD, HDD]) =>
    sumOn(countedLeases([held('x', { [disk]: n }, 60 * MIN, more)], input({ use: evidence(disk, QUIET), disks })), disk)
  expect(one({})).toBe(IDLE_MARGIN)
  expect(one({ exclusive: ['disk-0'] })).toBe(40)
  expect(one({}, 95)).toBe(95)
  expect(one({ kind: 'reservation' })).toBe(40)
  expect(one({ kind: 'external' })).toBe(40)
  expect(one({}, 40, 'disk-1')).toBe(40)
  expect(one({}, 40, 'disk-0', [{ ...SSD, media: 'unknown media', bus: 'USB' }])).toBe(40)
  expect(one({}, 40, 'disk-0', [])).toBe(40)
})

/** The live situation: six leases of other sessions, 89 of disk-0's 95 units, held for 20 minutes. */
const observed = (w: World, amounts = SIX): string[] => amounts.map((n, i) => oldLease(w, `run${i}`, { 'disk-0': n }, 20 * MIN))

test('replay: 89 of 95 units held by six idle old leases: waiting jobs are admitted once the disk was watched for three minutes', LONG, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 4_096)
  const work: DiskWork = { d0: 0, mb0: 0.1, d1: 0, answers: true }
  disksDo(w, work)
  observed(w)
  w.agents = ['a', 'b', 'c', 'd'].map(id => ({ id, status: 'running' }))
  for (const { id } of w.agents) expect((await askFor($, w, { 'disk-0': 20 }, id)).acquired).toBe(false)
  await pass(w, 2 * MIN)
  expect(leasesOn(w)).toHaveLength(6)
  await pass(w, 2 * MIN)
  // 30 counted for the six: 65 free, three of the four fit; the fourth waits, as the three count in full.
  const mine = leasesOn(w).filter(l => l.lease.sessionId === 'sess-me')
  expect(mine.map(l => l.lease.agentId).sort()).toEqual(['a', 'b', 'c'])
  const row = rowOf(await lock($, { action: 'status' }), 'disk-0')
  expect(row).toMatchObject({ used: 149, counted: 6 * IDLE_FLOOR + 60, measured: 0, busiestLast3Min: 0 })
  // Each holder's own grant stays its own.
  expect(leasesOn(w).filter(l => l.lease.sessionId.startsWith('run')).map(l => l.lease.amounts['disk-0'])).toEqual(SIX)
  expect(row?.holders.find((h: any) => h.sessionId === 'run0')).toMatchObject({ amount: 25, counted: IDLE_FLOOR })
  expect(await runCommand($, 'hwlock', 'status')).toContain('149/95 load granted · 90 counted')
})

test('goal 3: a burst after an idle phase stops new admissions at the next reading, and no lease is taken away', LONG, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 4_096)
  const work: DiskWork = { d0: 0, mb0: 0.1, d1: 0, answers: true }
  disksDo(w, work)
  observed(w)
  expect((await askFor($, w, { 'disk-0': 80 }, 'first')).acquired).toBe(false)
  await lock($, { action: 'release', agentId: 'first' })
  await pass(w, 4 * MIN)
  expect((await askFor($, w, { 'disk-0': 10 }, 'idle')).acquired).toBe(true)
  await lock($, { action: 'release', agentId: 'idle' })
  Object.assign(work, { d0: 0.9, mb0: 1_500 })
  await pass(w, 12_000)
  const got = await askFor($, w, { 'disk-0': 10 }, 'late')
  expect(got.acquired).toBe(false)
  expect(leasesOn(w)).toHaveLength(6)
  // It stays so while the burst is in the window, though the newest readings are quiet again.
  Object.assign(work, { d0: 0, mb0: 0.1 })
  await pass(w, 1 * MIN)
  expect((await askFor($, w, { 'disk-0': 10 }, 'late')).acquired).toBe(false)
})

test('goal 2: readings that stop coming leave everything as strict as before', LONG, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 4_096)
  const work: DiskWork = { d0: 0, mb0: 0.1, d1: 0, answers: true }
  disksDo(w, work)
  observed(w)
  expect((await askFor($, w, { 'disk-0': 80 }, 'first')).acquired).toBe(false)
  await lock($, { action: 'release', agentId: 'first' })
  await pass(w, 4 * MIN)
  expect(rowOf(await lock($, { action: 'status' }), 'disk-0')?.counted).toBe(6 * IDLE_FLOOR)
  work.answers = false
  await pass(w, 40_000)
  expect(rowOf(await lock($, { action: 'status' }), 'disk-0')).toMatchObject({ used: 89, counted: 89 })
  expect((await askFor($, w, { 'disk-0': 10 }, 'late')).acquired).toBe(false)
  // The counters answer again after a gap: one reading is not a window.
  work.answers = true
  await pass(w, 20_000)
  expect((await askFor($, w, { 'disk-0': 10 }, 'late')).acquired).toBe(false)
})

test('goal 4: an idle mechanical disk stays as strict as before', LONG, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 4_096)
  disksDo(w, { d0: 0, mb0: 0.1, d1: 0, answers: true })
  for (const [i, n] of SIX.entries()) oldLease(w, `run${i}`, { 'disk-1': n }, 20 * MIN)
  expect((await askFor($, w, { 'disk-1': 10 }, 'a')).acquired).toBe(false)
  await pass(w, 4 * MIN)
  expect((await askFor($, w, { 'disk-1': 10 }, 'a')).acquired).toBe(false)
  expect(rowOf(await lock($, { action: 'status' }), 'disk-1')).toMatchObject({ used: 89, counted: 89 })
})

/** A session that has watched disk-0 idle under the six leases for long enough. */
const watched = async ($: Parameters<typeof lock>[0], w: World): Promise<void> => {
  machineIs(w, 24, 65_536, 4_096)
  disksDo(w, { d0: 0, mb0: 0.1, d1: 0, answers: true })
  observed(w)
  await askFor($, w, { 'disk-0': 90 }, 'first')
  await lock($, { action: 'release', agentId: 'first' })
  await pass(w, 4 * MIN)
}

test('goal 5: two that ask at once, in one session: only what fits is given', LONG, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await watched($, w)
  const both = Promise.all([askFor($, w, { 'disk-0': 40 }, 'a'), askFor($, w, { 'disk-0': 40 }, 'b')])
  await w.clock.advance(3_000)
  expect((await both).filter(r => r.acquired)).toHaveLength(1)
})

test('goal 5: another session takes the room while this one waits for the guard: it is seen, in full, and this one is refused', LONG, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await watched($, w)
  // The rival commits after this session took its readings and before it has the guard.
  guardAs(w, 'rival')
  const mine = lock($, { action: 'acquire', amounts: { 'disk-0': 40 }, reason: 'mine' })
  await w.clock.advance(500)
  leaseAs(w, 'rival', { 'disk-0': 40 })
  w.files.delete(`${v2Dir(w)}/guard/owner.json`)
  w.dirs.delete(`${v2Dir(w)}/guard`)
  await w.clock.advance(3_000)
  expect((await mine).acquired).toBe(false)
  expect(leasesOn(w).filter(l => l.lease.amounts['disk-0'] === 40)).toHaveLength(1)
})

test('goal 5: two sessions decide at the same moment on the same room: the guard lets one have it', LONG, async ($, on) => {
  const noted = noting(on)
  shell(on)
  const w = await rig($, noted.on)
  await watched($, w)
  // Two sessions as two processes have them: each its own state and lock chain, one lock folder.
  const twins = ['one', 'two'].map(sessionId => ({ sessionId, c: newCtx(), engine: engineOf(w, noted.handlers) }))
  const run = Promise.all(twins.map(async ({ sessionId, c, engine }) => {
    const l = await layout(c, engine)
    await detectDisks(c, engine, l, 'fresh')
    return admit(c, engine, l, {
      who: { sessionId, agentId: '' }, ids: ['disk-0'], want: { kind: 'tool', amounts: { 'disk-0': 40 }, exclusive: false, shares: c.cfg.shares }, deadline: w.clock.now() + 8_000,
      info: { sessionId, agentId: '', hardware: 'job', reason: '', kind: 'tool', shared: false, minutes: 30, reserveMs: 0 },
    })
  }))
  await w.clock.advance(10_000)
  const got = await run
  expect(got.filter(r => r.ok)).toHaveLength(1)
  expect(got.find(r => !r.ok)).toMatchObject({ kind: 'refused', short: [{ id: 'disk-0', free: 25, need: 40 }] })
  expect(leasesOn(w).filter(l => l.lease.amounts['disk-0'] === 40)).toHaveLength(1)
})

/** Another session's waiter for `n` units of disk-0 since `forMs`. */
const waits = (w: World, id: string, forMs: number, n: number, more: Partial<Waiter> = { idleShares: true }): void => {
  addWaiter(w, id, w.clock.now() - forMs, w.clock.now(), ['disk-0'])
  const path = `${w.waiters}/${id}.json`
  w.files.set(path, JSON.stringify({ ...JSON.parse(w.files.get(path) ?? '{}'), amounts: { 'disk-0': n }, ...more }))
}

test('goal 5: the freed room goes to who waited longest, and a large request waiting over five minutes is not passed by small ones', LONG, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await watched($, w)
  // 65 units are free. A waiter ahead that fits claims them: a later request gets only what it leaves.
  waits(w, 'ahead', 1 * MIN, 50)
  expect((await askFor($, w, { 'disk-0': 20 }, 'a')).acquired).toBe(false)
  expect((await askFor($, w, { 'disk-0': 10 }, 'a')).acquired).toBe(true)
  await lock($, { action: 'release', agentId: 'a' })
  // 80 do not fit now; over five minutes in line it reserves them, under it small ones pass.
  waits(w, 'ahead', 1 * MIN, 80)
  expect((await askFor($, w, { 'disk-0': 10 }, 'a')).acquired).toBe(true)
  await lock($, { action: 'release', agentId: 'a' })
  waits(w, 'ahead', 6 * MIN, 80)
  const small = await askFor($, w, { 'disk-0': 10 }, 'a')
  expect(small.acquired).toBe(false)
  expect(small.holders[0]).toMatchObject({ resource: 'disk-0', queuedFor: { sessionId: 'ahead' } })
})

test('goal 8: a samples file an older version writes, without the record, neither breaks nor fakes the evidence', LONG, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await watched($, w)
  const file = `${v2Dir(w)}/samples.json`
  const strip = () => { const { diskUse, ...old } = JSON.parse(w.files.get(file) ?? '{}'); w.files.set(file, JSON.stringify(old)); return diskUse }
  expect(Object.keys(strip())).toContain('disk-0')
  // This session carries the record on from the counters in the older version's samples.
  for (let i = 0; i < 6; i++) { await pass(w, 8_000); strip() }
  expect(rowOf(await lock($, { action: 'status' }), 'disk-0')?.counted).toBe(6 * IDLE_FLOOR)
  // What an older version reads of ours: the same fields as ever, the grants in the lease records untouched.
  expect(leasesOn(w).map(l => l.lease.amounts['disk-0'])).toEqual(SIX)
})

test('goal 8: the evidence survives the file, and a damaged one is no evidence', () => {
  const file = (diskUse: unknown) => parseSamples(JSON.stringify({ at: NOW, derived: { mem: {}, load: {} }, baseline: {}, probes: [], diskUse }))?.diskUse
  const good = evidence('disk-0', QUIET)
  expect(file(good)).toEqual(good)
  const bad = structuredClone(good)
  bad['disk-0']?.spans.splice(5, 3)
  expect(file(bad)).toEqual({})
  expect(file({ 'disk-0': { at: NOW, spans: [] } })).toEqual({})
  expect(file('x')).toEqual({})
  expect(mergeUse(good, evidence('disk-0', [9], 60_000), [SSD])).toEqual(good)
  expect(USE_WINDOW_MS < IDLE_AFTER_MS).toBe(true)
})

test('0.4.12: an NVMe lease counts by measured use after 20 seconds; every other disk keeps its rule', () => {
  const four = (heldMs: number) => [1, 2, 3, 4].map(i => held(`n${i}`, { 'disk-0': 20 }, heldMs))
  const on = (more: object, heldMs: number, load = 0) => sumOn(countedLeases(four(heldMs), input({ disks: [{ ...SSD, ...more }], use: evidence('disk-0', [...QUIET, load]) })), 'disk-0')
  expect(on({}, NVME_IDLE_AFTER_MS)).toBe(80)
  expect(on({}, NVME_IDLE_AFTER_MS + 1)).toBe(4 * IDLE_FLOOR)
  // A disk that is really saturated still counts in full.
  expect(on({}, NVME_IDLE_AFTER_MS + 1, 90)).toBe(80)
  expect(on({ bus: 'SATA' }, IDLE_AFTER_MS)).toBe(80)
  expect(on({ bus: 'SATA' }, IDLE_AFTER_MS + 1)).toBe(4 * IDLE_FLOOR)
  for (const more of [{ media: 'HDD', bus: 'SATA' }, { media: 'Unspecified', bus: undefined }, { media: 'HDD', bus: 'NVMe' }]) expect(on(more, 60 * MIN)).toBe(80)
  // A disk nobody detected (a network drive, say).
  expect(sumOn(countedLeases(four(60 * MIN), input({ disks: [] })), 'disk-0')).toBe(80)
})

test('0.4.12: behind a waiter of 0.4.10 or 0.4.11 with a claim, an NVMe disk keeps that version\'s 5 minutes', () => {
  const active = [1, 2, 3].map(i => held(`n${i}`, { 'disk-0': 25 }, 2 * MIN))
  const judged = (waiter: Partial<Waiter>) => judgeLedger({
    waiters: [{ ...waiterOf('waits', NOW - 6 * MIN, 40, NOW, true), ...waiter }], me: 'me', ids: ['disk-0'], now: NOW, caps: CAPS, exempt: [],
    active, count: input(), sampledIds: [], ledger: { caps: CAPS, locked: [] },
  })
  expect(judged({}).used['disk-0']).toBe(75)
  expect(judged({ askedAt: NOW }).used['disk-0']).toBe(3 * IDLE_FLOOR)
  expect(judged({ registeredAt: NOW - MIN }).used['disk-0']).toBe(3 * IDLE_FLOOR)
})

/** A waiter for `n` units of disk-0 in line since `at`. */
const waiterOf = (id: string, at: number, n: number, now: number, isNew: boolean): Waiter =>
  ({ sessionId: id, agentId: '', hardware: 'job', reason: '', resources: ['disk-0'], registeredAt: at, heartbeatAt: now, amounts: { 'disk-0': n }, ...(isNew ? { idleShares: true } : {}) })

/**
 * Four hours of an idle SSD, minute by minute: the six leases, each ending in turn, 30-minute jobs, and a new request for
 * 20 units every `everyMin`, all of 0.4.10 sessions; one waiter for `need` units, first in line, that sees only the full
 * grants when it is `older`. Returns when it was served (minutes) and how many jobs were admitted before.
 */
const servedAfter = (need: number, everyMin: number, older: boolean): { at?: number; passed: number } => {
  const end = NOW + 240 * MIN
  let leases = SIX.map((n, i) => ({ lease: held(`h${i}`, { 'disk-0': n }, (28 - i * 4) * MIN), until: NOW + (2 + i * 4) * MIN }))
  let line = [waiterOf('waits', NOW - 1, need, NOW, !older)]
  let passed = 0
  for (let now = NOW, minute = 0; now < end; now += MIN, minute++) {
    leases = leases.filter(l => l.until > now)
    if (minute % everyMin === 0) line.push(waiterOf(`j${minute}`, now, 20, now, true))
    line = line.map(w => ({ ...w, heartbeatAt: now }))
    for (const w of [...line]) {
      const active = leases.map(l => l.lease)
      const use = { 'disk-0': { ...evidence('disk-0', QUIET)['disk-0']!, at: now, spans: QUIET.map((load, i) => ({ from: now - (25 - i) * 8_000, to: now - (24 - i) * 8_000, load })) } }
      const q = { waiters: line, me: w.sessionId, ids: ['disk-0'], now, caps: CAPS, exempt: [] }
      const fullUsed = ledgerUsed(active, CAPS, [])
      const { used, claims } = w.idleShares
        ? judgeLedger({ ...q, active, count: input({ now, use }), sampledIds: [], ledger: { caps: CAPS, locked: [] } })
        : { used: fullUsed, claims: claimsOf({ ...q, used: fullUsed, leases: active }) }
      if (!fits({ req: waiterRequest(w, CAPS), used, claimed: claims.claimed, caps: CAPS, live: {} }).ok) continue
      if (w.sessionId === 'waits') return { at: minute, passed }
      passed++
      line = line.filter(x => x !== w)
      leases.push({ lease: { ...held(w.sessionId, { 'disk-0': 20 }, 0), acquiredAt: now }, until: now + 30 * MIN })
    }
  }
  return { passed }
}

test('goal 5, 8: a waiter of an older session at the head is served in bounded time while newer sessions keep asking', () => {
  for (const every of [3, 5]) {
    for (const need of [20, 40, 60, 90]) {
      const got = servedAfter(need, every, true)
      // At most its five minutes of being passed, then the longest job admitted by then has to end.
      expect(got.at ?? 999, `${need} units, one request every ${every} min`).toBeLessThan(5 + 30 + 2)
      expect(got.passed).toBeLessThan(6)
    }
  }
  // A waiter of this version sees the idle shares itself.
  expect(servedAfter(60, 3, false)).toEqual({ at: 0, passed: 0 })
})

test('goal 5, 8: while an older session waits with a claim, the disk counts in full for those behind it, and status says why', LONG, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await watched($, w)
  // It waits for less than five minutes and cannot run by the full grants: it may still be passed, as before.
  waits(w, 'older', 1 * MIN, 20, {})
  expect((await askFor($, w, { 'disk-0': 10 }, 'a')).acquired).toBe(true)
  await lock($, { action: 'release', agentId: 'a' })
  waits(w, 'older', 6 * MIN, 20, {})
  expect((await askFor($, w, { 'disk-0': 5 }, 'a')).acquired).toBe(false)
  await lock($, { action: 'release', agentId: 'a' })
  expect(rowOf(await lock($, { action: 'status' }), 'disk-0')).toMatchObject({ used: 89, counted: 89, countedInFullFor: 'a waiter of a session before 0.4.10' })
  expect(await runCommand($, 'hwlock', 'status')).toContain('count in full while a waiter of a session before 0.4.10 is in line')
  // The same waiter of a 0.4.10 session holds back its 20 units and no more.
  waits(w, 'older', 6 * MIN, 20)
  expect((await askFor($, w, { 'disk-0': 10 }, 'a')).acquired).toBe(true)
  expect(rowOf(await lock($, { action: 'status' }), 'disk-0')).toMatchObject({ used: 99, counted: 6 * IDLE_FLOOR + 10 })
})

test('goal 8: what this session writes into line says that it counts idle shares', LONG, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 4_096)
  oldLease(w, 'run0', { 'disk-0': 89 }, 1 * MIN)
  expect((await askFor($, w, { 'disk-0': 20 }, '')).acquired).toBe(false)
  await w.clock.advance(1_000)
  expect(waiterFile(w, SID)).toMatchObject({ idleShares: true, amounts: { 'disk-0': 20 } })
})

test('goal 1: a build that starts inside an old tool lease counts in full again from its start', LONG, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 4_096)
  disksDo(w, { d0: 0, mb0: 0.1, d1: 0, answers: true })
  expect((await askFor($, w, { cpu: 4, ram: 8_000, 'disk-0': 60 }, '')).acquired).toBe(true)
  const counted = async () => rowOf(await lock($, { action: 'status' }), 'disk-0')?.counted
  await pass(w, 8 * MIN)
  expect(await counted()).toBe(1 + IDLE_MARGIN)
  // What needs no disk leaves it so; a build is noted before it runs.
  const run = bash($, 'cargo build -j 2')
  await w.clock.advance(5_000)
  expect((await run).deny).toBeUndefined()
  expect(await counted()).toBe(60)
  expect((await askFor($, w, { 'disk-0': 40 }, 'other')).acquired).toBe(false)
  await lock($, { action: 'release', agentId: 'other' })
  // The lease's own record keeps its published fields, also after a heartbeat.
  await pass(w, 10_000)
  const mine = leasesOn(w).find(l => l.lease.sessionId === SID)
  expect(mine?.lease.usedAt).toBeUndefined()
  expect(await counted()).toBe(60)
  // On this NVMe disk 20 seconds after the build's start are enough.
  await pass(w, 40_000)
  expect(await counted()).toBe(1 + IDLE_MARGIN)
  // A note that cannot be read is no proof of anything: in full.
  w.files.set(`${v2Dir(w)}/leases/${mine?.name}/used.json`, 'x')
  expect(await counted()).toBe(60)
})

test('goal 2, 8: the empty record of a session that has just started does not wipe the evidence of the others', () => {
  const raw = (s: number) => ({ ti: s, tb: s, read: 1e9, write: 1e9, idle: s })
  let use: DiskUse = {}
  for (let i = 0; i <= 30; i++) use = advanceUse(use, { raw: { 'disk-0': raw(i * 8) }, rawAt: NOW + i * 8_000 }, [SSD])
  const at = NOW + 246_000
  const late = (more: Partial<DiskUse[string]> = {}, when = at): DiskUse => ({ 'disk-0': { at: when, raw: raw((when - NOW) / 1000), spans: [], ...more } })
  for (const both of [mergeUse(use, late(), [SSD]), mergeUse(late(), use, [SSD])]) {
    expect(busiestOf(both, 'disk-0', at)).toBe(0)
    expect(both['disk-0']?.at).toBe(at)
  }
  // What the newer record saw since then is kept, not averaged away.
  expect(busiestOf(mergeUse(use, late({ spans: [{ from: at - 4_000, to: at, load: 70 }] }), [SSD]), 'disk-0', at)).toBe(70)
  // Too long a gap, or counters that do not follow on: nothing to join, and no evidence.
  expect(busiestOf(mergeUse(use, late({}, NOW + 280_000), [SSD]), 'disk-0', NOW + 280_000)).toBeUndefined()
  expect(busiestOf(mergeUse(use, late({ raw: { ...raw(246), read: 0 } }), [SSD]), 'disk-0', at)).toBeUndefined()
})

test('goal 9: a command refused as busy is in line for what it asked, not for the whole of each resource', LONG, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 65_536, 4_096)
  // Every process takes a second: the claim is given up before an admission could say what it asked for.
  w.slowProcess = 3_000
  const run = bash($, 'cargo build -j 2')
  await w.clock.advance(30_000)
  expect((await run).deny).toContain('was busy and could not be checked in time')
  w.slowProcess = 0
  await w.clock.advance(1_000)
  const amounts = (waiterFile(w, SID)?.amounts ?? {}) as Record<string, unknown>
  expect(amounts.cpu).toBe(2)
  expect(Object.values(amounts)).not.toContain('all')
})

test('goal 9: a session that is reloaded stays in line for what it asked, is served that, and holds up nobody beyond it', LONG, async ($, on) => {
  shell(on)
  const w = await rig($, on, { start: false })
  machineIs(w, 24, 65_536, 4_096)
  const other = leaseAs(w, 'other', { cpu: 4, 'disk-0': 90 })
  addWaiter(w, SID, w.clock.now() - 6 * MIN, w.clock.now(), ['cpu', 'disk-0'])
  const file = `${w.waiters}/${SID}.json`
  w.files.set(file, JSON.stringify({ ...JSON.parse(w.files.get(file) ?? '{}'), amounts: { cpu: 2, 'disk-0': 20 }, jobs: 2 }))
  await $.session.start({ source: 'resume', cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  await pass(w, 40_000)
  // Its entry was written again by this session's polls, with its place and its request.
  expect(waiterFile(w, SID)).toMatchObject({ idleShares: true, registeredAt: NOW - 6 * MIN, amounts: { cpu: 2, 'disk-0': 20 }, jobs: 2 })
  // As an aged waiter it reserves its two cores, and no more: somebody else's small request runs beside it.
  expect((await askFor($, w, { cpu: 1 }, 'small')).acquired).toBe(true)
  // Room for the request, not for the whole of each resource: it is served.
  w.files.set(`${v2Dir(w)}/leases/${other}/lease.json`, JSON.stringify({ ...leasesOn(w).find(l => l.name === other)?.lease, amounts: { cpu: 4, 'disk-0': 10 } }))
  await pass(w, 20_000)
  expect(leasesOn(w).find(l => l.lease.sessionId === SID && l.lease.agentId === '')?.lease).toMatchObject({ kind: 'reservation', amounts: { cpu: 2, 'disk-0': 20 } })
  expect(waiterFile(w, SID)).toBeUndefined()
})

for (const reason of ['prompt_input_exit', 'other', 'resume', 'clear']) {
  test(`goal 9: a session that ends (${reason}) leaves the line, and a resume does not bring its place back`, LONG, async ($, on) => {
    const w = await rig($, on)
    machineIs(w, 24, 65_536, 4_096)
    leaseAs(w, 'other', { cpu: 23 })
    expect((await askFor($, w, { cpu: 4 }, '')).queued).toBe(true)
    await pass(w, 20_000)
    expect(waiterFile(w, SID)).toMatchObject({ amounts: { cpu: 4 } })
    await $.session.end({ sessionId: SID, reason } as never)
    await w.clock.advance(3_000)
    await $.session.start({ source: 'resume', cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await pass(w, 40_000)
    expect(waiterFile(w, SID)).toBeUndefined()
  })
}

for (const [minutes, kept] of [[19, true], [21, false]] as const) {
  test(`goal 9: a session resumed ${minutes} minutes after a crash ${kept ? 'keeps' : 'has lost'} its place`, LONG, async ($, on) => {
    const w = await rig($, on, { start: false })
    machineIs(w, 24, 65_536, 4_096)
    leaseAs(w, 'other', { cpu: 23 })
    const registeredAt = w.clock.now() - 30 * MIN
    addWaiter(w, SID, registeredAt, w.clock.now() - minutes * MIN)
    await $.session.start({ source: 'resume', cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
    await pass(w, 40_000)
    if (kept) expect(waiterFile(w, SID)).toMatchObject({ registeredAt })
    else expect(waiterFile(w, SID)).toBeUndefined()
  })
}

test('goal 1: noting that a build starts inside its own lease never costs the build its start, however slow or failing the note is', LONG, async ($, on) => {
  const seen = shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 4_096)
  disksDo(w, { d0: 0, mb0: 0.1, d1: 0, answers: true })
  expect((await askFor($, w, { cpu: 4, ram: 20_000, 'disk-0': 60 }, '')).acquired).toBe(true)
  const counted = async () => rowOf(await lock($, { action: 'status' }), 'disk-0')?.counted
  const slowRun = async (processMs: number) => {
    await pass(w, 8 * MIN)
    expect(await counted()).toBe(1 + IDLE_MARGIN)
    w.slowProcess = processMs
    const before = seen.ran.length
    const run = bash($, 'cargo build -j 2')
    await w.clock.advance(30_000)
    expect((await run).deny).toBeUndefined()
    expect(seen.ran).toHaveLength(before + 1)
    w.slowProcess = 0
  }
  // Slow: the note arrives behind the build.
  await slowRun(5_000)
  expect(await counted()).toBe(60)
  // Failing at every try: the build runs too, and the measured load alone holds its share.
  w.failMovesOnto = '/used.json'
  await slowRun(2_000)
  w.failMovesOnto = undefined
  await pass(w, 4 * MIN)
  expect(await counted()).toBe(1 + IDLE_MARGIN)
  // It is noted again as soon as it can be.
  const again = bash($, 'cargo build -j 2')
  await w.clock.advance(5_000)
  expect((await again).deny).toBeUndefined()
  expect(await counted()).toBe(60)
})
