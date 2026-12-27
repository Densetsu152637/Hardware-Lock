import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { MIN, MUTEX, NOW, SID, addWaiter, bashLater, freeLock, holdAs, lock, notes, ownerOf, rig, shell, waiterFile } from './harness'
import type { World } from './harness'
import { LEASES as LEASE_MODE, leaseAs, leasesOn, machineIs, v2Dir } from './leaserig'

// The tool's `peek` (looks, takes nothing) and `wait` (stays open in line until the lease is held).

/** Minutes of mock time, polled every 15 s, take seconds of real time on a slow runner. */
const LEASES = { ...LEASE_MODE, timeoutMs: 60_000 }

type Answer = Record<string, any>

/** Frees another session's lease, as its release does. */
const freeLease = (w: World, name: string): void => {
  const dir = `${v2Dir(w)}/leases/${name}`
  for (const k of [...w.files.keys()]) if (k.startsWith(`${dir}/`)) w.files.delete(k)
  w.dirs.delete(dir)
}
/** Keeps another session's lease alive over `ms` of mock time. */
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
const picture = (w: World): string => JSON.stringify([[...w.files].sort(), [...w.dirs].sort()])

test('peek: a free set fits; nothing is taken, queued, written or cleaned up', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  leaseAs(w, 'dead', { cpu: 1 }, { ageMs: 5 * MIN })
  addWaiter(w, 'gone', w.clock.now() - 60 * MIN, w.clock.now() - 60 * MIN)
  const before = picture(w)
  const got = await lock($, { action: 'peek', resources: ['cpu', 'ram'], amounts: { cpu: 4 }, reason: 'x' })
  expect(got).toMatchObject({ peek: true, fitsNow: true, wouldGrant: { cpu: 4 }, waitersAhead: 0 })
  expect(got.note).toContain('snapshot, not a promise')
  expect(picture(w)).toBe(before)
  await w.clock.advance(2 * MIN)
  expect(waiterFile(w, SID)).toBeUndefined()
  expect(mine(w)).toEqual([])
})

test('peek: names who holds what is short, the line, the estimates and the largest share, and acquire agrees', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  leaseAs(w, 'other', { cpu: 10 })
  addWaiter(w, 'first', w.clock.now() - MIN, w.clock.now(), ['cpu'])
  const before = picture(w)
  const got = await lock($, { action: 'peek', amounts: { cpu: 8 } })
  expect(got).toMatchObject({ fitsNow: false, waitersAhead: 1 })
  expect(got.holders[0]).toMatchObject({ resource: 'cpu', sessionId: 'other', amount: 10, expectedMinutesLeft: 20 })
  expect(got.note).toContain('estimates')
  expect(picture(w)).toBe(before)
  const n = Number(got.largestNow.cpu)
  expect(n).toBeGreaterThan(0)
  expect(n).toBeLessThan(8)
  expect((await lock($, { action: 'peek', amounts: { cpu: n + 1 } })).fitsNow).toBe(false)
  expect((await lock($, { action: 'acquire', amounts: { cpu: n } })).acquired).toBe(true)
})

test('peek: an owner in line keeps its place and sees it', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const name = leaseAs(w, 'other', { cpu: 16 })
  await lock($, { action: 'acquire', amounts: { cpu: 8 } })
  await pass(w, 30_000, [name])
  addWaiter(w, 'behind', w.clock.now(), w.clock.now(), ['cpu'])
  expect((await lock($, { action: 'peek', amounts: { cpu: 8 } })).waitersAhead).toBe(0)
  expect(waiterFile(w, SID)?.registeredAt).toBe(NOW)
})

test('wait: a set that is free is held at once', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const got = await lock($, { action: 'wait', amounts: { cpu: 4 }, reason: 'run' })
  expect(got).toMatchObject({ acquired: true, granted: { cpu: 4 } })
  expect(mine(w)[0]?.lease.kind).toBe('tool')
  expect(waiterFile(w, SID)).toBeUndefined()
})

