import { expect, test } from 'claude-code/testing'

import { HOME_POSIX, SID, bash, bashLater, holdAs, legacyLock, lock, ownerOf, rig, runCommand, shell, waiterFile } from './harness'
import { LEASES, guardAs, leaseAs, leasesOn, machineIs, v2Dir } from './leaserig'

// Lease mode (S4): commands and the tool take weighted leases sized from priors or amounts; the ledger and the live
// memory clause decide; 0.3 and 0.1 locks refuse. A1, A2, A4, A9 and contract tests 1, 2 and 5.

const BG = { run_in_background: true }
const cpuLeases = (w: Parameters<typeof leasesOn>[0]) => leasesOn(w).map(l => Number(l.lease.amounts.cpu ?? 0))

test('A1: two cargo build -j 8 on 16 cores and 32 GiB are both admitted; a third that exceeds the cpu is refused and queued', LEASES, async ($, on) => {
  const seen = shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  expect((await bash($, 'cargo build -j 8', 'Bash', BG)).deny).toBeUndefined()
  expect((await bash($, 'cargo build -j 8', 'Bash', BG)).deny).toBeUndefined()
  expect(seen.ran).toHaveLength(2)
  const held = leasesOn(w)
  expect(held).toHaveLength(2)
  expect(held[0]?.lease).toMatchObject({ class: 'cargo', kind: 'background', amounts: { cpu: 8, ram: 1024 + 768 * 8, 'disk-0': 30 } })
  const third = await bashLater($, w, 'cargo build -j 8', 'Bash', BG)
  expect(third.deny).toContain('needs a share of hardware')
  expect(third.deny).toContain('cpu')
  expect(seen.ran).toHaveLength(2)
  expect(waiterFile(w, SID)).toMatchObject({ amounts: { cpu: 8 } })
})

test('A1: a foreground build takes its lease for the run and frees it after; the bridge goes with it', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  expect((await bash($, 'cargo build -j 4')).deny).toBeUndefined()
  expect(leasesOn(w)).toEqual([])
  expect(w.dirs.has(`${w.locks}/cpu`)).toBe(false)
})

test('A2: an exclusive job runs only on an unused resource, and while it holds it every other demand there is refused', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  leaseAs(w, 'other', { cpu: 2 })
  expect((await bashLater($, w, 'cargo bench')).deny).toContain('cpu')
  for (const l of leasesOn(w)) { w.dirs.delete(`${v2Dir(w)}/leases/${l.name}`); w.files.delete(`${v2Dir(w)}/leases/${l.name}/lease.json`) }
  expect((await bash($, 'cargo bench', 'Bash', BG)).deny).toBeUndefined()
  expect(leasesOn(w)[0]?.lease).toMatchObject({ exclusive: ['cpu'], amounts: { cpu: 16 } })
  const small = await lock($, { action: 'acquire', resources: ['cpu'], amounts: { cpu: 1 }, reason: 'tiny' })
  expect(small.acquired).toBe(false)
})

test('A9 and contract 1: a names-only acquire takes the default share; exclusive: true takes everything whole', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const share = await lock($, { action: 'acquire', resources: ['cpu', 'ram'], reason: 'run' })
  expect(share).toMatchObject({ acquired: true, resources: ['cpu', 'ram'], granted: { cpu: 1, ram: Math.ceil(29_491 / 4) } })
  expect(share.capacity).toEqual({ cpu: { amount: 16, unit: 'core' }, ram: { amount: 29_491, unit: 'MiB' } })
  await lock($, { action: 'release' })
  expect(leasesOn(w)).toEqual([])
  const whole = await lock($, { action: 'acquire', resources: ['cpu', 'ram'], reason: 'run', exclusive: true })
  expect(whole).toMatchObject({ acquired: true, granted: { cpu: 16, ram: 29_491 }, exclusive: ['cpu', 'ram'] })
})

