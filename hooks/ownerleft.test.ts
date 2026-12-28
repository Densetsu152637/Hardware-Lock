import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { SID, bash, bashLater, lock, rig, shell, waiterFile } from './harness'
import type { World } from './harness'
import { LEASES, leaseAs, leasesOn, machineIs, v2Dir } from './leaserig'
import { profileKey } from './profiles'

// A build queued while the owner is active is sized for the cores left then. Once the owner has left it still runs in
// what was reserved or leased for that size, or it goes back in line where it was. 24 cores, 64 GiB, 4 cores kept free.

const HOUR = 60 * 60_000
const inputWas = (w: World, idleMs: number): void => {
  machineIs(w, 24, 65_536, 2_048)
  w.answers.readings = JSON.stringify({ ...JSON.parse(w.answers.readings ?? '{}'), idleMs })
}
const drop = (w: World, name: string): void => {
  w.dirs.delete(`${v2Dir(w)}/leases/${name}`)
  w.files.delete(`${v2Dir(w)}/leases/${name}/lease.json`)
}
const mine = (w: World) => leasesOn(w).map(x => x.lease).filter(l => l.sessionId === 'sess-me')
const cpuOf = (w: World): number[] => mine(w).map(l => l.amounts.cpu)
const LIMIT_20 = 'CARGO_BUILD_JOBS=20'

/** What a cargo build uses of the cores as learned: a factor of 0.5 books 60 % of its jobs. */
const learnedIs = (w: World, f: number): void => {
  w.files.set(`${v2Dir(w)}/profiles.json`, JSON.stringify({ v: 1, entries: { [profileKey('cargo', 'cpu')]: { f, n: 5, at: w.clock.now() } } }))
}
/** Another session that is in line for `cpu` cores from now on. */
const laterWaiter = (w: World, cpu: number): void => {
  const now = w.clock.now()
  w.files.set(`${w.waiters}/zed.json`, JSON.stringify({ sessionId: 'zed', agentId: '', resources: ['cpu'], amounts: { cpu }, hardware: 'job', reason: 'other', registeredAt: now, heartbeatAt: now, askedAt: now, idleShares: true }))
}

/** The owner at the PC, `cpus` held by other sessions, and `command` queued; `state.allows` answers the checks of a changed text. */
const queued = async ($: Engine, on: On, command: string, cpus: readonly number[]) => {
  const state = { allows: true }
  on('tool.check', (_$, e) => ({ decision: state.allows || (e.input as { command?: string }).command === command ? 'allow' : 'ask' }) as never)
  const seen = shell(on)
  const w = await rig($, on)
  inputWas(w, 0)
  const others = cpus.map((cpu, i) => leaseAs(w, `other-${i}`, { cpu }))
  expect((await bashLater($, w, command)).deny).toContain('is queued for it')
  return { w, seen, others, state, since: waiterFile(w, SID)?.registeredAt }
}
/** The owner leaves and the first of the other leases ends, whose cores the poll then reserves. */
const ownerLeaves = async (w: World, others: readonly string[]): Promise<void> => {
  inputWas(w, HOUR)
  drop(w, others[0] ?? '')
  await w.clock.advance(31_000)
  expect(mine(w)).toMatchObject([{ kind: 'reservation', amounts: { cpu: 20 } }])
  expect(waiterFile(w, SID)).toBeUndefined()
}

for (const [command, limit] of [['cargo build', LIMIT_20], ['ninja', 'ninja -j20']] as const) {
  test(`${command}: queued while the owner is active, it runs in its reservation after they have left`, LEASES, async ($, on) => {
    const { w, seen, others } = await queued($, on, command, [20, 2])
    await ownerLeaves(w, others)
    expect((await bashLater($, w, command, 'Bash', { run_in_background: true })).deny).toBeUndefined()
    expect(seen.ran.at(-1)).toContain(limit)
    expect(mine(w)).toMatchObject([{ kind: 'background', amounts: { cpu: 20 } }])
  })
}

