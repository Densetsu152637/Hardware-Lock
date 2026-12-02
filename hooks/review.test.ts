import { expect, test } from 'claude-code/testing'

import { FREED_PROMPT } from './logic'
import { MIN, NOW, SID, freeLock, holdAs, lock, notes, ownerOf, rig, runCommand, shell, waiterFile } from './harness'

const tombs = (w: { dirs: Map<string, number> }) => [...w.dirs.keys()].filter(d => /\/stale-/.test(d))
const tmps = (w: { files: Map<string, string> }) => [...w.files.keys()].filter(f => f.endsWith('.tmp'))

// ---- F1: takeover and acquisition cannot produce two holders ------------------------------------------------------

test('F1 acquire: the owner record comes from a temporary file under the root, renamed in, and carries a token', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })
  const owner = JSON.parse(w.files.get(w.owner) as string)
  expect(typeof owner.token).toBe('string')
  expect(owner.token.length).toBeGreaterThan(8)
  expect(w.ran.some(c => c.startsWith('cmd /c move /y') && c.includes('owner-') && c.endsWith('lock\\owner.json'))).toBe(true)
  expect(tmps(w)).toEqual([])
  // Nothing was ever written inside the lock directory by the file API.
  expect([...w.files.keys()].filter(f => f.startsWith(`${w.lock}/`))).toEqual([`${w.owner}`])
})

test('F1 takeover: a stale lock swapped for a live one under the rename is put back, and the live holder keeps it', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'dead', 3 * MIN)
  w.beforeMove = () => { freeLock(w); holdAs(w, 'rival', 0) }
  const got = await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })
  expect(got.acquired).toBe(false)
  expect(got.holder.sessionId).toBe('rival')
  expect(ownerOf(w)?.sessionId).toBe('rival')
  expect(w.dirs.has(w.lock)).toBe(true)
  expect(tombs(w)).toEqual([])
})

test('F1 takeover: a fresh lock directory whose owner is not written yet is put back too', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'dead', 3 * MIN)
  w.beforeMove = () => { freeLock(w); w.dirs.set(w.lock, w.clock.now()) }
  const got = await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })
  expect(got.acquired).toBe(false)
  expect(w.dirs.has(w.lock)).toBe(true)
  expect(tombs(w)).toEqual([])
  expect(w.files.has(w.owner)).toBe(false)
})

test('F1 acquire: the lock is this session own only when the token read back matches', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  w.afterOwnerMove = () => holdAs(w, 'rival', 0)
  const got = await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })
  expect(got.acquired).toBe(false)
  expect(got.holder.sessionId).toBe('rival')
  expect(ownerOf(w)?.sessionId).toBe('rival')
  expect((await lock($, { action: 'release' })).released).toBe(false)
})

// ---- F2: a heartbeat in flight never resurrects or overwrites ------------------------------------------------------

test('F2 heartbeat: one in flight when the lock is cleared does not recreate it, and leaves no temp file', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })
  w.onWrite = { match: 'owner-', run: () => freeLock(w) }
  await w.clock.advance(31_000)
  expect(w.dirs.has(w.lock)).toBe(false)
  expect(w.files.has(w.owner)).toBe(false)
  expect(tmps(w)).toEqual([])
  await w.clock.advance(5 * MIN)
  expect(w.dirs.has(w.lock)).toBe(false)
})

test('F2 heartbeat: one in flight when the lock is released does not recreate it', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })
  w.onWrite = { match: 'owner-', run: () => { void lock($, { action: 'release' }) } }
  await w.clock.advance(31_000)
  await w.clock.advance(5 * MIN)
  expect(w.dirs.has(w.lock)).toBe(false)
  expect(w.files.has(w.owner)).toBe(false)
  expect(tmps(w)).toEqual([])
})

test('F2 heartbeat: one in flight when another session takes the lock over does not overwrite its record', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })
  w.onWrite = { match: 'owner-', run: () => { freeLock(w); holdAs(w, 'other', 0) } }
  await w.clock.advance(31_000)
  const rec = ownerOf(w) as { sessionId: string; heartbeatAt: number }
  expect(rec.sessionId).toBe('other')
  expect(rec.heartbeatAt).toBe(NOW + 30_000)
  expect(tmps(w)).toEqual([])
  expect(notes(w).length).toBe(1)
})

// ---- F3: session end is one rename ---------------------------------------------------------------------------------

test('F3 session end: one rename of the lock directory to a tombstone, nothing else spawned', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })
  w.ran.length = 0
  await $.session.end({ sessionId: SID, reason: 'other' } as never)
  expect(w.ran.length).toBe(1)
  expect(w.ran[0]).toContain('move')
  expect(w.ran[0]).toContain('stale-release-')
  expect(w.dirs.has(w.lock)).toBe(false)
})

test('F3 session end: a lock whose token is not this session\'s is left alone', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })
  // Taken over after a stall: another token under the same record position.
  freeLock(w)
  holdAs(w, 'other', 0)
  w.ran.length = 0
  await $.session.end({ sessionId: SID, reason: 'other' } as never)
  expect(w.ran).toEqual([])
  expect(ownerOf(w)?.sessionId).toBe('other')
})

