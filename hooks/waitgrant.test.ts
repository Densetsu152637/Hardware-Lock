import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { MIN, MUTEX, SID, freeLock, holdAs, lock, ownerOf, rig, shell, waiterFile } from './harness'
import type { World } from './harness'
import { LEASES as LEASE_MODE, leaseAs, leasesOn, machineIs, v2Dir } from './leaserig'

// What a `wait` is granted: only its own set, never left behind for a caller that is gone, never taken back from one that has it.

const LEASES = { ...LEASE_MODE, timeoutMs: 60_000 }
const MUTEXES = { ...MUTEX, timeoutMs: 60_000 }

type Answer = Record<string, any>

const freeLease = (w: World, name: string): void => {
  const dir = `${v2Dir(w)}/leases/${name}`
  for (const k of [...w.files.keys()]) if (k.startsWith(`${dir}/`)) w.files.delete(k)
  w.dirs.delete(dir)
}
/** Lets `ms` pass while the other sessions' leases `alive` keep beating. */
const pass = async (w: World, ms: number, alive: string[] = []): Promise<void> => {
  for (let t = 0; t < ms; t += 15_000) {
    for (const name of alive) {
      const path = `${v2Dir(w)}/leases/${name}/lease.json`
      const text = w.files.get(path)
      if (text) w.files.set(path, JSON.stringify({ ...JSON.parse(text), heartbeatAt: w.clock.now() }))
    }
    await w.clock.advance(15_000)
  }
}
const later = (promise: Promise<Answer>): { done: Answer | null } => {
  const out: { done: Answer | null } = { done: null }
  void promise.then(a => { out.done = a }, (err: unknown) => { out.done = { threw: String(err) } })
  return out
}
const mine = (w: World) => leasesOn(w).filter(l => l.lease.sessionId === SID)

/** Gives a tool call up once the file `C:/give-up` exists, as an interruption does (see waitcall.test.ts). */
const CANCELLER = {
  name: 'canceller', tier: 'prepend' as const,
  register: (on: On) => {
    on('tool.call', async ($, e, next) => {
      const gone = async () => {
        while (!(await $.fs.exists('C:/give-up'))) await $.clock.sleep(100)
        return { result: '{"interrupted":true}' } as never
      }
      return Promise.race([next(e), gone()])
    })
  },
}

test('mutex mode: a poll still looking at an older entry hands nothing to the wait that replaced it', MUTEXES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 0, {}, 'cpu')
  holdAs(w, 'other', 0, {}, 'ram')
  expect((await lock($, { action: 'acquire', resources: ['cpu'] })).queued).toBe(true)
  holdAs(w, 'other', 5 * MIN, {}, 'cpu') // its holder stopped responding
  w.slowReads = { match: '/locks/cpu', ms: 3_000 }
  await w.clock.advance(15_000)
  // The poll is reading cpu now; the wait for ram takes over the owner's entry meanwhile.
  const call = later(lock($, { action: 'wait', resources: ['ram'] }))
  await w.clock.advance(10_000)
  expect(call.done).toBe(null)
  expect(ownerOf(w, 'ram')?.sessionId).toBe('other')
  expect(waiterFile(w, SID)?.resources).toEqual(['ram'])
  w.slowReads = undefined
  await w.clock.advance(5_000)
  // Nothing is taken for the entry that was replaced: the dead holder's lock is left to the next that asks for it.
  expect(ownerOf(w, 'cpu')?.sessionId).toBe('other')
  holdAs(w, 'other', 0, {}, 'ram')
  freeLock(w, 'ram')
  await w.clock.advance(20_000)
  expect(call.done).toMatchObject({ acquired: true, resources: ['ram'] })
  expect(ownerOf(w, 'ram')?.sessionId).toBe(SID)
})

test('mutex mode: a wait for something else gives back what was reserved for its owner', MUTEXES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 0, {}, 'cpu')
  expect((await lock($, { action: 'acquire', resources: ['cpu'] })).queued).toBe(true)
  freeLock(w, 'cpu')
  await w.clock.advance(20_000)
  expect(ownerOf(w, 'cpu')?.sessionId).toBe(SID)
  holdAs(w, 'other', 0, {}, 'ram')
  const call = later(lock($, { action: 'wait', resources: ['ram'] }))
  await w.clock.advance(5_000)
  expect(call.done).toBe(null)
  expect(ownerOf(w, 'cpu')).toBeUndefined()
})

test('wait: cancelled while its answer is being made after the grant, the lease goes back', { ...LEASES, plugins: [CANCELLER] }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const name = leaseAs(w, 'other', { cpu: 16 })
  const call = later(lock($, { action: 'wait', amounts: { cpu: 4 } }))
  await pass(w, 30_000, [name])
  freeLease(w, name)
  w.slowProcess = 700
  for (let i = 0; i < 600 && !(mine(w).length > 0 && waiterFile(w, SID) === undefined); i++) await w.clock.advance(100)
  expect(mine(w)).toHaveLength(1)
  expect(waiterFile(w, SID)).toBeUndefined()
  expect(call.done).toBe(null)
  w.files.set('C:/give-up', '')
  await w.clock.advance(5_000)
  w.slowProcess = 0
  await w.clock.advance(MIN)
  expect(call.done).toEqual({ interrupted: true })
  expect(leasesOn(w)).toEqual([])
  expect(waiterFile(w, SID)).toBeUndefined()
})

