import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { MUTEX, NOW, SID, addWaiter, freeLock, holdAs, lock, notes, ownerOf, rig, shell, waiterFile } from './harness'
import type { World } from './harness'
import { LEASES as LEASE_MODE, leaseAs, leasesOn, machineIs, v2Dir } from './leaserig'

// A queued owner that calls `wait` keeps its place and what the poll reserved for it, however the two overlap.

const LEASES = { ...LEASE_MODE, timeoutMs: 60_000 }
const MUTEXES = { ...MUTEX, timeoutMs: 60_000 }
const POLL = 15_000

type Answer = Record<string, any>

const freeLease = (w: World, name: string): void => {
  const dir = `${v2Dir(w)}/leases/${name}`
  for (const k of [...w.files.keys()]) if (k.startsWith(`${dir}/`)) w.files.delete(k)
  w.dirs.delete(dir)
}
const later = (promise: Promise<Answer>): { done: Answer | null } => {
  const out: { done: Answer | null } = { done: null }
  void promise.then(a => { out.done = a }, (err: unknown) => { out.done = { threw: String(err) } })
  return out
}
const mine = (w: World) => leasesOn(w).filter(l => l.lease.sessionId === SID)

/** Lets `ms` pass in small steps and says every time of registration the owner's entry had meanwhile. */
const registrations = async (w: World, ms: number, seen = new Set<number>()): Promise<Set<number>> => {
  for (let t = 0; t < ms; t += 100) {
    await w.clock.advance(100)
    const at = waiterFile(w, SID)?.registeredAt
    if (typeof at === 'number') seen.add(at)
  }
  return seen
}

/** The wait begins `before` ms ahead of the poll and the holder releases `after` ms into it, so the poll's reservation lands beside the wait's first attempt. */
const OVERLAPS = [[2_600, 1_200], [2_400, 1_600], [2_200, 1_600], [2_000, 1_600], [2_000, 1_400], [1_800, 1_400], [1_600, 1_200]] as const

for (const [before, after] of OVERLAPS) {
  test(`wait: called ${before} ms before the poll that reserves its set, it has that set and its place`, LEASES, async ($, on) => {
    shell(on)
    const w = await rig($, on)
    machineIs(w, 16, 32_768, 2_048)
    const name = leaseAs(w, 'other', { cpu: 16 })
    expect((await lock($, { action: 'acquire', amounts: { cpu: 16 } })).queued).toBe(true)
    const start = w.clock.now()
    addWaiter(w, 'behind', start + 5_000, start + 5_000)
    await w.clock.advance(POLL - before)
    w.slowProcess = 300
    const call = later(lock($, { action: 'wait', amounts: { cpu: 16 }, expectedMinutes: 7, shareWithSubagents: true }))
    const seen = await registrations(w, after)
    freeLease(w, name)
    await registrations(w, 2 * POLL, seen)
    expect([...seen]).toEqual([NOW])
    expect(call.done).toMatchObject({ acquired: true, granted: { cpu: 16 } })
    expect(mine(w).map(l => [l.lease.kind, l.lease.shared, l.lease.expectedEndAt - l.lease.acquiredAt])).toEqual([['tool', true, 7 * 60_000]])
    expect(waiterFile(w, SID)).toBeUndefined()
    // The open call answers with the set: nobody is told of a reservation besides.
    expect([...notes(w), ...w.submitted]).toEqual([])
  })
}

/** Mutex mode: the first attempt is still reading the second lock when both are freed and the poll reserves them. */
const overlapInMutexMode = async (w: World, $: Parameters<typeof lock>[0], input: Answer): Promise<{ call: { done: Answer | null }; seen: Set<number> }> => {
  holdAs(w, 'other', 0, {}, 'cpu')
  holdAs(w, 'other', 0, {}, 'ram')
  expect((await lock($, { action: 'acquire', resources: ['cpu', 'ram'] })).queued).toBe(true)
  const start = w.clock.now()
  addWaiter(w, 'behind', start + 5_000, start + 5_000)
  await w.clock.advance(POLL - 500)
  w.slowReads = { match: '/locks/ram', ms: 2_000 }
  const call = later(lock($, { action: 'wait', ...input }))
  const seen = await registrations(w, 200)
  freeLock(w, 'cpu')
  freeLock(w, 'ram')
  await registrations(w, 5_000, seen)
  w.slowReads = undefined
  await registrations(w, 2 * POLL, seen)
  return { call, seen }
}

