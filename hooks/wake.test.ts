import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { MIN, NOW, SID, addWaiter, freeLock, holdAs, lock, notes, ownerOf, rig, shell, waiterFile, MUTEX } from './harness'

const turn = async ($: Engine, id = 't1') => { await $.turn.start({ text: 'go', turnId: id } as never) }

test('wake: a waiter whose turn is running gets a note when the lock frees; no prompt is started', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 5_000)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  await turn($)
  await w.clock.advance(15_000)
  expect(notes(w)).toEqual([])
  freeLock(w)
  await w.clock.advance(15_000)
  expect(notes(w).length).toBe(1)
  expect(notes(w)[0]).toContain('hardware you waited for')
  expect(w.submitted).toEqual([])
  expect(ownerOf(w)?.sessionId).toBe(SID)
})

test('wake: an idle waiter is woken with a short prompt to acquire and continue', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 5_000)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  freeLock(w)
  await w.clock.advance(15_000)
  expect(w.submitted.length).toBe(1)
  expect(w.submitted[0]).toContain('hardware_lock')
  expect(w.submitted[0]).toContain('acquire')
  expect(notes(w)).toEqual([])
})

test('wake: it fires once, and polling stops after the wake', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 5_000)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  freeLock(w)
  await w.clock.advance(5 * MIN)
  expect(w.submitted.length).toBe(1)
})

test('wake: while the holder is alive the waiter stays quiet and keeps its place fresh', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 1_000)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  for (let i = 0; i < 12; i++) { await w.clock.advance(15_000); holdAs(w, 'other', 1_000) }
  expect(w.submitted).toEqual([])
  expect(notes(w)).toEqual([])
  const entry = waiterFile(w, SID)
  expect(entry?.registeredAt).toBe(NOW)
  expect(Number(entry?.heartbeatAt)).toBeGreaterThan(NOW + 2 * MIN)
})

test('wake: a stale holder counts as free, so the waiter is woken and can take over', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'dead', 1_000)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  await w.clock.advance(3 * MIN)
  expect(w.submitted.length).toBe(1)
  const got = await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  expect(got.acquired).toBe(true)
  expect(waiterFile(w, SID)).toBeUndefined()
  expect(ownerOf(w)?.sessionId).toBe(SID)
})

test('wake: only sessions that registered as waiters are woken', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 1_000)
  freeLock(w)
  await w.clock.advance(10 * MIN)
  expect(w.submitted).toEqual([])
  expect(notes(w)).toEqual([])
})

test('wake: acquiring removes the waiter entry and ends polling', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 5_000)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  freeLock(w)
  expect((await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })).acquired).toBe(true)
  expect(waiterFile(w, SID)).toBeUndefined()
  await w.clock.advance(MIN)
  expect(w.submitted).toEqual([])
})

test('wake: waiters are woken in queue order; one ahead and alive holds this one back until it ages out', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 5_000)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  addWaiter(w, 'early', NOW - MIN, NOW)
  freeLock(w)
  await w.clock.advance(15_000)
  expect(w.submitted).toEqual([])
  // The earlier waiter never refreshes: after 2 minutes it is dead and this one is first.
  await w.clock.advance(2 * MIN)
  expect(w.submitted.length).toBe(1)
})

test('wake: a waiter registered later does not hold an earlier one back', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 5_000)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  addWaiter(w, 'late', NOW + MIN)
  freeLock(w)
  await w.clock.advance(15_000)
  expect(w.submitted.length).toBe(1)
})