test('wait: cancelled while a free set is taken at once, the lease goes back', { ...LEASES, plugins: [CANCELLER] }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  await lock($, { action: 'peek', amounts: { cpu: 4 } }) // the machine is read before processes turn slow
  let isHit = false
  w.slowProcess = 400
  w.onWrite = { match: `/v2/tmp/${SID}`, run: () => { isHit = true; w.files.set('C:/give-up', '') } }
  const call = later(lock($, { action: 'wait', amounts: { cpu: 4 } }))
  await w.clock.advance(10_000)
  w.slowProcess = 0
  await w.clock.advance(MIN)
  expect(isHit).toBe(true)
  expect(call.done).toEqual({ interrupted: true })
  expect(leasesOn(w)).toEqual([])
  expect(waiterFile(w, SID)).toBeUndefined()
})

test('mutex mode: a wait cancelled while a free set is taken at once holds nothing', { ...MUTEXES, plugins: [CANCELLER] }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  let isHit = false
  w.slowProcess = 400
  w.onWrite = { match: '/owner-', run: () => { isHit = true; w.files.set('C:/give-up', '') } }
  const call = later(lock($, { action: 'wait', resources: ['cpu'] }))
  await w.clock.advance(10_000)
  w.slowProcess = 0
  await w.clock.advance(MIN)
  expect(isHit).toBe(true)
  expect(call.done).toEqual({ interrupted: true })
  expect(ownerOf(w)).toBeUndefined()
  expect(waiterFile(w, SID)).toBeUndefined()
})

test('wait: named nothing, it takes the set the poll has reserved since the last one timed out', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const name = leaseAs(w, 'other', { cpu: 16 })
  const first = later(lock($, { action: 'wait', resources: ['cpu'], exclusive: true, reason: 'bench', maxWaitMinutes: 1 }))
  await pass(w, 75_000, [name])
  expect(first.done?.note).toContain('no resources needed')
  freeLease(w, name)
  await w.clock.advance(20_000)
  expect(mine(w).map(l => l.lease.kind)).toEqual(['reservation'])
  expect(await lock($, { action: 'wait' })).toMatchObject({ acquired: true, granted: { cpu: 16 }, exclusive: ['cpu'] })
  expect(mine(w).map(l => [l.lease.kind, l.lease.reason])).toEqual([['tool', 'bench']])
  await lock($, { action: 'release' })
  expect((await lock($, { action: 'wait' })).error).toContain('name the resources')
})

test('mutex mode: named nothing, wait takes the reserved set', MUTEXES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other')
  expect((await lock($, { action: 'acquire', resources: ['cpu'] })).queued).toBe(true)
  freeLock(w)
  await w.clock.advance(20_000)
  expect(waiterFile(w, SID)).toBeUndefined()
  expect(await lock($, { action: 'wait' })).toMatchObject({ acquired: true, resources: ['cpu'] })
  // Held, no longer reserved.
  await w.clock.advance(5 * MIN)
  expect(ownerOf(w)?.sessionId).toBe(SID)
})

for (const action of ['wait', 'acquire']) {
  test(`${action}: asked for the moment a wait timed out amid its commit, what it answers is held`, LEASES, async ($, on) => {
    shell(on)
    const w = await rig($, on)
    machineIs(w, 16, 32_768, 2_048)
    const name = leaseAs(w, 'other', { cpu: 16 })
    let isTimedOut: unknown
    let didCommit = false
    const call = later(lock($, { action: 'wait', amounts: { cpu: 4 }, maxWaitMinutes: 0.77 }).then(a => {
      isTimedOut = didCommit && a.queued
      return lock($, { action, amounts: { cpu: 4 } })
    }))
    await pass(w, 30_000, [name])
    freeLease(w, name)
    w.slowProcess = 300
    w.onWrite = { match: `/v2/tmp/${SID}`, run: () => { didCommit = true } }
    await w.clock.advance(25_000)
    w.slowProcess = 0
    await w.clock.advance(MIN)
    expect(isTimedOut).toBe(true)
    expect(call.done).toMatchObject({ acquired: true, granted: { cpu: 4 } })
    expect(mine(w).map(l => l.lease.kind)).toEqual(['tool'])
    expect((await lock($, { action: 'release' })).released).toEqual(['cpu'])
  })
}

test('wait: while it is open its owner cannot acquire something else', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const name = leaseAs(w, 'other', { ram: 28_000 })
  const call = later(lock($, { action: 'wait', amounts: { ram: 20_000 } }))
  await pass(w, 15_000, [name])
  const got = await lock($, { action: 'acquire', amounts: { cpu: 4 } })
  expect(got.acquired).toBe(false)
  expect(got.error).toContain('a wait of this owner is open')
  expect(mine(w)).toEqual([])
  expect(call.done).toBe(null)
  freeLease(w, name)
  await w.clock.advance(20_000)
  expect(call.done?.acquired).toBe(true)
  expect((await lock($, { action: 'acquire', amounts: { cpu: 4 } })).acquired).toBe(true)
})

test('wait: it ends, its place kept, once its owner has come to hold something', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  w.agents.push({ id: 'a1', status: 'running' })
  const name = leaseAs(w, 'other', { ram: 28_000 })
  const call = later(lock($, { action: 'wait', amounts: { ram: 20_000 }, agentId: 'a1' }))
  await pass(w, 15_000, [name])
  expect((await lock($, { action: 'acquire', amounts: { cpu: 4 }, shareWithSubagents: true })).acquired).toBe(true)
  await pass(w, 15_000, [name])
  expect(call.done).toMatchObject({ acquired: false, queued: true, holding: ['cpu'] })
  expect(waiterFile(w, `${SID}_a1`)).toBeDefined()
})