for (const resources of [['cpu', 'ram'], ['cpu']]) {
  test(`mutex mode: wait for ${resources.join(' and ')} takes what the poll reserved during its first attempt`, MUTEXES, async ($, on) => {
    shell(on)
    const w = await rig($, on)
    const { call, seen } = await overlapInMutexMode(w, $, { resources })
    expect([...seen]).toEqual([NOW])
    expect(call.done).toMatchObject({ acquired: true, resources })
    await w.clock.advance(5 * 60_000)
    expect(ownerOf(w)?.sessionId).toBe(SID)
    // What was reserved beyond the wait's set went back.
    expect(ownerOf(w, 'ram')?.sessionId).toBe(resources.includes('ram') ? SID : undefined)
    expect([...notes(w), ...w.submitted]).toEqual([])
  })
}

test('mutex mode: a wait for something else gives back what the poll reserved during its first attempt', MUTEXES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'third', 0, {}, 'gpu')
  const { call } = await overlapInMutexMode(w, $, { resources: ['ram', 'gpu'] })
  expect(call.done).toBe(null)
  expect(ownerOf(w, 'cpu')).toBeUndefined()
  expect(ownerOf(w, 'ram')).toBeUndefined()
  expect(waiterFile(w, SID)?.resources).toEqual(['gpu', 'ram'])
})

test('wait: a first attempt that is too slow with the reservation loses neither the set nor the place', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const name = leaseAs(w, 'other', { cpu: 16 })
  expect((await lock($, { action: 'acquire', amounts: { cpu: 16 } })).queued).toBe(true)
  await w.clock.advance(POLL - 100)
  freeLease(w, name)
  w.slowProcess = 300
  await w.clock.advance(400)
  expect(mine(w)).toEqual([])
  const call = later(lock($, { action: 'wait', amounts: { cpu: 16 } }))
  for (let i = 0; i < 100 && mine(w).length === 0; i++) await w.clock.advance(100)
  expect(mine(w).map(l => l.lease.kind)).toEqual(['reservation'])
  // The rename that would turn the reservation into the lease hangs, once the poll has taken the entry out of line.
  let isHit = false
  w.onWrite = { match: '/v2/tmp/', run: () => { isHit = true; w.slowProcess = 50_000 } }
  await w.clock.advance(60_000)
  expect(isHit).toBe(true)
  w.slowProcess = 0
  const seen = await registrations(w, 3 * POLL)
  expect([...seen].filter(at => at !== NOW)).toEqual([])
  expect(call.done).toMatchObject({ acquired: true, granted: { cpu: 16 } })
  expect(mine(w).map(l => l.lease.kind)).toEqual(['tool'])
})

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

test('wait: cancelled while the poll reserves its set, nothing is held, kept or told', { ...LEASES, plugins: [CANCELLER] }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const name = leaseAs(w, 'other', { cpu: 16 })
  expect((await lock($, { action: 'acquire', amounts: { cpu: 16 } })).queued).toBe(true)
  await w.clock.advance(POLL - 2_000)
  w.slowProcess = 300
  const call = later(lock($, { action: 'wait', amounts: { cpu: 16 } }))
  await w.clock.advance(1_600)
  freeLease(w, name)
  for (let i = 0; i < 100 && mine(w).length === 0; i++) await w.clock.advance(100)
  expect(mine(w).map(l => l.lease.kind)).toEqual(['reservation'])
  w.files.set('C:/give-up', '')
  await w.clock.advance(20_000)
  expect(call.done).toEqual({ interrupted: true })
  expect(leasesOn(w)).toEqual([])
  expect(waiterFile(w, SID)).toBeUndefined()
  expect([...notes(w), ...w.submitted]).toEqual([])
})

test('mutex mode: a wait cancelled in its first attempt leaves nothing the poll reserved meanwhile', { ...MUTEXES, plugins: [CANCELLER] }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 0, {}, 'cpu')
  holdAs(w, 'other', 0, {}, 'ram')
  expect((await lock($, { action: 'acquire', resources: ['cpu', 'ram'] })).queued).toBe(true)
  await w.clock.advance(POLL - 500)
  w.slowReads = { match: '/locks/ram', ms: 2_000 }
  const call = later(lock($, { action: 'wait', resources: ['cpu', 'ram'] }))
  await w.clock.advance(200)
  freeLock(w, 'cpu')
  freeLock(w, 'ram')
  await w.clock.advance(1_000)
  w.files.set('C:/give-up', '')
  await w.clock.advance(20_000)
  expect(call.done).toEqual({ interrupted: true })
  expect(ownerOf(w, 'cpu')).toBeUndefined()
  expect(ownerOf(w, 'ram')).toBeUndefined()
  expect(waiterFile(w, SID)).toBeUndefined()
  expect([...notes(w), ...w.submitted]).toEqual([])
})
