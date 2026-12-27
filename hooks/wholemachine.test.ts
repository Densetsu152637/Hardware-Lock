import { expect, test } from 'claude-code/testing'

import { MIN, SID, addWaiter, bashLater, lock, rig, shell, waiterFile } from './harness'
import type { World } from './harness'
import { pass } from './idlerig'
import { LEASES as LEASE_MODE, leaseAs, leasesOn, machineIs, v2Dir } from './leaserig'
import { AGING_MS } from './logic'

// Seen live on 0.4.12: a wait for all 24 cores, written as the number 24, stood in line for over an hour while small jobs
// kept being admitted behind it. On a real machine a core or two is always busy outside the leases, so the live clause
// could never pass it, and a waiter that would not fit on a drained machine claims nothing.

const LEASES = { ...LEASE_MODE, timeoutMs: 60_000 }
const CORES = 24
/** Cores that are busy whatever the leases do: the desktop. */
const DESKTOP = 2.5
/** How long each small job holds its lease. */
const JOB_MS = 3 * MIN
const BIG = { cpu: CORES, ram: 8_000, 'disk-0': 15 }

type Answer = Record<string, any>

const coresHeld = (w: World): number => leasesOn(w).reduce((sum, l) => sum + (l.lease.amounts.cpu ?? 0), 0)

/** Frees another session's lease, as its release does. */
const freeLease = (w: World, name: string): void => {
  const dir = `${v2Dir(w)}/leases/${name}`
  for (const k of [...w.files.keys()]) if (k.startsWith(`${dir}/`)) w.files.delete(k)
  w.dirs.delete(dir)
}

/** The machine as it measures now: the desktop, and every lease a little above its grant, as builds run. */
const measured = (w: World): void => {
  machineIs(w, CORES, 65_536, 16_000, (100 * Math.min(DESKTOP + 1.2 * coresHeld(w), CORES)) / CORES)
}

/** Every minute a small job of another subagent asks for 4 cores and, granted, keeps them JOB_MS, so some always run. */
const stream = ($: Parameters<typeof lock>[0], w: World) => {
  const running: { agentId: string; until: number }[] = []
  let n = 0
  return async (): Promise<boolean> => {
    const now = w.clock.now()
    for (const job of running.filter(j => j.until <= now)) {
      running.splice(running.indexOf(job), 1)
      await lock($, { action: 'release', agentId: job.agentId })
    }
    measured(w)
    const agentId = `small-${n++}`
    w.agents.push({ id: agentId, status: 'running' })
    const asked = lock($, { action: 'acquire', amounts: { cpu: 4, ram: 1_000 }, reason: agentId, agentId })
    await w.clock.advance(3_000)
    const got = await asked
    if (got.acquired) running.push({ agentId, until: now + JOB_MS })
    else {
      // A job that was refused goes away again: only the big one stays in line.
      w.agents.splice(w.agents.findIndex(a => a.id === agentId), 1)
      await lock($, { action: 'release', agentId })
    }
    measured(w)
    await pass(w, MIN - 3_000)
    return got.acquired === true
  }
}

test('starvation: a waiter for every core is served within the claim age and one job\'s time while small jobs keep coming', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  w.agents.push({ id: 'big', status: 'running' })
  const minute = stream($, w)
  for (let i = 0; i < 3; i++) expect(await minute()).toBe(true)
  const from = w.clock.now()
  expect((await lock($, { action: 'acquire', amounts: BIG, reason: 'big', agentId: 'big' })).queued).toBe(true)
  const reserved = () => leasesOn(w).find(l => l.lease.agentId === 'big')
  const passed: boolean[] = []
  while (!reserved() && w.clock.now() - from < 30 * MIN) passed.push(await minute())
  // Until it has waited AGING_MS the machine is not kept empty for it; then nobody passes it and the jobs drain.
  expect(passed.slice(0, 4)).toEqual([true, true, true, true])
  expect(passed.slice(6)).not.toContain(true)
  expect(w.clock.now() - from <= AGING_MS + JOB_MS + 2 * MIN).toBe(true)
  expect(reserved()?.lease).toMatchObject({ kind: 'reservation', amounts: BIG, exclusive: ['cpu'] })
  expect(coresHeld(w)).toBe(CORES)
  const got = await lock($, { action: 'acquire', amounts: BIG, reason: 'big', agentId: 'big' })
  expect(got).toMatchObject({ acquired: true, granted: BIG })
  expect(leasesOn(w)).toHaveLength(1)
  expect(await minute()).toBe(false)
  // Released, the small jobs run again as soon as a reading no longer shows the big one's work.
  await lock($, { action: 'release', agentId: 'big' })
  measured(w)
  await pass(w, 12_000)
  expect(await minute()).toBe(true)
})

test('starvation: an open wait for every core returns with them held while small jobs keep coming', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  w.agents.push({ id: 'big', status: 'running' })
  const minute = stream($, w)
  for (let i = 0; i < 3; i++) await minute()
  const from = w.clock.now()
  const answers: Answer[] = []
  // A call that times out is made again without naming anything, as its answer says.
  const again = (): void => {
    void lock($, { action: 'wait', ...(answers.length === 0 ? { amounts: BIG } : {}), reason: 'big', agentId: 'big' }).then(a => { answers.push(a); if (!a.acquired && w.clock.now() - from < 30 * MIN) again() })
  }
  again()
  while (!answers.at(-1)?.acquired && w.clock.now() - from < 30 * MIN) await minute()
  expect(answers.at(-1)).toMatchObject({ acquired: true, granted: BIG })
  expect(w.clock.now() - from <= AGING_MS + JOB_MS + 2 * MIN).toBe(true)
  expect(leasesOn(w)).toHaveLength(1)
})

