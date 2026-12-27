import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { MUTEX, NOW, SID, freeLock, holdAs, lock, notes, ownerOf, rig, shell, waiterFile } from './harness'
import type { World } from './harness'
import { LEASES as LEASE_MODE, leaseAs, leasesOn, machineIs, v2Dir } from './leaserig'

// A `wait` never stays longer than it was asked to, whatever holds the session's lock chain up, and one that ends before
// it is in line says what the poll reserved for its owner meanwhile.

const LEASES = { ...LEASE_MODE, timeoutMs: 60_000 }
const MUTEXES = { ...MUTEX, timeoutMs: 60_000 }
const POLL = 15_000
/** What a wait may take besides its own time: the first attempt (at most 10 s), the entry's write and one look. */
const ATTEMPT_MS = 12_000
const HANG_MS = 100_000

type Engine = Parameters<typeof lock>[0]
type Answer = Record<string, any>

const later = (promise: Promise<Answer>): { done: Answer | null } => {
  const out: { done: Answer | null } = { done: null }
  void promise.then(a => { out.done = a }, (err: unknown) => { out.done = { threw: String(err) } })
  return out
}
const freeLease = (w: World, name: string): void => {
  const dir = `${v2Dir(w)}/leases/${name}`
  for (const k of [...w.files.keys()]) if (k.startsWith(`${dir}/`)) w.files.delete(k)
  w.dirs.delete(dir)
}
const mine = (w: World) => leasesOn(w).filter(l => l.lease.sessionId === SID)

/** Subagent a1 gives its hold back, and the process that removes it hangs on the session's lock chain; later processes run. */
const hangChain = async (w: World, $: Engine): Promise<{ done: Answer | null }> => {
  w.slowProcess = HANG_MS
  const hung = later(lock($, { action: 'release', agentId: 'a1' }))
  await w.clock.advance(10)
  w.slowProcess = 0
  expect(hung.done).toBe(null)
  return hung
}

/** How long (ms) until a call has its answer, looked at every 500 ms, at most `max`. */
const answeredAfter = async (w: World, call: { done: Answer | null }, max: number): Promise<number> => {
  const from = w.clock.now()
  while (call.done === null && w.clock.now() - from < max) await w.clock.advance(500)
  return w.clock.now() - from
}

test('wait: a process that hangs on the lock chain does not keep it past its time, and the place stays', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  w.agents.push({ id: 'a1', status: 'running' })
  const name = leaseAs(w, 'other', { cpu: 16 })
  expect(await lock($, { action: 'acquire', amounts: { ram: 1_000 }, agentId: 'a1' })).toMatchObject({ acquired: true })
  expect((await lock($, { action: 'acquire', amounts: { cpu: 16 } })).queued).toBe(true)
  await w.clock.advance(5_000)
  const hung = await hangChain(w, $)
  const call = later(lock($, { action: 'wait', amounts: { cpu: 16 }, maxWaitMinutes: 0.5 }))
  const took = await answeredAfter(w, call, 150_000)
  expect(call.done).toMatchObject({ acquired: false, queued: true })
  expect(took >= 30_000 && took <= 30_000 + ATTEMPT_MS).toBe(true)
  expect(waiterFile(w, SID)?.registeredAt).toBe(NOW)
  expect(hung.done === null || w.clock.now() - NOW < HANG_MS).toBe(true)
  // The chain runs again: the place is still there, and serves the next call.
  freeLease(w, name)
  const next = later(lock($, { action: 'wait' }))
  await answeredAfter(w, next, HANG_MS + 2 * POLL)
  expect(next.done).toMatchObject({ acquired: true, granted: { cpu: 16 } })
})

test('mutex mode: a process that hangs on the lock chain does not keep a wait past its time, and the place stays', MUTEXES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  w.agents.push({ id: 'a1', status: 'running' })
  holdAs(w, 'other', 0, {}, 'cpu')
  expect(await lock($, { action: 'acquire', resources: ['ram'], agentId: 'a1' })).toMatchObject({ acquired: true })
  expect((await lock($, { action: 'acquire', resources: ['cpu'] })).queued).toBe(true)
  await w.clock.advance(5_000)
  await hangChain(w, $)
  const call = later(lock($, { action: 'wait', resources: ['cpu'], maxWaitMinutes: 0.5 }))
  const took = await answeredAfter(w, call, 150_000)
  expect(call.done).toMatchObject({ acquired: false, queued: true })
  expect(took >= 30_000 && took <= 30_000 + ATTEMPT_MS).toBe(true)
  expect(waiterFile(w, SID)?.registeredAt).toBe(NOW)
  freeLock(w, 'cpu')
  await w.clock.advance(HANG_MS + 2 * POLL)
  expect(ownerOf(w)?.sessionId).toBe(SID)
})