test('F3 tombstones: left behind by a release, they are swept by the next acquire once old enough', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })
  await $.session.end({ sessionId: SID, reason: 'other' } as never)
  expect(tombs(w).length).toBe(1)
  await w.clock.advance(2 * MIN)
  await lock($, { action: 'acquire', hardware: 'GPU', reason: 'again' })
  expect(tombs(w)).toEqual([])
})

// ---- F4: transient rename failures --------------------------------------------------------------------------------

test('F4 takeover: a rename that fails twice while the lock is still there is retried and succeeds', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'dead', 3 * MIN)
  w.failMoves = 2
  const pending = lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })
  await w.clock.advance(1000)
  const got = await pending
  expect(got.acquired).toBe(true)
  expect(ownerOf(w)?.sessionId).toBe(SID)
})

test('F4 takeover: a rename that keeps failing queues the session instead of reporting an error', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'dead', 3 * MIN)
  w.failMoves = 99
  const pending = lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })
  await w.clock.advance(1000)
  const got = await pending
  expect(got.acquired).toBe(false)
  expect(got.error).toBeUndefined()
  expect(got.queued).toBe(true)
  expect(waiterFile(w, SID)).toBeDefined()
})

// ---- F5: sleep and hibernate ---------------------------------------------------------------------------------------

test('F5 sleep: after a long gap in this session\'s ticks no lock is judged stale until STALE_MS has passed again', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'maybe-alive', 3 * MIN)
  // The machine slept: this session\'s own ticker did not run for 10 minutes.
  await $.session.end({ sessionId: SID, reason: 'other' } as never)
  await w.clock.advance(10 * MIN)
  holdAs(w, 'maybe-alive', 13 * MIN)
  const got = await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })
  expect(got.acquired).toBe(false)
  expect(got.holder.sessionId).toBe('maybe-alive')
  await w.clock.advance(MIN)
  expect(w.submitted).toEqual([])
  await w.clock.advance(90_000)
  expect(w.submitted.length).toBe(1)
  expect((await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })).acquired).toBe(true)
})

// ---- N1: unreadable owner ------------------------------------------------------------------------------------------

test('N1 unreadable owner: a fresh lock with a garbled owner.json is held by an unknown session until it is stale', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  w.dirs.set(w.root, NOW)
  w.dirs.set(w.lock, NOW - 10_000)
  w.files.set(w.owner, '{ not json')
  const got = await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })
  expect(got.acquired).toBe(false)
  expect(got.holder.sessionId).toContain('unreadable')
  expect((await lock($, { action: 'status' })).held).toBe(true)
  freeLock(w)
  w.dirs.set(w.lock, NOW - 3 * MIN)
  w.files.set(w.owner, '{ not json')
  expect((await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })).acquired).toBe(true)
})

// ---- N3: the turn ended while the note was stored ------------------------------------------------------------------

test('N3 wake: a note appended as the turn ends is followed by a prompt', async ($, on) => {
  let armed = false
  on('session.append', { door: 'note' }, async (_$, e, next) => {
    if (armed) {
      armed = false
      await $.turn.complete({ turnId: 't1', reason: 'answer', answer: '', durationMs: 1, isAborted: false } as never)
    }
    return next(e)
  })
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 5_000)
  await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })
  await $.turn.start({ text: 'go', turnId: 't1' } as never)
  armed = true
  freeLock(w)
  await w.clock.advance(15_000)
  expect(notes(w).length).toBe(1)
  expect(w.submitted.length).toBe(1)
})

// ---- N4: the registered tool name ---------------------------------------------------------------------------------

test('N4 tool name: the name $.tool.register returns is the one the mod answers', async ($, on) => {
  shell(on)
  await rig($, on, { toolName: 'mcp__renamed__lockbox' })
  expect((await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' }, 'mcp__renamed__lockbox')).acquired).toBe(true)
})

// ---- N7: wording and /hwlock break ---------------------------------------------------------------------------------

test('N7 wake: a woken session that finds the lock taken is queued again by acquire, and woken again', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 5_000)
  await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })
  freeLock(w)
  await w.clock.advance(15_000)
  expect(w.submitted).toEqual([FREED_PROMPT])
  expect(FREED_PROMPT).toContain('no longer queued')
  holdAs(w, 'third', 1_000)
  expect((await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })).acquired).toBe(false)
  freeLock(w)
  await w.clock.advance(15_000)
  expect(w.submitted.length).toBe(2)
})

test('N7 /hwlock break: refused when it does not come from the person typing', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 5_000)
  expect(await runCommand($, 'hwlock', 'break', { kind: 'plugin' })).toContain('refused')
  expect(ownerOf(w)?.sessionId).toBe('other')
  expect(await runCommand($, 'hwlock', 'break', { kind: 'composer' })).toContain('Cleared')
})
