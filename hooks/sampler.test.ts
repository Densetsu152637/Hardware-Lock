import { expect, test } from 'claude-code/testing'

import { lock, rig, shell } from './harness'
import type { World } from './harness'
import { LEASES, leaseAs, leasesOn, machineIs } from './leaserig'
import { byThroughput, decayedPeak, diskDelta, diskLoads, parseDiskstats, parseWindowsSample } from './diskload'
import { baselinesAfter } from './samples'

// Lease mode (S6): disk load from raw counters, GPU compute, the outside baseline, and the live utilization gates.

const HDD = { id: 'disk-1', label: 'D:', letters: ['D'], mounts: [], media: 'HDD' }
const NVME = { id: 'disk-0', label: 'C:', letters: ['C'], mounts: [], media: 'SSD', bus: 'NVMe' }

/** A Windows raw sample: disk 0 (NVMe) and disk 1 (HDD) at second `t`, with cumulative idle seconds and bytes. */
const rawWin = (t: number, idle0: number, bytes0: number, idle1: number, bytes1: number, readShare1 = 1): string => JSON.stringify({
  ramFreeKb: 30 * 1024 * 1024, ramTotalKb: 32 * 1024 * 1024, cpu: 5, disks: [
    { name: '0 C:', idle: idle0 * 1e7, read: bytes0, write: 0, sys: t * 1e7, perf: t * 1e7, freq: 1e7 },
    { name: '1 D: E:', idle: idle1 * 1e7, read: bytes1 * readShare1, write: bytes1 * (1 - readShare1), sys: t * 1e7, perf: t * 1e7, freq: 1e7 },
    { name: '_Total', idle: 0, read: 0, write: 0, sys: t * 1e7, perf: t * 1e7, freq: 1e7 },
  ],
})

test('S6 delta math: busy share for an HDD, throughput share of the peak for NVMe, read share, Windows raw counters', () => {
  const a = parseWindowsSample(rawWin(1000, 500, 0, 400, 0))
  const b = parseWindowsSample(rawWin(1002, 501.9, 2_000e6, 400.2, 100e6, 0.25))
  expect(a.mem).toEqual({ used: 2 * 1024, total: 32 * 1024 })
  expect(Object.keys(a.disks).sort()).toEqual(['disk-0', 'disk-1'])
  const l = diskLoads(a.disks, b.disks, [NVME, HDD], {}, 0)
  // disk-1: 0.2 s idle of 2 s: 90 % busy. disk-0 (NVMe): 1 GB/s of the 2 GB/s prior peak: 50.
  expect(Math.round(l.load['disk-1'] ?? 0)).toBe(90)
  expect(Math.round(l.load['disk-0'] ?? 0)).toBe(50)
  expect(Math.round((l.readShare['disk-1'] ?? 0) * 100)).toBe(25)
  expect(byThroughput(NVME)).toBe(true)
  expect(byThroughput(HDD)).toBe(false)
})

test('S6 delta math: Linux diskstats (io_ticks and sectors), readings too close give nothing, a peak decays 1 % a day', () => {
  const line = (ticks: number, sr: number, sw: number) => `   8       0 sda 100 0 ${sr} 0 50 0 ${sw} 0 0 ${ticks} 0`
  const a = parseDiskstats(line(10_000, 0, 0), 1_000_000, ['disk-sda'])
  const b = parseDiskstats(line(12_000, 2_048, 0), 1_004_000, ['disk-sda'])
  const d = diskDelta(a['disk-sda'] ?? { ti: 0, tb: 0, read: 0, write: 0 }, b['disk-sda'] ?? { ti: 0, tb: 0, read: 0, write: 0 }, { ...HDD, id: 'disk-sda' }, 150e6)
  expect(Math.round(d?.load ?? 0)).toBe(50)
  expect(d?.readShare).toBe(1)
  expect(diskDelta(a['disk-sda'] ?? { ti: 0, tb: 0, read: 0, write: 0 }, a['disk-sda'] ?? { ti: 0, tb: 0, read: 0, write: 0 }, HDD, 1)).toBeUndefined()
  expect(Math.round(decayedPeak({ bps: 1000, at: 0 }, 86_400_000))).toBe(990)
})