test('wait: what its owner came to keep is looked at on a chain that hangs, and the wait still ends in time', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  w.agents.push({ id: 'a1', status: 'running' }, { id: 'a2', status: 'running' })
  leaseAs(w, 'other', { cpu: 16 })
  await lock($, { action: 'acquire', amounts: { ram: 1_000 }, agentId: 'a1' })
  const call = later(lock($, { action: 'wait', amounts: { cpu: 16 }, agentId: 'a2', maxWaitMinutes: 0.5 }))
  await w.clock.advance(2_000)
  // Its main loop shares a set with it from now on, which ends the wait once the chain says so.
  expect(await lock($, { action: 'acquire', amounts: { ram: 1_000 }, shareWithSubagents: true })).toMatchObject({ acquired: true })
  await hangChain(w, $)
  const took = await answeredAfter(w, call, 150_000)
  expect(took <= 30_000 + ATTEMPT_MS).toBe(true)
  expect(call.done?.acquired).toBe(false)
  expect(waiterFile(w, `${SID}_a2`)).toBeDefined()
})

/** While the file `C:/slow-cwd` exists, the session's folder is told 5 s late: a call of the tool stays in its input checks. */
const SLOW_CHECKS = {
  name: 'slow-checks', tier: 'prepend' as const,
  register: (on: On) => {
    on('session.cwd', async ($, e, next) => {
      if (await $.fs.exists('C:/slow-cwd')) await $.clock.sleep(5_000)
      return next(e)
    })
    on('tool.call', async ($, e, next) => {
      const gone = async () => {
        while (!(await $.fs.exists('C:/give-up'))) await $.clock.sleep(100)
        return { result: '{"interrupted":true}' } as never
      }
      return Promise.race([next(e), gone()])
    })
  },
}

/** An owner in line for cpu calls `wait` with `input` just before the poll that reserves cpu for it; the call is in its checks until 4 s after. */
const reservedInChecks = async (w: World, $: Engine, free: () => void, input: Answer): Promise<{ done: Answer | null }> => {
  await w.clock.advance(POLL - 1_000)
  free()
  w.files.set('C:/slow-cwd', '')
  const call = later(lock($, { action: 'wait', ...input }))
  await w.clock.advance(3_000)
  expect(call.done).toBe(null)
  return call
}

for (const [what, input, error] of [
  ['an unknown resource', { resources: ['nonsense'] }, 'unknown resource'],
  ['an amount above capacity', { amounts: { cpu: 999 } }, 'cpu'],
] as const) {
  test(`wait: refused for ${what} while the poll reserves its owner's set, it names the reservation`, { ...LEASES, plugins: [SLOW_CHECKS] }, async ($, on) => {
    shell(on)
    const w = await rig($, on)
    machineIs(w, 16, 32_768, 2_048)
    const name = leaseAs(w, 'other', { cpu: 16 })
    expect((await lock($, { action: 'acquire', amounts: { cpu: 16 } })).queued).toBe(true)
    const call = await reservedInChecks(w, $, () => freeLease(w, name), input)
    expect(mine(w).map(l => l.lease.kind)).toEqual(['reservation'])
    await w.clock.advance(5_000)
    expect(call.done?.acquired).toBe(false)
    expect(call.done?.error).toContain(error)
    expect(call.done?.reservation).toContain('(cpu) is free and is now reserved for you')
    expect([...notes(w), ...w.submitted]).toEqual([])
  })
}

test('mutex mode: a wait refused for an unknown resource while the poll reserves its owner\'s set names the reservation', { ...MUTEXES, plugins: [SLOW_CHECKS] }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 0, {}, 'cpu')
  expect((await lock($, { action: 'acquire', resources: ['cpu'] })).queued).toBe(true)
  const call = await reservedInChecks(w, $, () => freeLock(w, 'cpu'), { resources: ['nonsense'] })
  expect(ownerOf(w)?.sessionId).toBe(SID)
  await w.clock.advance(5_000)
  expect(call.done?.error).toContain('unknown resource')
  expect(call.done?.reservation).toContain('(cpu) is free and is now reserved for you')
})

test('wait: cancelled in its checks while the poll reserves its owner\'s set, the reservation goes back', { ...LEASES, plugins: [SLOW_CHECKS] }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const name = leaseAs(w, 'other', { cpu: 16 })
  expect((await lock($, { action: 'acquire', amounts: { cpu: 16 } })).queued).toBe(true)
  const call = await reservedInChecks(w, $, () => freeLease(w, name), { resources: ['nonsense'] })
  w.files.set('C:/give-up', '')
  await w.clock.advance(20_000)
  expect(call.done).toEqual({ interrupted: true })
  expect(mine(w)).toEqual([])
  expect(waiterFile(w, SID)).toBeUndefined()
})
