import { expect, test } from 'claude-code/testing'

import { bash, lock, rig, shell } from './harness'
import type { World } from './harness'
import { LEASES, leasesOn, machineIs, v2Dir } from './leaserig'
import { classify, compileRules } from './resources'
import { planOf } from './plan'
import { MAX_ENTRIES, attribute, emptyProfiles, factorOf, learned, p90, parseProfiles, profileKey, resetProfiles, runOf } from './profiles'
import { intervalIntact } from './profilesio'

// Lease mode (S7): learned profiles. Solo intervals give full samples, shared ones only raise; a run is the p90 of its
// samples over its prior (the peak for RAM); after 3 runs the estimate follows the measurement with 20 % headroom, never
// below the floor.

const run = (factor: number, raiseOnly = false) => ({ key: 'bulk io|disk-1', factor, raiseOnly })

test('A7 pure: three solo runs move the estimate; before them the prior applies; the floor holds', () => {
  const one = learned(emptyProfiles(), run(0.25), 1)
  expect(factorOf(one, 'bulk io', 'disk-1')).toBe(1)
  const three = [run(0.25), run(0.25)].reduce((p, r) => learned(p, r, 2), one)
  expect(three.entries['bulk io|disk-1']).toMatchObject({ n: 3 })
  expect(factorOf(three, 'bulk io', 'disk-1')).toBeLessThan(0.31)
  expect(factorOf(three, 'bulk io', 'disk-1')).toBeGreaterThan(0.29)
  const tiny = [run(0.01), run(0.01), run(0.01)].reduce((p, r) => learned(p, r, 3), emptyProfiles())
  expect(factorOf(tiny, 'bulk io', 'disk-1')).toBe(0.25)
})

test('A7 pure: shared samples only raise an estimate, never lower it', () => {
  const base = learned(emptyProfiles(), run(0.5), 1)
  expect(learned(base, run(0.3, true), 2)).toEqual(base)
  expect(learned(base, run(0.9, true), 2).entries['bulk io|disk-1']?.f).toBeGreaterThan(0.5)
  expect(attribute({ measured: 50, baseline: 10, estimate: 30, sumEstimates: 60, solo: false })).toBeNull()
  expect(attribute({ measured: 90, baseline: 10, estimate: 30, sumEstimates: 60, solo: false })).toEqual({ value: 40, raiseOnly: true })
  expect(attribute({ measured: 30, baseline: 10, estimate: 80, sumEstimates: 80, solo: true })).toEqual({ value: 20, raiseOnly: false })
})