test('asked for again before its turn, it still wants what it is in line for', LEASES, async ($, on) => {
  const { w, seen, others, since } = await queued($, on, 'cargo build', [20, 4])
  inputWas(w, HOUR)
  await w.clock.advance(11_000)
  expect((await bashLater($, w, 'cargo build')).deny).toContain('is queued for it')
  expect(waiterFile(w, SID)).toMatchObject({ registeredAt: since, amounts: { cpu: 20 } })
  drop(w, others[0] ?? '')
  expect((await bashLater($, w, 'cargo build')).deny).toBeUndefined()
  expect(seen.ran.at(-1)).toContain(LIMIT_20)
})

test('where it must run as written it goes back in line with its place, and its reservation does not stay idle', LEASES, async ($, on) => {
  const { w, seen, others, state, since } = await queued($, on, 'cargo build', [20, 2])
  await ownerLeaves(w, others)
  state.allows = false
  const { deny } = await bashLater($, w, 'cargo build')
  expect(deny).toContain('is queued for it')
  expect(deny).not.toContain('sess-me')
  expect(waiterFile(w, SID)).toMatchObject({ registeredAt: since, amounts: { cpu: 24 } })
  expect(mine(w)).toEqual([])
  drop(w, others[1] ?? '')
  await w.clock.advance(31_000)
  expect(cpuOf(w)).toEqual([24])
  expect((await bash($, 'cargo build')).deny).toBeUndefined()
  expect(seen.ran.at(-1)).toBe('cargo build')
})

test('the same with the owner still at the PC, when the check of the longer text no longer allows it', LEASES, async ($, on) => {
  const { w, others, state, since } = await queued($, on, 'cargo build', [20])
  drop(w, others[0] ?? '')
  await w.clock.advance(31_000)
  expect(mine(w)).toMatchObject([{ kind: 'reservation', amounts: { cpu: 20 } }])
  leaseAs(w, 'late', { cpu: 2 })
  state.allows = false
  expect((await bashLater($, w, 'cargo build')).deny).toContain('is queued for it')
  expect(waiterFile(w, SID)).toMatchObject({ registeredAt: since, amounts: { cpu: 24 } })
  expect(mine(w)).toEqual([])
})

for (const [who, idleMs, cores] of [['away', HOUR, 15], ['active', 0, 12]] as const) {
  test(`a build sized by a learned profile runs in its reservation before who queued later, the owner ${who}`, LEASES, async ($, on) => {
    on('tool.check', () => ({ decision: 'allow' }) as never)
    const seen = shell(on)
    const w = await rig($, on)
    inputWas(w, idleMs)
    learnedIs(w, 0.5)
    const other = leaseAs(w, 'other', { cpu: 20 })
    expect((await bashLater($, w, 'cargo build')).deny).toContain('is queued for it')
    laterWaiter(w, 20)
    drop(w, other)
    await w.clock.advance(31_000)
    expect(mine(w)).toMatchObject([{ kind: 'reservation', amounts: { cpu: cores } }])
    expect((await bashLater($, w, 'cargo build', 'Bash', { run_in_background: true })).deny).toBeUndefined()
    expect(seen.ran).toHaveLength(1)
    // The converted lease keeps what the amounts were scaled from: its run is learned from that.
    expect(mine(w)).toMatchObject([{ kind: 'background', amounts: { cpu: cores }, priors: { cpu: idleMs > 0 ? 24 : 20 } }])
  })
}

test('a build whose profile grew since its reservation still goes before who queued later', LEASES, async ($, on) => {
  on('tool.check', () => ({ decision: 'allow' }) as never)
  shell(on)
  const w = await rig($, on)
  inputWas(w, HOUR)
  learnedIs(w, 0.5)
  const other = leaseAs(w, 'other', { cpu: 20 })
  expect((await bashLater($, w, 'cargo build')).deny).toContain('is queued for it')
  laterWaiter(w, 20)
  drop(w, other)
  await w.clock.advance(31_000)
  expect(cpuOf(w)).toEqual([15])
  learnedIs(w, 0.7)
  expect((await bashLater($, w, 'cargo build', 'Bash', { run_in_background: true })).deny).toBeUndefined()
  expect(cpuOf(w)).toEqual([21])
})

