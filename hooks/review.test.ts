import { expect, test } from 'claude-code/testing'

import { freedPrompt } from './logic'
import { MIN, NOW, SID, bash, freeLock, holdAs, lock, notes, ownerOf, bashLater, rig, rowOf, runCommand, shell, waiterFile, MUTEX } from './harness'

const tombs = (w: { dirs: Map<string, number> }) => [...w.dirs.keys()].filter(d => /\/stale-/.test(d))
const tmps = (w: { files: Map<string, string> }) => [...w.files.keys()].filter(f => f.endsWith('.tmp'))

// ---- F1: takeover and acquisition cannot produce two holders ------------------------------------------------------

test('F1 acquire: the owner record comes from a temporary file under the root, renamed in, and carries a token', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  const owner = JSON.parse(w.files.get(w.owner) as string)
  expect(typeof owner.token).toBe('string')
  expect(owner.token.length).toBeGreaterThan(8)
  expect(w.ran.some(c => c.startsWith('cmd /c move /y') && c.includes('owner-') && c.endsWith('cpu\\owner.json'))).toBe(true)
  expect(tmps(w)).toEqual([])
  // Nothing was ever written inside the lock directory by the file API.
  expect([...w.files.keys()].filter(f => f.startsWith(`${w.lock}/`))).toEqual([`${w.owner}`])
})

test('F1 takeover: a stale lock swapped for a live one under the rename is put back, and the live holder keeps it', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'dead', 3 * MIN)
  w.beforeMove = () => { freeLock(w); holdAs(w, 'rival', 0) }
  const got = await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  expect(got.acquired).toBe(false)
  expect(got.holders[0].sessionId).toBe('rival')
  expect(ownerOf(w)?.sessionId).toBe('rival')
  expect(w.dirs.has(w.lock)).toBe(true)
  expect(tombs(w)).toEqual([])
})

test('F1 takeover: a fresh lock directory whose owner is not written yet is put back too', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'dead', 3 * MIN)
  w.beforeMove = () => { freeLock(w); w.dirs.set(w.lock, w.clock.now()) }
  const got = await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  expect(got.acquired).toBe(false)
  expect(w.dirs.has(w.lock)).toBe(true)
  expect(tombs(w)).toEqual([])
  expect(w.files.has(w.owner)).toBe(false)
})

test('F1 acquire: the lock is this session own only when the token read back matches', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  w.afterOwnerMove = () => holdAs(w, 'rival', 0)
  const got = await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  expect(got.acquired).toBe(false)
  expect(got.holders[0].sessionId).toBe('rival')
  expect(ownerOf(w)?.sessionId).toBe('rival')
  expect((await lock($, { action: 'release' })).released).toEqual([])
})

// ---- F2: a heartbeat in flight never resurrects or overwrites ------------------------------------------------------

test('F2 heartbeat: one in flight when the lock is cleared does not recreate it, and leaves no temp file', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  w.onWrite = { match: 'owner-', run: () => freeLock(w) }
  await w.clock.advance(31_000)
  expect(w.dirs.has(w.lock)).toBe(false)
  expect(w.files.has(w.owner)).toBe(false)
  expect(tmps(w)).toEqual([])
  await w.clock.advance(5 * MIN)
  expect(w.dirs.has(w.lock)).toBe(false)
})

test('F2 heartbeat: one in flight when the lock is released does not recreate it', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  w.onWrite = { match: 'owner-', run: () => { void lock($, { action: 'release' }) } }
  await w.clock.advance(31_000)
  await w.clock.advance(5 * MIN)
  expect(w.dirs.has(w.lock)).toBe(false)
  expect(w.files.has(w.owner)).toBe(false)
  expect(tmps(w)).toEqual([])
})

test('F2 heartbeat: one in flight when another session takes the lock over does not overwrite its record', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  w.onWrite = { match: 'owner-', run: () => { freeLock(w); holdAs(w, 'other', 0) } }
  await w.clock.advance(31_000)
  const rec = ownerOf(w) as { sessionId: string; heartbeatAt: number }
  expect(rec.sessionId).toBe('other')
  expect(rec.heartbeatAt).toBe(NOW + 30_000)
  expect(tmps(w)).toEqual([])
  expect(notes(w).length).toBe(1)
})

// ---- F3: session end is one rename ---------------------------------------------------------------------------------