test('S6 baseline: raised at once when use beyond the grants exceeds it; moved toward the measurement only with no lease', () => {
  const d = { mem: { ram: { used: 15_000, total: 32_768 } }, load: { 'disk-1': 40 } }
  expect(baselinesAfter({ ram: 10_000, 'disk-1': 10 }, d, { ram: 2_000, 'disk-1': 30 })).toEqual({ ram: 13_000, 'disk-1': 10 })
  expect(baselinesAfter({ ram: 10_000 }, { mem: { ram: { used: 5_000, total: 32_768 } }, load: {} }, {})).toEqual({ ram: 8_500 })
})

/** Disk counters that integrate a busy share per disk from the rig's start: any two readings give that share. */
const diskModel = (w: World, busy: { d0: number; d1: number }) => {
  const t0 = w.clock.now()
  w.perfAt = now => { const t = 1000 + (now - t0) / 1000; return rawWin(t, (t - 1000) * (1 - busy.d0), 0, (t - 1000) * (1 - busy.d1), 0) }
}

/** Acquires with the tool while the clock runs (a two-shot sample sleeps a second). */
async function acquire($: Parameters<typeof lock>[0], w: World, amounts: Record<string, number>, agentId = ''): Promise<Record<string, any>> {
  const p = lock($, { action: 'acquire', amounts, reason: 'x', ...(agentId ? { agentId } : {}) })
  await w.clock.advance(3_000)
  return p
}

test('A5: jobs share a disk while their loads fit; a disk measured near its ceiling queues a disk-heavy job', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  // Idle disks: two jobs of 30 share disk-1.
  const busy = { d0: 0, d1: 0 }
  diskModel(w, busy)
  expect((await acquire($, w, { 'disk-1': 30 })).acquired).toBe(true)
  leaseAs(w, 'other', { 'disk-1': 30 })
  expect(leasesOn(w)).toHaveLength(2)
  await lock($, { action: 'release' })
  // From now the disk is 90 % busy: a job of 30 does not fit under the 95 ceiling.
  busy.d1 = 0.9
  await w.clock.advance(30_000)
  const got = await acquire($, w, { 'disk-1': 30 })
  expect(got.acquired).toBe(false)
  expect(JSON.stringify(got.holders)).toContain('measured use')
})

test('A5: one job measured at the ceiling holds others out, though its grant is small', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  leaseAs(w, 'heavy', { 'disk-1': 10 })
  diskModel(w, { d0: 0, d1: 0.98 })
  expect((await acquire($, w, { 'disk-1': 10 })).acquired).toBe(false)
})

test('A6: GPU memory and compute are separate capacities; compute is gated by measured use; exclusive takes both whole', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  w.answers.gpus = '0, 10 %, 2048 MiB, 24576 MiB'
  expect((await acquire($, w, { gpu: 40, vram: 4_096 })).acquired).toBe(true)
  leaseAs(w, 'other', { gpu: 40, vram: 4_096 })
  // 80 of 100 compute units are granted: 40 more do not fit, whatever the memory.
  expect((await acquire($, w, { gpu: 40 }, 'agent-b')).acquired).toBe(false)
  expect((await acquire($, w, { vram: 8_192 }, 'agent-b')).acquired).toBe(true)
  await lock($, { action: 'release', agentId: 'agent-b' })
  for (const l of leasesOn(w).filter(x => x.lease.sessionId === 'other')) { w.dirs.delete(`${w.root}/v2/leases/${l.name}`); w.files.delete(`${w.root}/v2/leases/${l.name}/lease.json`) }
  await lock($, { action: 'release' })
  await w.clock.advance(11_000)
  w.answers.gpus = '0, 80 %, 2048 MiB, 24576 MiB'
  expect((await acquire($, w, { gpu: 40 })).acquired).toBe(false)
  w.answers.gpus = '0, 0 %, 2048 MiB, 24576 MiB'
  await w.clock.advance(11_000)
  const whole = await lock($, { action: 'acquire', resources: ['gpu', 'vram'], exclusive: true, reason: 'bench' })
  expect(whole).toMatchObject({ acquired: true, exclusive: ['gpu', 'vram'], granted: { gpu: 100, vram: 24_576 - 1_024 } })
})

test('S6: with no disk probe on this machine a disk job is admitted on the ledger alone and says so', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const got = await acquire($, w, { 'disk-1': 30 })
  expect(got).toMatchObject({ acquired: true, ledgerOnly: ['disk-1'] })
})
