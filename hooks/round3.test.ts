import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

import { MIN, NOW, SID, addWaiter, bash, bashLater, freeLock, heldDirs, holdAs, lock, ownerOf, rig, shell, waiterFile } from './harness'
import type { World } from './harness'

const setup = async ($: Engine, on: On) => {
  shell(on)
  return rig($, on)
}

// ---- B1: a waiter's place counts only while it could be served ---------------------------------------------------------------

test('queue: a cpu job runs while a waiter for cpu and a busy disk waits, because that waiter cannot run yet', async ($, on) => {
  const w = await setup($, on)
  holdAs(w, 'other', 1_000, {}, 'disk-1')
  addWaiter(w, 'big', NOW - MIN, NOW, ['cpu', 'disk-1'])
  expect((await bash($, 'cargo bench')).deny).toBeUndefined()
  expect(heldDirs(w)).toEqual(['disk-1'])
  // The waiter keeps its place on the busy resource itself.
  expect((await lock($, { action: 'acquire', resources: ['disk-1'], reason: 'x' })).holders[0]).toMatchObject({ resource: 'disk-1', sessionId: 'other' })
})

test('queue: an owner that already holds the disk a waiter needs is not held back from the cpu (no deadlock)', async ($, on) => {
  const w = await setup($, on)
  expect((await lock($, { action: 'acquire', resources: ['disk-1'], reason: 'copy' })).acquired).toBe(true)
  addWaiter(w, 'big', NOW - MIN, NOW, ['cpu', 'disk-1'])
  const got = await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })
  expect(got.acquired).toBe(true)
  expect(heldDirs(w)).toEqual(['cpu', 'disk-1'])
})

test('queue: a waiter whose whole set is free keeps its place against a newcomer, and the poll reserves the set for it', async ($, on) => {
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

test('queue: the poll serves a waiter behind one that cannot run yet', async ($, on) => {
  const w = await setup($, on)
  holdAs(w, 'other', 1_000, {}, 'disk-1')
  holdAs(w, 'third', 1_000, {}, 'cpu')
  addWaiter(w, 'early', NOW - MIN, NOW, ['cpu', 'disk-1'])
  expect((await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })).acquired).toBe(false)
  freeLock(w, 'cpu')
  await w.clock.advance(15_000)
  expect(ownerOf(w, 'cpu')?.sessionId).toBe(SID)
})

test('queue: a waiter that could run now goes before a later one on the same resource', async ($, on) => {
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

test('budget: a slow chain of lock work is not waited for past the budget; the command is refused, the owner queued, nothing leaks', async ($, on) => {
  const w = await setup($, on)
  w.slowProcess = 6_000
  const pending = bash($, 'cargo bench')
  let settled = false
  void pending.then(() => { settled = true })
  await w.clock.advance(9_000)
  expect(settled).toBe(true)
  const denied = await pending
  expect(denied.deny).toContain('busy and could not be checked in time')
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

test('budget: the tool\'s own acquire answers busy rather than overrun', async ($, on) => {
  const w = await setup($, on)
  w.slowProcess = 6_000
  const pending = lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })
  await w.clock.advance(9_000)
  const got = await pending
  expect(got.acquired).toBe(false)
  expect(got.error).toBe('busy')
  w.slowProcess = 0
  await w.clock.advance(120_000)
  expect(heldDirs(w)).toEqual([])
})

test('budget: a subagent\'s end is not held up by the release of its locks', async ($, on) => {
  const w = await setup($, on)
  await bash($, 'cargo bench', 'Bash', { agentId: 'a1', run_in_background: true })
  expect(heldDirs(w)).toEqual(['cpu'])
  w.slowProcess = 6_000
  // No clock moves: the report returns at once, and the release goes on behind it.
  await $.agent.report({ agentId: 'a1', subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, status: 'completed', text: '' } as never)
  expect(heldDirs(w)).toEqual(['cpu'])
  await w.clock.advance(30_000)
  expect(heldDirs(w)).toEqual([])
})

test('budget: a slow release after a command does not hold the hook past its budget, and finishes behind it', async ($, on) => {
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

test('queue: a queued subagent that is no longer running gets nothing reserved and no message', async ($, on) => {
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