test('F3 session end: one rename of the lock directory to a tombstone, nothing else spawned', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  w.ran.length = 0
  await $.session.end({ sessionId: SID, reason: 'other' } as never)
  expect(w.ran.length).toBe(1)
  expect(w.ran[0]).toContain('move')
  expect(w.ran[0]).toContain('stale-release-')
  expect(w.dirs.has(w.lock)).toBe(false)
})

test('F3 session end: a lock whose token is not this session\'s is left alone', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  // Taken over after a stall: another token under the same record position.
  freeLock(w)
  holdAs(w, 'other', 0)
  w.ran.length = 0
  await $.session.end({ sessionId: SID, reason: 'other' } as never)
  expect(w.ran).toEqual([])
  expect(ownerOf(w)?.sessionId).toBe('other')
})

test('F3 tombstones: left behind by a release, they are swept by the next acquire once old enough', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  await $.session.end({ sessionId: SID, reason: 'other' } as never)
  expect(tombs(w).length).toBe(1)
  await w.clock.advance(2 * MIN)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'again' })
  expect(tombs(w)).toEqual([])
})

// ---- F4: transient rename failures --------------------------------------------------------------------------------

test('F4 takeover: a rename that fails twice while the lock is still there is retried and succeeds', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'dead', 3 * MIN)
  w.failMoves = 2
  const pending = lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  await w.clock.advance(1000)
  const got = await pending
  expect(got.acquired).toBe(true)
  expect(ownerOf(w)?.sessionId).toBe(SID)
})

test('F4 takeover: a rename that keeps failing queues the session instead of reporting an error', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'dead', 3 * MIN)
  w.failMoves = 99
  const pending = lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  await w.clock.advance(1000)
  const got = await pending
  expect(got.acquired).toBe(false)
  expect(got.error).toBeUndefined()
  expect(got.queued).toBe(true)
  expect(waiterFile(w, SID)).toBeDefined()
})

// ---- F5: sleep and hibernate ---------------------------------------------------------------------------------------

test('F5 sleep: with the ticker running, a gap in this session\'s timers means no lock is judged stale for STALE_MS after resuming', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'holder', 1_000)
  expect((await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })).acquired).toBe(false)
  // The machine sleeps for 10 minutes: every timer of the mod is stalled, the holder's heartbeat included.
  w.stall = true
  await w.clock.advance(10 * MIN)
  w.stall = false
  // It wakes: the first timers fire late. The heartbeat on disk looks 10 minutes old, but nothing is judged stale yet.
  await w.clock.advance(MIN)
  expect(w.submitted).toEqual([])
  expect(ownerOf(w)?.sessionId).toBe('holder')
  // STALE_MS after the resume, with the holder still silent, the wait is over.
  await w.clock.advance(90_000)
  expect(w.submitted.length).toBe(1)
})

test('R3 clear: a /clear does not stop the ticker, so staleness is still judged afterwards', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await $.session.end({ sessionId: SID, reason: 'clear' } as never)
  await w.clock.advance(10 * MIN)
  holdAs(w, 'dead', 3 * MIN)
  expect((await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })).acquired).toBe(true)
})

test('R1 token: a record of this session left by a write that outlived the release is not this session\'s hold', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  const old = w.files.get(w.owner) as string
  await lock($, { action: 'release' })
  // The old holder's late write puts its record back.
  w.dirs.set(w.lock, w.clock.now())
  w.files.set(w.owner, old)
  const st = await lock($, { action: 'status' })
  expect(rowOf(st, 'cpu')?.held).toBe(true)
  expect(rowOf(st, 'cpu')?.heldByYou).toBe(false)
  expect((await lock($, { action: 'release' })).released).toEqual([])
  expect((await bashLater($, w, 'cargo bench')).deny).toContain('hardware_lock')
})

test('R1 token: a resumed session takes the token from the record on disk and keeps its hold', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on, { start: false })
  holdAs(w, SID, 10_000)
  await $.session.start({ source: 'resume', cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  expect(rowOf(await lock($, { action: 'status' }), 'cpu')?.heldByYou).toBe(true)
  expect((await bash($, 'cargo bench')).deny).toBeUndefined()
})

test('R2 acquire: an owner record that cannot be placed does not leave an empty lock directory behind', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  w.failOwnerMoves = 99
  const pending = lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  await w.clock.advance(10_000)
  const got = await pending
  expect(got.acquired).toBe(false)
  expect(w.dirs.has(w.lock)).toBe(false)
  expect(tmps(w)).toEqual([])
})

