import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

import { MIN, NOW, SID, addWaiter, bash, bashLater, freeLock, heldDirs, holdAs, lock, ownerOf, rig, shell, waiterFile, MUTEX } from './harness'
import type { World } from './harness'

const setup = async ($: Engine, on: On) => {
  shell(on)
  return rig($, on)
}

// ---- B1: a waiter's place counts only while it could be served ---------------------------------------------------------------

test('queue: a cpu job runs while a waiter for cpu and a busy disk waits, because that waiter cannot run yet', MUTEX, async ($, on) => {
  const w = await setup($, on)
  holdAs(w, 'other', 1_000, {}, 'disk-1')
  addWaiter(w, 'big', NOW - MIN, NOW, ['cpu', 'disk-1'])
  expect((await bash($, 'cargo bench')).deny).toBeUndefined()
  expect(heldDirs(w)).toEqual(['disk-1'])
  // The waiter keeps its place on the busy resource itself.
  expect((await lock($, { action: 'acquire', resources: ['disk-1'], reason: 'x' })).holders[0]).toMatchObject({ resource: 'disk-1', sessionId: 'other' })
})

test('queue: an owner that already holds the disk a waiter needs is not held back from the cpu (no deadlock)', MUTEX, async ($, on) => {
  const w = await setup($, on)
  expect((await lock($, { action: 'acquire', resources: ['disk-1'], reason: 'copy' })).acquired).toBe(true)
  addWaiter(w, 'big', NOW - MIN, NOW, ['cpu', 'disk-1'])
  const got = await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })
  expect(got.acquired).toBe(true)
  expect(heldDirs(w)).toEqual(['cpu', 'disk-1'])
})

test('queue: a waiter whose whole set is free keeps its place against a newcomer, and the poll reserves the set for it', MUTEX, async ($, on) => {
  const w = await setup($, on)
  holdAs(w, 'other', 1_000, {}, 'disk-1')
  expect((await lock($, { action: 'acquire', resources: ['cpu', 'disk-1'], reason: 'x' })).acquired).toBe(false)
  freeLock(w, 'disk-1')
  // Before the next poll a newcomer (a subagent of the same session) asks for the cpu: it is next in line for the queued owner.
  const denied = await bashLater($, w, 'cargo bench', 'Bash', { agentId: 'a2' })
  expect(denied.deny).toContain(`cpu is next in line for session ${SID}`)
  await w.clock.advance(15_000)
  expect(heldDirs(w)).toEqual(['cpu', 'disk-1'])
  expect(ownerOf(w, 'cpu')).toMatchObject({ sessionId: SID, agentId: '' })
  expect(w.submitted).toHaveLength(1)
})

test('queue: the poll serves a waiter behind one that cannot run yet', MUTEX, async ($, on) => {
  const w = await setup($, on)
  holdAs(w, 'other', 1_000, {}, 'disk-1')
  holdAs(w, 'third', 1_000, {}, 'cpu')
  addWaiter(w, 'early', NOW - MIN, NOW, ['cpu', 'disk-1'])
  expect((await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })).acquired).toBe(false)
  freeLock(w, 'cpu')
  await w.clock.advance(15_000)
  expect(ownerOf(w, 'cpu')?.sessionId).toBe(SID)
})

test('queue: a waiter that could run now goes before a later one on the same resource', MUTEX, async ($, on) => {
  const w = await setup($, on)
  holdAs(w, 'other', 1_000, {}, 'cpu')
  expect((await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })).acquired).toBe(false)
  addWaiter(w, 'early', NOW - MIN, NOW, ['cpu'])
  freeLock(w, 'cpu')
  await w.clock.advance(15_000)
  expect(heldDirs(w)).toEqual([])
  expect(w.submitted).toEqual([])
})

// ---- B2: the hook stays inside its budget -------------------------------------------------------------------------------------

test('budget: a slow chain of lock work is not waited for past the budget; the command is refused, the owner queued, nothing leaks', MUTEX, async ($, on) => {
  const w = await setup($, on)
  w.slowProcess = 6_000
  const pending = bash($, 'cargo bench')
  let settled = false
  void pending.then(() => { settled = true })
  await w.clock.advance(9_000)
  expect(settled).toBe(true)
  const denied = await pending
  expect(denied.deny).toContain('busy and could not be checked in time')
  // The owner is in line at once; its entry (written whole, through a rename, which the slow runner delays) follows behind.
  expect(w.statuses.at(-1)).toContain('Waiting for hardware lock: cpu')
  await w.clock.advance(7_000)
  expect(waiterFile(w, SID)).toMatchObject({ resources: ['cpu'] })
  // The acquisition that was given up finishes in the background and is given back.
  await w.clock.advance(60_000)
  w.slowProcess = 0
  await w.clock.advance(60_000)
  expect(w.ran.some(c => c.includes('stale-release'))).toBe(true)
  // What is left is the reservation the poll made for the queued owner, and it is the owner's alone.
  expect(waiterFile(w, SID)).toBeUndefined()
  expect(heldDirs(w)).toEqual(['cpu'])
  expect(ownerOf(w, 'cpu')?.sessionId).toBe(SID)
  expect((await lock($, { action: 'release' })).released).toEqual(['cpu'])
  expect(heldDirs(w)).toEqual([])
})