test('A7 pure: a run is the p90 of at least two samples over its prior', () => {
  expect(p90([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toBe(9)
  expect(runOf('c', 'disk-1', { values: [20], raiseOnly: [false] }, 80)).toBeNull()
  expect(runOf('c', 'disk-1', { values: [20, 24], raiseOnly: [false, false] }, 80)).toMatchObject({ factor: 0.3, raiseOnly: false })
})

test('0.4.3 pure: a RAM run is its peak sample; other resources keep the p90', () => {
  const values = [500, 500, 500, 500, 500, 500, 500, 500, 500, 500, 4000]
  const track = { values, raiseOnly: values.map(() => false) }
  expect(runOf('c', 'ram', track, 2000)?.factor).toBe(2)
  expect(runOf('c', 'vram', track, 2000)?.factor).toBe(0.25)
  expect(runOf('c', 'disk-1', track, 2000)?.factor).toBe(0.25)
})

test('0.4.3 pure: RAM entries learned from the p90 are dropped; RAM learns under its own @peak key', () => {
  expect(profileKey('cargo', 'ram')).toBe('cargo|ram@peak')
  expect(profileKey('cargo', 'vram')).toBe('cargo|vram')
  const old = '{"v":1,"entries":{"cargo|ram":{"f":1.7,"n":9,"at":1},"cargo|cpu":{"f":0.8,"n":9,"at":1},"x|ram@peak":{"f":1,"n":3,"at":1}}}'
  expect(Object.keys(parseProfiles(old).entries).sort()).toEqual(['cargo|cpu', 'x|ram@peak'])
  const now = learned(emptyProfiles(), { key: profileKey('cargo', 'ram'), factor: 2, raiseOnly: false }, 1)
  expect(Object.keys(parseProfiles(JSON.stringify(now)).entries)).toEqual(['cargo|ram@peak'])
  const three = [1, 2, 3].reduce(p => learned(p, { key: profileKey('cargo', 'ram'), factor: 2, raiseOnly: false }, 1), emptyProfiles())
  expect(Math.abs(factorOf(three, 'cargo', 'ram') - 2.4)).toBeLessThan(1e-9)
})

test('0.4.3 pure: an interval is attributed only while every lease its sample saw is still active', () => {
  expect(intervalIntact(['a', 'b'], ['a', 'b', 'c'])).toBe(true)
  expect(intervalIntact(['a', 'b'], ['a'])).toBe(false)
  expect(intervalIntact(undefined, ['a'])).toBe(true)
})

test('S7: the store keeps at most 256 entries (the least recently updated go); a corrupt file reads as empty; reset by class', () => {
  const many = Array.from({ length: MAX_ENTRIES + 5 }, (_, i) => i).reduce((p, i) => learned(p, { key: `c${i}|disk-1`, factor: 1, raiseOnly: false }, i), emptyProfiles())
  expect(Object.keys(many.entries)).toHaveLength(MAX_ENTRIES)
  expect(many.entries['c0|disk-1']).toBeUndefined()
  expect(parseProfiles('{ not json')).toEqual(emptyProfiles())
  expect(parseProfiles('{"v":7,"entries":{}}')).toEqual(emptyProfiles())
  const two = learned(learned(emptyProfiles(), { key: 'a|cpu', factor: 1, raiseOnly: false }, 1), { key: 'b|cpu', factor: 1, raiseOnly: false }, 1)
  expect(Object.keys(resetProfiles(two, 'a').entries)).toEqual(['b|cpu'])
})

/** Disk counters integrated over time from a busy share that changes as the test sets it. */
const diskModel = (w: World) => {
  const state = { busy: 0, t: 1000, idle: 0, last: w.clock.now() }
  w.perfAt = now => {
    const dt = (now - state.last) / 1000
    state.idle += dt * (1 - state.busy)
    state.t += dt
    state.last = now
    const disk = (n: number) => ({ name: `${n} X:`, idle: state.idle * 1e7, read: 0, write: 0, sys: state.t * 1e7, perf: state.t * 1e7, freq: 1e7 })
    return JSON.stringify({ ramFreeKb: 30 * 1024 * 1024, ramTotalKb: 32 * 1024 * 1024, cpu: 5, disks: [disk(0), disk(1)] })
  }
  return state
}

/** One run of a bulk copy on disk-1 that keeps it `busy` (0-1) for about two minutes, then is released. */
async function copyRun($: Parameters<typeof lock>[0], w: World, model: { busy: number }, busy: number): Promise<number> {
  const started = bash($, 'robocopy D:\\src E:\\dst /e', 'Bash', { run_in_background: true })
  await w.clock.advance(3_000)
  await started
  const granted = Number(leasesOn(w)[0]?.lease.amounts['disk-1'])
  model.busy = busy
  for (let i = 0; i < 5; i++) await w.clock.advance(30_000)
  model.busy = 0
  await lock($, { action: 'release' })
  await w.clock.advance(20_000)
  return granted
}

test('A7: after three solo runs of a disk-heavy class its estimate follows the measurement, shared by the lock folder', { ...LEASES, timeoutMs: 20_000 }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const model = diskModel(w)
  await w.clock.advance(10_000)
  const grants = []
  for (let i = 0; i < 4; i++) grants.push(await copyRun($, w, model, 0.2))
  expect(grants.slice(0, 3)).toEqual([80, 80, 80])
  // Measured about 20 of the prior 80: factor about 0.25, estimate about 80 × 0.25 × 1.2 = 24 (sample edges add a little).
  expect(grants[3]).toBeGreaterThanOrEqual(24)
  expect(grants[3]).toBeLessThanOrEqual(27)
  const store = JSON.parse(w.files.get(`${v2Dir(w)}/profiles.json`) ?? '{}')
  expect(store.entries['bulk io|disk-1']).toMatchObject({ n: 4 })
})

test('A7: with learning off nothing is learned and the priors apply', { options: { lockModel: 'leases', learn: 'off' }, timeoutMs: 20_000 }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const model = diskModel(w)
  await w.clock.advance(10_000)
  for (let i = 0; i < 3; i++) await copyRun($, w, model, 0.2)
  expect(await copyRun($, w, model, 0.2)).toBe(80)
  expect(w.files.has(`${v2Dir(w)}/profiles.json`)).toBe(false)
})

test('S8 pure: memory floors at 0.5 and cpu at 0.25; an elastic class learns one factor across j', () => {
  const learnt = (key: string, f: number) => [1, 2, 3].reduce(p => learned(p, { key, factor: f, raiseOnly: false }, 1), emptyProfiles())
  expect(factorOf(learnt('cargo|ram@peak', 0.1), 'cargo', 'ram')).toBe(0.5)
  expect(factorOf(learnt('cargo|cpu', 0.1), 'cargo', 'cpu')).toBe(0.25)
  const p = learnt('cargo|ram@peak', 0.5)
  const caps = { cpu: { cap: 16, unit: 'core', mutex: false }, ram: { cap: 29_000, unit: 'MiB', total: 32_768, mutex: false } }
  const demand = classify('cargo build -j 8', compileRules([]), { builds: true }).demands
  const at8 = planOf({ kind: 'rules', demands: demand, adjustJobs: false }, ['cpu', 'ram'], caps, p)
  expect(at8.fixed?.amounts.ram).toBe(Math.ceil((1024 + 768 * 8) * 0.6))
  expect(at8.fixed?.priors?.ram).toBe(1024 + 768 * 8)
})

/** One background npm build that uses `extraMiB` of RAM above the outside use for about two minutes, then is released. */
async function npmRun($: Parameters<typeof lock>[0], w: World, extraMiB: number): Promise<number> {
  const started = bash($, 'npm run build', 'Bash', { run_in_background: true })
  await w.clock.advance(3_000)
  await started
  const granted = Number(leasesOn(w)[0]?.lease.amounts.ram)
  machineIs(w, 16, 32_768, 2_048 + extraMiB)
  for (let i = 0; i < 5; i++) await w.clock.advance(30_000)
  machineIs(w, 16, 32_768, 2_048)
  await lock($, { action: 'release' })
  await w.clock.advance(20_000)
  return granted
}

/** One npm build using `baseMiB` above outside use for five minutes, with a `spikeMiB` link-like spike of 17 s in it. */
async function spikyRun($: Parameters<typeof lock>[0], w: World, baseMiB: number, spikeMiB: number): Promise<number> {
  const started = bash($, 'npm run build', 'Bash', { run_in_background: true })
  await w.clock.advance(3_000)
  await started
  const granted = Number(leasesOn(w)[0]?.lease.amounts.ram)
  machineIs(w, 16, 32_768, 2_048 + baseMiB)
  await w.clock.advance(150_000)
  machineIs(w, 16, 32_768, 2_048 + spikeMiB)
  await w.clock.advance(17_000)
  machineIs(w, 16, 32_768, 2_048 + baseMiB)
  await w.clock.advance(133_000)
  machineIs(w, 16, 32_768, 2_048)
  await lock($, { action: 'release' })
  await w.clock.advance(20_000)
  return granted
}

test("0.4.3: RAM learns each run's peak from every sample, so a short spike sizes the next lease", { ...LEASES, timeoutMs: 30_000 }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const grants = []
  for (let i = 0; i < 4; i++) grants.push(await spikyRun($, w, 512, 4_096))
  expect(grants.slice(0, 3)).toEqual([2_048, 2_048, 2_048])
  // The 17 s spike is 2 of about 37 samples: the p90 would learn 512 (floored to 1024). The peak, 4096 of the 2048
  // prior, is a factor of 2, and 2 × 1.2 headroom gives 4916.
  expect(grants[3]).toBe(Math.ceil(2_048 * 2 * 1.2))
})

test('A7 for ram: three solo runs measured from the admission-time baseline move the RAM estimate, held at its 0.5 floor', { ...LEASES, timeoutMs: 20_000 }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const grants = []
  for (let i = 0; i < 4; i++) grants.push(await npmRun($, w, 512))
  expect(grants.slice(0, 3)).toEqual([2_048, 2_048, 2_048])
  // 512 of 2048 is a factor of 0.25: the memory floor of 0.5 holds the estimate at 1024.
  expect(grants[3]).toBe(1_024)
})
