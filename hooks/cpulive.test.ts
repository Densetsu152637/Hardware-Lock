import { expect, test } from 'claude-code/testing'

import { HOME_POSIX, lock, rig, shell } from './harness'
import { LEASES, guardAs, leaseAs, leasesOn, machineIs, v2Dir } from './leaserig'

// Lease mode, CPU as a measured resource (0.4.1): busy cores of other programs count as outside use in the live clause,
// against the core count (cpuMaxUtil), with outside use up to cpuMarginCores taken as noise. Readings must be fresh.

test('cpu live: another program keeping every core busy blocks a cpu admission the ledger alone would allow', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  // 16 cores, 100 % busy, no lease anywhere: the ledger is empty, the machine is full.
  machineIs(w, 16, 32_768, 2_048, 100)
  const got = await lock($, { action: 'acquire', amounts: { cpu: 4 }, reason: 'x' })
  expect(got.acquired).toBe(false)
  expect(JSON.stringify(got.holders)).toContain('measured use')
  expect(leasesOn(w)).toEqual([])
})

test('cpu live: the same request fits when the cores are idle, and busy cores below the noise margin count as none', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048, 2)
  leaseAs(w, 'other', { cpu: 12 })
  // 12 + 4 = 16: fits exactly, the third of a core busy outside is noise.
  expect((await lock($, { action: 'acquire', amounts: { cpu: 4 }, reason: 'x' })).acquired).toBe(true)
})

test('cpu live: a stale CPU reading at decision time grants nothing; the fresh one decides', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048, 2)
  expect((await lock($, { action: 'acquire', amounts: { cpu: 1 }, reason: 'first' })).acquired).toBe(true)
  await lock($, { action: 'release' })
  await w.clock.advance(6_000)
  guardAs(w, 'rival', 0)
  // While the admission waits for the guard, another program fills the cores.
  machineIs(w, 16, 32_768, 2_048, 100)
  const p = lock($, { action: 'acquire', amounts: { cpu: 4 }, reason: 'late' })
  await w.clock.advance(5_000)
  w.dirs.delete(`${v2Dir(w)}/guard`)
  w.files.delete(`${v2Dir(w)}/guard/owner.json`)
  await w.clock.advance(5_000)
  expect((await p).acquired).toBe(false)
  expect(leasesOn(w)).toEqual([])
})

test('cpu live: a transient CPU sample failure queues the request rather than admitting it on the ledger', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, null)
  const got = await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'x' })
  expect(got).toMatchObject({ acquired: false, queued: true, error: 'waiting for a reading' })
})

test('cpu live: a job that demands no cpu never waits on CPU readings', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048, 100)
  expect((await lock($, { action: 'acquire', amounts: { device: 1 }, reason: 'flash' })).acquired).toBe(true)
})

test('cpu live: a machine with no CPU probe (no /proc/stat) admits on the ledger alone and reports it', { options: { lockModel: 'leases', capacity: '{"cpu": 8}' } }, async ($, on) => {
  shell(on)
  await rig($, on, { home: HOME_POSIX })
  const got = await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'x' })
  expect(got).toMatchObject({ acquired: true, ledgerOnly: ['cpu'] })
  const st = await lock($, { action: 'status' })
  expect((st.resources as Array<{ resource: string; ledgerOnly?: boolean }>).find(r => r.resource === 'cpu')?.ledgerOnly).toBe(true)
})

test('C1: a null CPU load under load is a failed sample: the request queues, and the next good sample admits', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  w.answers.readings = JSON.stringify({ ramFreeKb: 30 * 1024 * 1024, ramTotalKb: 32 * 1024 * 1024, cpu: null })
  expect(await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'x' })).toMatchObject({ acquired: false, error: 'waiting for a reading' })
  machineIs(w, 16, 32_768, 2_048)
  await w.clock.advance(11_000)
  expect((await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'x' })).acquired).toBe(true)
})

test('C1: an unparsable host answer is a failed sample: cpu and disk requests queue, and the next good sample admits', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  w.answers.readings = '{ "ramFreeKb": 1, broken'
  expect(await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'x' })).toMatchObject({ acquired: false, error: 'waiting for a reading' })
  machineIs(w, 16, 32_768, 2_048)
  await w.clock.advance(11_000)
  expect((await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'x' })).acquired).toBe(true)
})

test('C2: on Linux busy cores come from /proc/stat deltas: a lease ending while another runs does not raise the baseline', { options: { lockModel: 'leases', capacity: '{"ram": 16384}' }, timeoutMs: 20_000 }, async ($, on) => {
  shell(on)
  const w = await rig($, on, { home: HOME_POSIX })
  w.answers.nproc = '16'
  w.files.set('/proc/stat', '')
  // The machine is busy exactly with what the leases run: 8 cores per lease held.
  const jobs = { busy: 0, jiffies: 0, at: w.clock.now() }
  w.readAt = (path, now) => {
    if (path !== '/proc/stat') return undefined
    const dt = (now - jobs.at) / 10
    jobs.jiffies += dt * jobs.busy
    jobs.at = now
    const total = Math.round((now / 10) * 16)
    const busy = Math.round(jobs.jiffies)
    return `cpu  ${busy} 0 0 ${total - busy} 0 0 0 0 0 0
cpu0 0 0 0 0
`
  }
  await w.clock.advance(10_000)
  // The first sample has no delta yet: no fresh reading; the next one has.
  await lock($, { action: 'acquire', amounts: { cpu: 8 }, reason: 'A', agentId: 'a' })
  await w.clock.advance(9_000)
  expect((await lock($, { action: 'acquire', amounts: { cpu: 8 }, reason: 'A', agentId: 'a' })).acquired).toBe(true)
  jobs.busy = 8
  expect((await lock($, { action: 'acquire', amounts: { cpu: 8 }, reason: 'B', agentId: 'b' })).acquired).toBe(true)
  jobs.busy = 16
  await w.clock.advance(60_000)
  // A ends while B runs; the next sample sees 8 busy cores, all of them B's.
  await lock($, { action: 'release', agentId: 'a' })
  jobs.busy = 8
  await w.clock.advance(30_000)
  const s = JSON.parse(w.files.get(`${v2Dir(w)}/samples.json`) ?? '{}')
  expect(s.baseline.cpu).toBeLessThan(1)
  expect((await lock($, { action: 'acquire', amounts: { cpu: 8 }, reason: 'A again', agentId: 'c' })).acquired).toBe(true)
})

test('cpu live: an exclusive cpu request skips the live clause, as for the other resources', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048, 100)
  expect((await lock($, { action: 'acquire', resources: ['cpu'], exclusive: true, reason: 'bench' })).acquired).toBe(true)
})