test('R4 sweep: owner temp files older than a minute are deleted with the tombstones, fresh ones are not', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  w.dirs.set(w.root, NOW)
  w.files.set(`${w.root}/owner-abc-${NOW - 2 * MIN}-zzz.tmp`, '{}')
  w.files.set(`${w.root}/owner-abc-${NOW - 5_000}-yyy.tmp`, '{}')
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  expect(tmps(w)).toEqual([`${w.root}/owner-abc-${NOW - 5_000}-yyy.tmp`])
})

test('R5 /hwlock break: only the person own prompt is accepted (composer, bridge, sdk)', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 5_000)
  for (const kind of ['channel', 'unclassified', 'plugin', 'peer', 'task-notification', 'scheduled-trigger', 'auto-continuation']) {
    expect(await runCommand($, 'hwlock', 'break', { kind }), kind).toContain('refused')
  }
  expect(ownerOf(w)?.sessionId).toBe('other')
  for (const kind of ['composer', 'bridge', 'sdk']) {
    holdAs(w, 'other', 5_000)
    expect(await runCommand($, 'hwlock', 'break', { kind }), kind).toContain('Cleared')
  }
})

test('N-a acquire: a lock directory another session created since our mkdir is not moved away', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  w.failOwnerMoves = 99
  // While our record cannot be placed, our directory goes and another session's (no record yet) takes its name.
  w.onWrite = { match: 'owner-', run: () => { freeLock(w); w.dirs.set(w.lock, w.clock.now() + 7_000) } }
  const pending = lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  await w.clock.advance(10_000)
  await pending
  expect(w.dirs.has(w.lock)).toBe(true)
  expect(w.ran.filter(c => c.includes('move') && c.includes('stale-') && !c.includes('owner-'))).toEqual([])
})

// ---- N1: unreadable owner ------------------------------------------------------------------------------------------

test('N1 unreadable owner: a fresh lock with a garbled owner.json is held by an unknown session until it is stale', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  w.dirs.set(w.root, NOW)
  w.dirs.set(w.lock, NOW - 10_000)
  w.files.set(w.owner, '{ not json')
  const got = await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  expect(got.acquired).toBe(false)
  expect(got.holders[0].sessionId).toContain('unreadable')
  expect(rowOf(await lock($, { action: 'status' }), 'cpu')?.held).toBe(true)
  freeLock(w)
  w.dirs.set(w.lock, NOW - 3 * MIN)
  w.files.set(w.owner, '{ not json')
  expect((await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })).acquired).toBe(true)
})

// ---- N3: the turn ended while the note was stored ------------------------------------------------------------------

test('N3 wake: a note appended as the turn ends is followed by a prompt', MUTEX, async ($, on) => {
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
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  await $.turn.start({ text: 'go', turnId: 't1' } as never)
  armed = true
  freeLock(w)
  await w.clock.advance(15_000)
  expect(notes(w).length).toBe(1)
  expect(w.submitted.length).toBe(1)
})

// ---- N4: the registered tool name ---------------------------------------------------------------------------------

test('N4 tool name: the name $.tool.register returns is the one the mod answers', MUTEX, async ($, on) => {
  shell(on)
  await rig($, on, { toolName: 'mcp__renamed__lockbox' })
  expect((await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' }, 'mcp__renamed__lockbox')).acquired).toBe(true)
})

// ---- N7: wording and /hwlock break ---------------------------------------------------------------------------------

test('N7 wake: a woken session that finds the lock taken is queued again by acquire, and woken again', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 5_000)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  freeLock(w)
  await w.clock.advance(15_000)
  expect(w.submitted).toEqual([freedPrompt(['cpu'])])
  expect(freedPrompt(['cpu'])).toContain('no longer queued')
  holdAs(w, 'third', 1_000)
  expect((await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })).acquired).toBe(false)
  freeLock(w)
  await w.clock.advance(15_000)
  expect(w.submitted.length).toBe(2)
})

test('N7 /hwlock break: refused when it does not come from the person typing', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 5_000)
  expect(await runCommand($, 'hwlock', 'break', { kind: 'plugin' })).toContain('refused')
  expect(ownerOf(w)?.sessionId).toBe('other')
  expect(await runCommand($, 'hwlock', 'break', { kind: 'composer' })).toContain('Cleared')
})