test('wait: refused, it stays open in line and returns with the lease held after the release; nobody is told twice', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const name = leaseAs(w, 'other', { cpu: 16 })
  const call = later(lock($, { action: 'wait', amounts: { cpu: 4 }, reason: 'run', expectedMinutes: 7 }))
  await pass(w, 2 * MIN, [name])
  expect(call.done).toBe(null)
  expect(waiterFile(w, SID)).toMatchObject({ registeredAt: expect.any(Number), amounts: { cpu: 4 } })
  freeLease(w, name)
  await w.clock.advance(20_000)
  expect(call.done).toMatchObject({ acquired: true, granted: { cpu: 4 }, waitedMinutes: 2 })
  expect(mine(w)).toHaveLength(1)
  expect(mine(w)[0]?.lease).toMatchObject({ kind: 'tool', reservedUntil: 0 })
  expect(waiterFile(w, SID)).toBeUndefined()
  // Held, not reserved: it outlives the 2 minutes of a reservation.
  await w.clock.advance(5 * MIN)
  expect(mine(w)).toHaveLength(1)
  expect([...notes(w), ...w.submitted, ...w.sent]).toEqual([])
  expect((await lock($, { action: 'release' })).released).toEqual(['cpu'])
  expect(mine(w)).toEqual([])
})

test('wait: its time over, it answers with the place, which stays for the next call; that call needs no resources', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const name = leaseAs(w, 'other', { cpu: 16 })
  const first = later(lock($, { action: 'wait', amounts: { cpu: 4 }, reason: 'run', maxWaitMinutes: 1 }))
  await pass(w, 75_000, [name])
  expect(first.done).toMatchObject({ acquired: false, queued: true, place: 1, waitersAhead: 0 })
  expect(first.done?.note).toContain('Still queued, place 1')
  expect(first.done?.holders[0]).toMatchObject({ resource: 'cpu', sessionId: 'other' })
  const since = waiterFile(w, SID)?.registeredAt
  addWaiter(w, 'behind', w.clock.now(), w.clock.now() + MIN, ['cpu'])
  const second = later(lock($, { action: 'wait' }))
  await pass(w, 30_000, [name])
  expect(second.done).toBe(null)
  expect(waiterFile(w, SID)?.registeredAt).toBe(since)
  freeLease(w, name)
  await w.clock.advance(20_000)
  expect(second.done).toMatchObject({ acquired: true, granted: { cpu: 4 } })
})

test('wait: timed out and still in line, the owner is told of a reservation as after an acquire; wait then takes it', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const name = leaseAs(w, 'other', { cpu: 16 })
  const first = later(lock($, { action: 'wait', amounts: { cpu: 4 }, maxWaitMinutes: 1 }))
  await pass(w, 75_000, [name])
  expect(first.done?.queued).toBe(true)
  freeLease(w, name)
  await w.clock.advance(20_000)
  expect(w.submitted).toHaveLength(1)
  expect(mine(w)[0]?.lease.kind).toBe('reservation')
  expect(await lock($, { action: 'wait', amounts: { cpu: 4 } })).toMatchObject({ acquired: true })
  expect(mine(w).map(l => l.lease.kind)).toEqual(['tool'])
})

test('wait: one call waits 9 minutes at most, whatever is asked, and spends no time of its own', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const name = leaseAs(w, 'other', { cpu: 16 })
  const call = later(lock($, { action: 'wait', amounts: { cpu: 4 }, maxWaitMinutes: 600 }))
  await pass(w, 8.5 * MIN, [name])
  expect(call.done).toBe(null)
  await pass(w, MIN, [name])
  expect(call.done).toMatchObject({ queued: true, waitedMinutes: 9 })
  expect(w.ran.some(r => r.startsWith('ping -n 11 '))).toBe(true)
})

test('wait: an owner that holds something is refused and told to wait for the full set', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  leaseAs(w, 'other', { ram: 28_000 })
  expect((await lock($, { action: 'acquire', amounts: { cpu: 4 } })).acquired).toBe(true)
  const got = await lock($, { action: 'wait', amounts: { ram: 20_000 } })
  expect(got).toMatchObject({ acquired: false, queued: false, holding: ['cpu'] })
  expect(got.note).toContain('(cpu, ram)')
  expect(waiterFile(w, SID)).toBeUndefined()
  // What needs no waiting is no hold-and-wait.
  expect((await lock($, { action: 'wait', amounts: { ram: 1_024 } })).acquired).toBe(true)
})

test('wait: a subagent under its main loop\'s shared set is refused too', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  leaseAs(w, 'other', { ram: 28_000 })
  await lock($, { action: 'acquire', amounts: { cpu: 4 }, shareWithSubagents: true })
  expect(await lock($, { action: 'wait', amounts: { ram: 20_000 }, agentId: 'a1' })).toMatchObject({ acquired: false, holding: ['cpu'] })
})