test('A9: a names-only acquire is all or none and queues with what it asked', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  leaseAs(w, 'other', { cpu: 16 })
  const got = await lock($, { action: 'acquire', resources: ['cpu', 'ram'], reason: 'run' })
  expect(got).toMatchObject({ acquired: false, queued: true })
  expect(got.holders[0]).toMatchObject({ resource: 'cpu', sessionId: 'other' })
  expect(leasesOn(w)).toHaveLength(1)
  expect(waiterFile(w, SID)).toMatchObject({ resources: ['cpu', 'ram'], amounts: { cpu: 1, ram: Math.ceil(29_491 / 4) } })
})

test('contract 2: amounts naming unknown ids, values of 0 or below, or more than capacity are refused', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  expect((await lock($, { action: 'acquire', resources: ['cpu'], amounts: { tape: 1 } })).error).toContain('unknown')
  expect((await lock($, { action: 'acquire', resources: ['cpu'], amounts: { cpu: 0 } })).error).toContain('above 0')
  expect((await lock($, { action: 'acquire', resources: ['cpu'], amounts: { cpu: 17 } })).error).toContain('capacity 16')
  const ok = await lock($, { action: 'acquire', amounts: { cpu: 4, ram: 2_048 }, reason: 'exact' })
  expect(ok).toMatchObject({ acquired: true, granted: { cpu: 4, ram: 2_048 } })
  expect(leasesOn(w)).toHaveLength(1)
})

test('contract 5: a live 0.3 lock refuses admission and is named; so does the 0.1 legacy lock', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  holdAs(w, 'old', 1_000, {}, 'cpu')
  const got = await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })
  expect(got.acquired).toBe(false)
  expect(got.holders[0]).toMatchObject({ resource: 'cpu', sessionId: 'old' })
  expect(ownerOf(w, 'cpu')?.sessionId).toBe('old')
  expect(leasesOn(w)).toEqual([])
  legacyLock(w, 'ancient')
  const legacy = await lock($, { action: 'acquire', resources: ['ram'], reason: 'x' })
  expect(legacy.acquired).toBe(false)
  expect(legacy.holders[0]).toMatchObject({ sessionId: 'ancient' })
})

test('A4 late growth: a lease counts its full grant though it uses little; a later request that would overcommit is refused', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  // 32 GiB, outside use 20 GiB (the baseline, measured with no lease), margin 10 % (3.2 GiB).
  machineIs(w, 16, 32_768, 20_480)
  expect((await lock($, { action: 'acquire', amounts: { ram: 8_192 }, reason: 'A' })).acquired).toBe(true)
  // A uses 2 GiB of its 8 GiB 90 s later.
  await w.clock.advance(90_000)
  machineIs(w, 16, 32_768, 22_528)
  // Another owner asks: A itself would be told to release first, since a holding does not grow.
  const b = await lock($, { action: 'acquire', amounts: { ram: 6_144 }, reason: 'B', hardware: 'B', agentId: 'a1' })
  expect(b.acquired).toBe(false)
  expect(JSON.stringify(b.holders)).toContain('measured use')
  expect(leasesOn(w)).toHaveLength(1)
})

test('A4 back-to-back: against one fixed reading, a second grant counts the first; the reading alone would pass', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 10_240)
  // A first admission samples 10 GiB used with no lease: the outside baseline. Then another session's grant lands.
  expect((await lock($, { action: 'acquire', amounts: { ram: 1_024 }, reason: 'first' })).acquired).toBe(true)
  await lock($, { action: 'release' })
  leaseAs(w, 'other', { ram: 12_000 })
  const got = await lock($, { action: 'acquire', amounts: { ram: 12_000 }, reason: 'second' })
  // 22 GiB free would hold 12 000 MiB; the first grant counts in full.
  expect(got.acquired).toBe(false)
  expect(leasesOn(w)).toHaveLength(1)
})