test('a refused command never stands in line beside a reservation that is large enough for it', LEASES, async ($, on) => {
  const { w, others, since } = await queued($, on, 'cargo build', [20, 2])
  await ownerLeaves(w, others)
  // The record cannot be rewritten in place, and a program that asks nobody has taken some of the cores.
  w.failMovesOnto = '/lease.json'
  const late = leaseAs(w, 'late', { cpu: 5 })
  const refused = bash($, 'cargo build')
  await w.clock.advance(12_000)
  expect((await refused).deny).toContain('is queued for it')
  expect(waiterFile(w, SID)).toMatchObject({ registeredAt: since, amounts: { cpu: 20 } })
  expect(mine(w)).toEqual([])
  w.failMovesOnto = undefined
  drop(w, late)
  await w.clock.advance(31_000)
  expect(cpuOf(w)).toEqual([20])
  expect((await bashLater($, w, 'cargo build', 'Bash', { run_in_background: true })).deny).toBeUndefined()
  expect(mine(w)).toMatchObject([{ kind: 'background', amounts: { cpu: 20 } }])
})

for (const [name, call] of [
  ['`wait` that times out', { action: 'wait', maxWaitMinutes: 1 }],
  ['refused acquire of the same cores', { action: 'acquire', resources: ['cpu', 'ram', 'disk'], amounts: { cpu: 20 }, reason: 'x' }],
] as const) {
  test(`a ${name} keeps the job count its build was queued with`, LEASES, async ($, on) => {
    const { w, seen, others, since } = await queued($, on, 'cargo build', [20, 2])
    const p = lock($, call)
    await w.clock.advance(75_000)
    expect((await p).acquired).toBe(false)
    expect(waiterFile(w, SID)).toMatchObject({ registeredAt: since, amounts: { cpu: 20 } })
    await ownerLeaves(w, others)
    expect((await bashLater($, w, 'cargo build', 'Bash', { run_in_background: true })).deny).toBeUndefined()
    expect(seen.ran.at(-1)).toContain(LIMIT_20)
    expect(cpuOf(w)).toEqual([20])
  })
}

test('a refused request that needs none of what is reserved leaves the reservation alone', LEASES, async ($, on) => {
  const { w, others } = await queued($, on, 'cargo build', [20, 2])
  await ownerLeaves(w, others)
  leaseAs(w, 'phone', { device: 1 }, { exclusive: ['device'] })
  const p = lock($, { action: 'acquire', resources: ['device'], reason: 'x' })
  await w.clock.advance(7_000)
  expect((await p).acquired).toBe(false)
  expect(mine(w)).toMatchObject([{ kind: 'reservation', amounts: { cpu: 20 } }])
})

test('a lease from `wait`, sized while the owner was active, holds its build to its cores after they have left', LEASES, async ($, on) => {
  const { w, seen, others, state } = await queued($, on, 'cargo build', [20])
  const p = lock($, { action: 'wait' })
  drop(w, others[0] ?? '')
  await w.clock.advance(31_000)
  expect((await p).granted).toMatchObject({ cpu: 20 })
  inputWas(w, HOUR)
  await w.clock.advance(11_000)
  const { deny, context } = await bash($, 'cargo build')
  expect(deny).toBeUndefined()
  expect(seen.ran.at(-1)).toContain(LIMIT_20)
  expect(context?.join() ?? '').not.toContain('its lease holds')
  // Where the text cannot be changed, the result says what the others cannot see.
  state.allows = false
  const said = (await bash($, 'cargo build')).context?.join() ?? ''
  expect(seen.ran.at(-1)).toBe('cargo build')
  expect(said).toContain('can use 24 cores and its lease holds 20')
  expect(said).not.toContain('for the active owner')
})

test('a lease too small to build in bounds nothing, and the result says so also while the owner is away', LEASES, async ($, on) => {
  on('tool.check', () => ({ decision: 'allow' }) as never)
  const seen = shell(on)
  const w = await rig($, on)
  inputWas(w, HOUR)
  await lock($, { action: 'acquire', resources: ['cpu', 'ram', 'disk'], reason: 'x' })
  expect((await bash($, 'cargo build')).context?.join()).toContain('its lease holds 1: release the lease and acquire it again with cpu 24')
  expect(seen.ran.at(-1)).not.toContain('CARGO_BUILD_JOBS')
})