test('budget: the tool\'s own acquire answers busy rather than overrun, and queues the owner', MUTEX, async ($, on) => {
  const w = await setup($, on)
  w.slowProcess = 6_000
  const pending = lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })
  await w.clock.advance(10_000)
  const got = await pending
  expect(got.acquired).toBe(false)
  expect(got.error).toBe('busy')
  expect(got.queued).toBe(true)
  expect(got.note).toContain('queued')
  expect(w.statuses.at(-1)).toContain('Waiting for hardware lock: cpu')
  await w.clock.advance(7_000)
  expect(waiterFile(w, SID)).toMatchObject({ resources: ['cpu'] })
  w.slowProcess = 0
  await w.clock.advance(120_000)
  // The abandoned take was given back, and the poll reserved the set for the queued owner.
  expect(heldDirs(w)).toEqual(['cpu'])
  expect(waiterFile(w, SID)).toBeUndefined()
  expect(w.submitted).toHaveLength(1)
})

test('budget: a subagent\'s end is not held up by the release of its locks', MUTEX, async ($, on) => {
  const w = await setup($, on)
  await bash($, 'cargo bench', 'Bash', { agentId: 'a1', run_in_background: true })
  expect(heldDirs(w)).toEqual(['cpu'])
  w.slowProcess = 6_000
  // No clock moves: the report returns at once, and the release goes on behind it.
  await $.turn.complete({ turnId: 't-a1', agentId: 'a1', reason: 'answer', answer: '', durationMs: 1, isAborted: false } as never)
  expect(heldDirs(w)).toEqual(['cpu'])
  await w.clock.advance(30_000)
  expect(heldDirs(w)).toEqual([])
})

test('budget: a slow release after a command does not hold the hook past its budget, and finishes behind it', MUTEX, async ($, on) => {
  let world: World | undefined
  on('tool.call', { tool: 'Bash' }, (() => { if (world) world.slowProcess = 20_000; return { result: 'ok' } }) as never)
  world = await rig($, on)
  const w = world
  const pending = bash($, 'cargo bench')
  let settled = false
  void pending.then(() => { settled = true })
  await w.clock.advance(9_000)
  expect(settled).toBe(true)
  w.slowProcess = 0
  await w.clock.advance(60_000)
  expect(heldDirs(w)).toEqual([])
})

// ---- N1: no reservation for a subagent that is gone --------------------------------------------------------------------------

test('queue: a queued subagent that is no longer running gets nothing reserved and no message', MUTEX, async ($, on) => {
  const w = await setup($, on)
  w.agents = [{ id: 'a1', status: 'running' }]
  holdAs(w, 'other', 1_000, {}, 'cpu')
  expect((await bashLater($, w, 'cargo bench', 'Bash', { agentId: 'a1' })).deny).toContain('You are queued')
  expect(waiterFile(w, `${SID}_a1`)).toBeDefined()
  w.agents = [{ id: 'a1', status: 'killed' }]
  freeLock(w, 'cpu')
  await w.clock.advance(15_000)
  expect(heldDirs(w)).toEqual([])
  expect(w.sent).toEqual([])
  expect(waiterFile(w, `${SID}_a1`)).toBeUndefined()
})

// ---- aging, unknown agents, the scan cap ------------------------------------------------------------------------------------