test('wait: main loop and subagent of one session are two owners, served in line order', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  w.agents.push({ id: 'a1', status: 'running' })
  const name = leaseAs(w, 'other', { cpu: 16 })
  const main = later(lock($, { action: 'wait', amounts: { cpu: 12 } }))
  await pass(w, 15_000, [name])
  const sub = later(lock($, { action: 'wait', amounts: { cpu: 12 }, agentId: 'a1' }))
  await pass(w, 30_000, [name])
  expect(waiterFile(w, SID)).toBeDefined()
  expect(waiterFile(w, `${SID}_a1`)).toBeDefined()
  freeLease(w, name)
  await w.clock.advance(MIN)
  expect(main.done).toMatchObject({ acquired: true })
  expect(sub.done).toBe(null)
  await lock($, { action: 'release' })
  await w.clock.advance(MIN)
  expect(sub.done).toMatchObject({ acquired: true })
  expect(mine(w).map(l => l.lease.agentId)).toEqual(['a1'])
})

test('wait: a subagent that ends while it waits leaves the queue and is given nothing', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  w.agents.push({ id: 'a1', status: 'running' })
  const name = leaseAs(w, 'other', { cpu: 16 })
  const sub = later(lock($, { action: 'wait', amounts: { cpu: 4 }, agentId: 'a1' }))
  await pass(w, 30_000, [name])
  await $.turn.complete({ turnId: 't', agentId: 'a1', reason: 'aborted', answer: '', durationMs: 1, isAborted: true } as never)
  freeLease(w, name)
  await w.clock.advance(MIN)
  expect(sub.done?.acquired).toBe(false)
  expect(waiterFile(w, `${SID}_a1`)).toBeUndefined()
  expect(mine(w)).toEqual([])
})

test('wait: a session that ends while it waits is given nothing', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const name = leaseAs(w, 'other', { cpu: 16 })
  const call = later(lock($, { action: 'wait', amounts: { cpu: 4 } }))
  await pass(w, 30_000, [name])
  await $.session.end({ sessionId: SID, reason: 'other' } as never)
  freeLease(w, name)
  await w.clock.advance(MIN)
  expect(call.done?.acquired).toBe(false)
  expect(mine(w)).toEqual([])
})

/**
 * A plugin above the mod that gives a tool call up once the file `C:/give-up` exists, as an interruption does: the call is
 * answered without the mod, whose `next.signal` aborts. Self-contained, as the engine wants an inline plugin.
 */
const CANCELLER = {
  name: 'canceller', tier: 'prepend' as const,
  register: (on: On) => {
    on('tool.call', async ($, e, next) => {
      const gone = async () => {
        while (!(await $.fs.exists('C:/give-up'))) await $.clock.sleep(1_000)
        return { result: '{"interrupted":true}' } as never
      }
      return Promise.race([next(e), gone()])
    })
  },
}
const CANCEL = { ...LEASES, plugins: [CANCELLER] }

test('wait: cancelled, it leaves the queue and gets no lease when the set frees', CANCEL, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const name = leaseAs(w, 'other', { cpu: 16 })
  const call = later(lock($, { action: 'wait', amounts: { cpu: 4 } }))
  await pass(w, 30_000, [name])
  expect(call.done).toBe(null)
  expect(waiterFile(w, SID)).toBeDefined()
  w.files.set('C:/give-up', '')
  await w.clock.advance(2_000)
  expect(call.done).toEqual({ interrupted: true })
  await w.clock.advance(15_000)
  expect(waiterFile(w, SID)).toBeUndefined()
  freeLease(w, name)
  await w.clock.advance(MIN)
  expect(leasesOn(w)).toEqual([])
  expect([...notes(w), ...w.submitted]).toEqual([])
})

test('wait: cancelled while its lease is being committed, the lease goes back', CANCEL, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const name = leaseAs(w, 'other', { cpu: 16 })
  const call = later(lock($, { action: 'wait', amounts: { cpu: 4 } }))
  await pass(w, 30_000, [name])
  freeLease(w, name)
  let hit = false
  w.slowProcess = 700
  w.onWrite = { match: `/v2/tmp/${SID}`, run: () => { hit = true; w.files.set('C:/give-up', '') } }
  await w.clock.advance(20_000)
  w.slowProcess = 0
  await w.clock.advance(MIN)
  expect(hit).toBe(true)
  expect(call.done).toEqual({ interrupted: true })
  expect(leasesOn(w)).toEqual([])
  expect(waiterFile(w, SID)).toBeUndefined()
})