test('a tool amount of a load at its capacity is the whole resource; less than that, and memory, stay exact amounts', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, CORES, 65_536, 16_000, 10)
  leaseAs(w, 'other', { cpu: 1, 'disk-0': 1 })
  await lock($, { action: 'acquire', amounts: { cpu: CORES, 'disk-0': 95, ram: 40_000 }, reason: 'whole' })
  expect(waiterFile(w, SID)?.amounts).toEqual({ cpu: 'all', 'disk-0': 'all', ram: 40_000 })
  await lock($, { action: 'acquire', amounts: { cpu: CORES - 1, 'disk-0': 94 }, reason: 'less' })
  expect(waiterFile(w, SID)?.amounts).toEqual({ cpu: CORES - 1, 'disk-0': 94 })
})

test('peek for every core agrees with acquire on a machine where only the desktop runs', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, CORES, 65_536, 16_000, 10)
  expect(await lock($, { action: 'peek', amounts: { cpu: CORES } })).toMatchObject({ fitsNow: true, wouldGrant: { cpu: CORES } })
  expect(await lock($, { action: 'acquire', amounts: { cpu: CORES } })).toMatchObject({ acquired: true, granted: { cpu: CORES }, exclusive: ['cpu'] })
})

test('a build that would use every core is sized as before: outside load refuses it, and it does not ask for the machine to itself', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, CORES, 65_536, 16_000, 50)
  expect(JSON.stringify(await bashLater($, w, 'cargo build'))).toContain('measured use leaves 12 core')
  expect(waiterFile(w, SID)?.amounts?.cpu).toBe(CORES)
})

test('a wait that names nothing gets the whole machine that was reserved for its refused build, past a claim that came first', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, CORES, 65_536, 16_000, 1)
  const other = leaseAs(w, 'other', { cpu: 1 })
  expect((await bashLater($, w, 'cargo build')).deny).toBeDefined()
  freeLease(w, other)
  for (let i = 0; i < 40 && leasesOn(w).length === 0; i++) await w.clock.advance(1_000)
  expect(leasesOn(w).map(l => [l.lease.kind, l.lease.amounts.cpu, l.lease.exclusive])).toEqual([['reservation', CORES, []]])
  const { name } = leasesOn(w)[0] ?? { name: '' }
  // Somebody who has waited long would be served first if the reservation were asked for anew.
  addWaiter(w, 'old', w.clock.now() - 20 * MIN)
  expect(await lock($, { action: 'wait' })).toMatchObject({ acquired: true, granted: { cpu: CORES }, exclusive: ['cpu'] })
  expect(leasesOn(w).map(l => [l.name, l.lease.kind])).toEqual([[name, 'tool']])
})

test('a wait that names nothing brings a lapsed claim back, from its old place', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  measured(w)
  const other = leaseAs(w, 'other', { cpu: 6 })
  expect((await lock($, { action: 'acquire', amounts: BIG, reason: 'big' })).queued).toBe(true)
  const registeredAt = waiterFile(w, SID)?.registeredAt
  await pass(w, 32 * MIN)
  expect(waiterFile(w, SID)).toMatchObject({ registeredAt, lapseTold: true })
  let got: Answer | null = null
  void lock($, { action: 'wait' }).then(a => { got = a })
  await pass(w, 20_000)
  expect(waiterFile(w, SID)).toMatchObject({ registeredAt, amounts: { cpu: 'all' } })
  expect(waiterFile(w, SID)?.lapseTold).toBeUndefined()
  w.agents.push({ id: 'small', status: 'running' })
  const small = lock($, { action: 'acquire', amounts: { cpu: 4 }, reason: 'small', agentId: 'small' })
  await w.clock.advance(3_000)
  expect(await small).toMatchObject({ acquired: false })
  freeLease(w, other)
  await pass(w, 40_000)
  expect(got).toMatchObject({ acquired: true, granted: BIG })
})

test('a repeated wait for every core lets the owner of the disk it waits for finish its job, and is served after it', { ...LEASES, timeoutMs: 180_000 }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  measured(w)
  for (const id of ['holder', 'big', 'stranger']) w.agents.push({ id, status: 'running' })
  const tries = async (agentId: string, amounts: Record<string, number>): Promise<boolean> => {
    const asked = lock($, { action: 'acquire', amounts, reason: agentId, agentId })
    await w.clock.advance(3_000)
    return (await asked).acquired === true
  }
  // The mechanical disk: its lease counts in full however idle it is.
  expect(await tries('holder', { 'disk-1': 60 })).toBe(true)
  const from = w.clock.now()
  const answers: Answer[] = []
  const again = (): void => {
    void lock($, { action: 'wait', ...(answers.length === 0 ? { amounts: { cpu: CORES, 'disk-1': 60 } } : {}), reason: 'big', agentId: 'big' })
      .then(a => { answers.push(a); if (!a.acquired && w.clock.now() - from < 60 * MIN) again() })
  }
  again()
  await pass(w, 32 * MIN)
  expect(answers.length > 2).toBe(true)
  expect(answers.some(a => a.acquired)).toBe(false)
  // Somebody big does not wait for is still held back; the owner of the disk is not.
  expect(await tries('stranger', { cpu: 1, ram: 500 })).toBe(false)
  await lock($, { action: 'release', agentId: 'stranger' })
  expect(await tries('holder', { cpu: 1, ram: 500 })).toBe(true)
  await pass(w, 2 * MIN)
  await lock($, { action: 'release', agentId: 'holder' })
  measured(w)
  await pass(w, MIN)
  expect(answers.at(-1)).toMatchObject({ acquired: true, granted: { cpu: CORES, 'disk-1': 60 } })
  expect(leasesOn(w)).toHaveLength(1)
})