test('aging: a waiter for two resources is not starved by jobs that overlap its set one at a time', MUTEX, async ($, on) => {
  const w = await setup($, on)
  w.agents = [{ id: 'a1', status: 'running' }, { id: 'a2', status: 'running' }]
  // a1 keeps the cpu busy; the waiter needs cpu and gpu.
  await bash($, 'cargo bench', 'Bash', { agentId: 'a1', run_in_background: true })
  expect((await lock($, { action: 'acquire', resources: ['cpu', 'gpu'], reason: 'big' })).acquired).toBe(false)
  // At first the waiter cannot run, so a gpu-only job goes ahead of it.
  expect((await bash($, 'nvidia-smi -pl 200', 'Bash', { agentId: 'a2' })).deny).toBeUndefined()
  // After AGING_MS it keeps its place on the gpu as well.
  await w.clock.advance(6 * MIN)
  const denied = await bashLater($, w, 'nvidia-smi -pl 200', 'Bash', { agentId: 'a2' })
  expect(denied.deny).toContain(`gpu is next in line for session ${SID}`)
  // Once the cpu job is released the set is reserved for it.
  await lock($, { action: 'release', agentId: 'a1' })
  await w.clock.advance(15_000)
  expect(heldDirs(w)).toEqual(['cpu', 'gpu'])
  expect(ownerOf(w, 'gpu')).toMatchObject({ sessionId: SID, agentId: '' })
})

test('aging: an aged waiter holds back a newcomer on all its resources', MUTEX, async ($, on) => {
  const w = await setup($, on)
  holdAs(w, 'other', 1_000, {}, 'disk-1')
  addWaiter(w, 'big', NOW - 10 * MIN, NOW, ['cpu', 'disk-1'])
  const denied = await bashLater($, w, 'cargo bench')
  expect(denied.deny).toContain('cpu is next in line for session big')
})

test('aging: the owner holding disk-1 takes the cpu even when the waiter that needs both has aged', MUTEX, async ($, on) => {
  const w = await setup($, on)
  expect((await lock($, { action: 'acquire', resources: ['disk-1'], reason: 'copy' })).acquired).toBe(true)
  addWaiter(w, 'big', NOW - 10 * MIN, NOW, ['cpu', 'disk-1'])
  expect((await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })).acquired).toBe(true)
  expect(heldDirs(w)).toEqual(['cpu', 'disk-1'])
})

test('queue: a subagent the engine does not list is treated as unknown, not ended, and the set is reserved for it', MUTEX, async ($, on) => {
  const w = await setup($, on)
  w.agents = []
  holdAs(w, 'other', 1_000, {}, 'cpu')
  expect((await bashLater($, w, 'cargo bench', 'Bash', { agentId: 'a1' })).deny).toContain('You are queued')
  freeLock(w, 'cpu')
  await w.clock.advance(15_000)
  expect(ownerOf(w, 'cpu')).toMatchObject({ sessionId: SID, agentId: 'a1' })
  expect(w.sent).toHaveLength(1)
})

test('queue: only the first eight waiters of a resource are looked at when deciding who is next in line', MUTEX, async ($, on) => {
  const w = await setup($, on)
  holdAs(w, 'other', 1_000, {}, 'gpu')
  for (let i = 0; i < 8; i++) addWaiter(w, `e${i}`, NOW - 4 * MIN + i, NOW, ['ram', 'gpu'])
  addWaiter(w, 'ninth', NOW - 3 * MIN, NOW, ['ram'])
  // The first eight cannot run (gpu is busy) and are not aged; the ninth could, but is past the scan.
  expect((await bash($, 'stress-ng --cpu 1')).deny).toBeUndefined()
})

test('aging: three parties do not deadlock: the holder of the gpu gets the cpu ahead of an aged waiter, and everyone progresses', MUTEX, async ($, on) => {
  const w = await setup($, on)
  // H (a subagent) holds the gpu on purpose; J holds disk-1 and waits for the gpu; W has waited long for cpu and disk-1.
  expect((await lock($, { action: 'acquire', resources: ['gpu'], reason: 'h', agentId: 'h' })).acquired).toBe(true)
  holdAs(w, 'j', 1_000, {}, 'disk-1')
  addWaiter(w, 'j', NOW - MIN, NOW, ['gpu'])
  addWaiter(w, 'w', NOW - 10 * MIN, NOW, ['cpu', 'disk-1'])
  // H needs the cpu: the aged claim of W does not apply to an owner that holds a lock of its own.
  const got = await lock($, { action: 'acquire', resources: ['cpu'], reason: 'h', agentId: 'h' })
  expect(got.acquired).toBe(true)
  expect(heldDirs(w)).toEqual(['cpu', 'disk-1', 'gpu'])
  // H finishes and gives both back; J, then W, can go.
  expect(((await lock($, { action: 'release', agentId: 'h' })).released as string[]).sort()).toEqual(['cpu', 'gpu'])
  expect(heldDirs(w)).toEqual(['disk-1'])
  // An owner without a lock of its own is still held back by W's aged claim.
  const denied = await bashLater($, w, 'cargo bench', 'Bash', { agentId: 'n' })
  expect(denied.deny).toContain('cpu is next in line for session w')
})