test('A4 freshness: with a working probe a stale reading queues the request; with no probe the ledger alone admits it', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  expect((await lock($, { action: 'acquire', amounts: { ram: 1_024 }, reason: 'a' })).acquired).toBe(true)
  await lock($, { action: 'release' })
  await w.clock.advance(11_000)
  machineIs(w, 16, 32_768, null)
  const waiting = await lock($, { action: 'acquire', amounts: { ram: 1_024 }, reason: 'b' })
  expect(waiting).toMatchObject({ acquired: false, queued: true, error: 'waiting for a reading' })
  machineIs(w, 16, 32_768, 2_048)
  expect((await lock($, { action: 'acquire', amounts: { ram: 1_024 }, reason: 'b' })).acquired).toBe(true)
})

test('F3: a machine with no RAM probe (no PowerShell, no /proc/meminfo) admits on the ledger alone and says so', { options: { lockModel: 'leases', capacity: '{"ram": 16384}' } }, async ($, on) => {
  shell(on)
  await rig($, on, { home: HOME_POSIX })
  const got = await lock($, { action: 'acquire', amounts: { ram: 1_024 }, reason: 'a' })
  expect(got).toMatchObject({ acquired: true, ledgerOnly: ['ram'] })
})

test('F3: on a machine with a RAM probe, a failed sample never means ledger only: a fresh session waits for a reading', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, null)
  // An older sample of another session measured RAM; this session's own sample fails.
  w.dirs.set(`${v2Dir(w)}`, w.clock.now())
  w.files.set(`${v2Dir(w)}/samples.json`, JSON.stringify({ at: w.clock.now() - 30_000, derived: { mem: { ram: { used: 2_048, total: 32_768 } }, load: {} }, baseline: { ram: 2_048 }, probes: ['ram'] }))
  const got = await lock($, { action: 'acquire', amounts: { ram: 1_024 }, reason: 'a' })
  expect(got).toMatchObject({ acquired: false, queued: true, error: 'waiting for a reading' })
  expect(leasesOn(w)).toEqual([])
})

test('F1: the reading\'s age is judged again inside the guard: one too old at decision time grants nothing and is taken again', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  expect((await lock($, { action: 'acquire', amounts: { ram: 1_024 }, reason: 'first' })).acquired).toBe(true)
  await lock($, { action: 'release' })
  // 6 s later the reading is still fresh when the admission starts, but a rival holds the guard for 5 s more.
  await w.clock.advance(6_000)
  guardAs(w, 'rival', 0)
  // Meanwhile memory fills: a decision on the old reading (2 GiB used) would grant 20 GiB.
  machineIs(w, 16, 32_768, 20_480)
  const p = lock($, { action: 'acquire', amounts: { ram: 20_480 }, reason: 'late' })
  await w.clock.advance(5_000)
  w.dirs.delete(`${v2Dir(w)}/guard`)
  w.files.delete(`${v2Dir(w)}/guard/owner.json`)
  await w.clock.advance(5_000)
  const got = await p
  expect(got.acquired).toBe(false)
  expect(leasesOn(w)).toEqual([])
  const samples = JSON.parse(w.files.get(`${v2Dir(w)}/samples.json`) ?? '{}')
  expect(samples.derived.mem.ram.used).toBe(20_480)
})

test('F5: a bridge made before the guard is removed again when the step inside the guard grants nothing', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const name = leaseAs(w, 'other', { ram: 1 })
  w.files.set(`${v2Dir(w)}/leases/${name}/lease.json`, '{ half')
  const p = lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'x' })
  await w.clock.advance(3_000)
  expect(await p).toMatchObject({ acquired: false, error: 'busy' })
  expect(w.dirs.has(`${w.locks}/cpu`)).toBe(false)
})


test('lease mode: release frees the lease and its bridges; a partial release shrinks it', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  await lock($, { action: 'acquire', amounts: { cpu: 2, ram: 1_024 }, reason: 'x' })
  expect(ownerOf(w, 'cpu')?.sessionId).toBe('hardware-lock-v2')
  expect(ownerOf(w, 'ram')?.sessionId).toBe('hardware-lock-v2')
  const part = await lock($, { action: 'release', resources: ['ram'] })
  expect(part.released).toEqual(['ram'])
  expect(leasesOn(w)[0]?.lease.amounts).toEqual({ cpu: 2 })
  expect(w.dirs.has(`${w.locks}/ram`)).toBe(false)
  const rest = await lock($, { action: 'release' })
  expect(rest.released).toEqual(['cpu'])
  expect(leasesOn(w)).toEqual([])
  expect(w.dirs.has(`${w.locks}/cpu`)).toBe(false)
  expect(cpuLeases(w)).toEqual([])
})