test('wait: its time over while the lease is being committed, nothing is held unknown to it and the place stays', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const name = leaseAs(w, 'other', { cpu: 16 })
  const call = later(lock($, { action: 'wait', amounts: { cpu: 4 }, maxWaitMinutes: 0.77 }))
  await pass(w, 30_000, [name])
  const since = waiterFile(w, SID)?.registeredAt
  freeLease(w, name)
  w.slowProcess = 300
  let timedOutAtCommit = false
  w.onWrite = { match: `/v2/tmp/${SID}`, run: () => { timedOutAtCommit = call.done === null } }
  await w.clock.advance(20_000)
  w.slowProcess = 0
  await w.clock.settle()
  expect(timedOutAtCommit).toBe(true)
  expect(call.done).toMatchObject({ acquired: false, queued: true })
  expect(leasesOn(w).filter(l => l.lease.kind === 'tool')).toEqual([])
  expect(waiterFile(w, SID)?.registeredAt).toBe(since)
  await w.clock.advance(20_000)
  expect(leasesOn(w).map(l => l.lease.kind)).toEqual(['reservation'])
  expect(w.submitted).toHaveLength(1)
})

test('wait: without a process to sleep in it waits on the clock, and stays in line when its time is over', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  w.noSleeper = true
  const name = leaseAs(w, 'other', { cpu: 16 })
  const call = later(lock($, { action: 'wait', amounts: { cpu: 4 }, maxWaitMinutes: 1 }))
  await pass(w, 75_000, [name])
  expect(call.done).toMatchObject({ acquired: false, queued: true, place: 1 })
})

test('wait: a command of the same owner refused beside it does not take over its entry', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const name = leaseAs(w, 'other', { cpu: 16 })
  const call = later(lock($, { action: 'wait', amounts: { cpu: 4 }, reason: 'mine' }))
  await pass(w, 15_000, [name])
  expect((await bashLater($, w, 'cargo build -j 9')).deny).toContain('is held')
  await w.clock.settle()
  expect(waiterFile(w, SID)).toMatchObject({ reason: 'mine', amounts: { cpu: 4 } })
  expect(call.done).toBe(null)
})

test('refusals name both ways, and a bare wait takes what the refused command asked for', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const name = leaseAs(w, 'other', { cpu: 16 })
  const denied = await bashLater($, w, 'cargo build -j 6')
  expect(denied.deny).toContain('do other ready work')
  expect(denied.deny).toContain('action "wait"')
  await w.clock.settle()
  const asked = waiterFile(w, SID)?.amounts as Record<string, unknown>
  expect(asked.cpu).toBe(6)
  const call = later(lock($, { action: 'wait' }))
  await pass(w, 15_000, [name])
  expect(waiterFile(w, SID)?.amounts).toEqual(asked)
  freeLease(w, name)
  await w.clock.advance(20_000)
  expect(call.done).toMatchObject({ acquired: true, granted: { cpu: 6 } })
  const refused = await lock($, { action: 'acquire', amounts: { cpu: 16 }, agentId: 'a1' })
  expect(refused.note).toContain('Go on with other ready work')
  expect(refused.note).toContain('"wait"')
})

test('older sessions: a waiting owner\'s entry on disk is the one an acquire writes', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const name = leaseAs(w, 'other', { cpu: 16 })
  await lock($, { action: 'acquire', amounts: { cpu: 4 }, reason: 'r' })
  const byAcquire = Object.keys(waiterFile(w, SID) ?? {}).sort()
  await lock($, { action: 'release' })
  const call = later(lock($, { action: 'wait', amounts: { cpu: 4 }, reason: 'r' }))
  await pass(w, 15_000, [name])
  expect(Object.keys(waiterFile(w, SID) ?? {}).sort()).toEqual(byAcquire)
  expect(call.done).toBe(null)
})

test('mutex mode: peek leaves no trace; wait holds the lock itself after the release', { ...MUTEX, timeoutMs: 60_000 }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 1_000)
  const before = picture(w)
  const seen = await lock($, { action: 'peek', resources: ['cpu', 'ram'] })
  expect(seen).toMatchObject({ fitsNow: false, waitersAhead: 0 })
  expect(seen.holders[0]).toMatchObject({ resource: 'cpu', sessionId: 'other' })
  expect((await lock($, { action: 'peek', resources: ['ram'] })).fitsNow).toBe(true)
  expect(picture(w)).toBe(before)
  const call = later(lock($, { action: 'wait', resources: ['cpu'] }))
  await w.clock.advance(30_000)
  expect(call.done).toBe(null)
  freeLock(w)
  await w.clock.advance(20_000)
  expect(call.done).toMatchObject({ acquired: true })
  await w.clock.advance(5 * MIN)
  expect(ownerOf(w)?.sessionId).toBe(SID)
  expect([...notes(w), ...w.submitted]).toEqual([])
  expect(await lock($, { action: 'wait', resources: ['cpu'] })).toMatchObject({ acquired: true })
  await lock($, { action: 'release' })
  expect(ownerOf(w)).toBeUndefined()
})