// ---- a release frees only the caller's own leases (issue #18) -----------------------------------------------------

/** A main-loop lease and a subagent lease on the same resources; `held` lists each lease's owner and cpu share. */
const twoOwners = async ($: Parameters<typeof lock>[0], on: Parameters<typeof shell>[0], shareWithSubagents = false) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  expect((await lock($, { action: 'acquire', amounts: { cpu: 2, ram: 1_024 }, reason: 'main', shareWithSubagents })).acquired).toBe(true)
  expect((await lock($, { action: 'acquire', amounts: { cpu: 3, ram: 2_048 }, reason: 'sub', agentId: 'a1' })).acquired).toBe(true)
  const held = () => leasesOn(w).map(l => `${l.lease.agentId || 'main'}:${l.lease.amounts.cpu}`).sort()
  expect(held()).toEqual(['a1:3', 'main:2'])
  return { w, held }
}

test('lease mode: a main-loop release without names frees only its own lease on a resource a subagent also holds', LEASES, async ($, on) => {
  const { w, held } = await twoOwners($, on)
  expect((await lock($, { action: 'release' })).released).toEqual(['cpu', 'ram'])
  expect(held()).toEqual(['a1:3'])
  expect(w.dirs.has(`${w.locks}/cpu`)).toBe(true)
  expect((await lock($, { action: 'release', agentId: 'a1' })).released).toEqual(['cpu', 'ram'])
  expect(held()).toEqual([])
  expect(w.dirs.has(`${w.locks}/cpu`)).toBe(false)
})

test('lease mode: a main-loop release by name leaves a subagent\'s lease on that resource, also once the main loop holds none', LEASES, async ($, on) => {
  const { w, held } = await twoOwners($, on)
  expect((await lock($, { action: 'release', resources: ['cpu', 'ram'] })).released).toEqual(['cpu', 'ram'])
  expect(held()).toEqual(['a1:3'])
  const again = await lock($, { action: 'release', resources: ['cpu'] })
  expect(again.released).toEqual([])
  expect(again.problems).toEqual(['cpu: not held by this owner'])
  expect(await runCommand($, 'hwlock', 'release')).toContain('Nothing released')
  expect(held()).toEqual(['a1:3'])
  expect(w.dirs.has(`${w.locks}/cpu`)).toBe(true)
})

test('lease mode: a lease shared with subagents is the main loop\'s: a subagent\'s release leaves it, the main loop\'s frees it', LEASES, async ($, on) => {
  const { held } = await twoOwners($, on, true)
  expect((await lock($, { action: 'release', agentId: 'a1' })).released).toEqual(['cpu', 'ram'])
  expect(held()).toEqual(['main:2'])
  expect((await lock($, { action: 'release', agentId: 'a1' })).released).toEqual([])
  expect(held()).toEqual(['main:2'])
  expect((await lock($, { action: 'release' })).released).toEqual(['cpu', 'ram'])
  expect(held()).toEqual([])
})

test('lease mode: the session end frees the main loop\'s and the subagents\' leases', LEASES, async ($, on) => {
  const { held } = await twoOwners($, on)
  await $.session.end({ sessionId: SID, reason: 'other' } as never)
  expect(held()).toEqual([])
})

test('a refusal already judged is not overwritten when the retries run out of time', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  leaseAs(w, 'other', { cpu: 16 })
  w.slowProcess = 40
  const p = bash($, 'cargo build -j 8')
  await w.clock.advance(15_000)
  const { deny } = await p
  expect(deny).toContain('session other')
  expect(deny).not.toContain('was busy')
})
