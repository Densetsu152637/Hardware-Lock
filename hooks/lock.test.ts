import { expect, test } from 'claude-code/testing'

import { HOME_POSIX, LSBLK_JSON, MIN, NOW, SID, freeLock, holdAs, lock, ownerOf, rig, rowOf, shell, start, waiterFile, MUTEX } from './harness'

test('acquire: a free lock is taken; owner.json names this session, and mkdir made it exclusively', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  const got = await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'bench run', expectedMinutes: 10 })
  expect(got.acquired).toBe(true)
  const owner = ownerOf(w)
  expect(owner?.sessionId).toBe(SID)
  expect(owner?.hardware).toBe('GPU')
  expect(JSON.parse(w.files.get(w.owner) as string)).toMatchObject({ reason: 'bench run', acquiredAt: NOW, expectedEndAt: NOW + 10 * MIN, heartbeatAt: NOW })
  expect(w.ran.some(c => c.startsWith('cmd /c mkdir') && c.endsWith('hardware-lock\\locks\\cpu'))).toBe(true)
  expect(w.statuses.at(-1)).toContain('cpu')
})

test('acquire: held by a live other session returns the holder, registers a waiter, and leaves the lock alone', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 10_000)
  const got = await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'Android emulator', reason: 'ui tests' })
  expect(got.acquired).toBe(false)
  expect(got.holders[0]).toMatchObject({ resource: 'cpu', sessionId: 'other', hardware: 'GPU', reason: 'training' })
  expect(got.queued).toBe(true)
  expect(ownerOf(w)?.sessionId).toBe('other')
  expect(waiterFile(w, SID)).toMatchObject({ sessionId: SID, hardware: 'Android emulator', registeredAt: NOW })
})

test('acquire: two sessions racing, the one whose mkdir comes second loses', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  w.beforeMkdir = () => holdAs(w, 'rival')
  const got = await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  expect(got.acquired).toBe(false)
  expect(got.holders[0].sessionId).toBe('rival')
  expect(ownerOf(w)?.sessionId).toBe('rival')
})

test('acquire: asking again while holding is a refresh, not a second lock', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'a', expectedMinutes: 5 })
  const again = await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'b', expectedMinutes: 40 })
  expect(again.acquired).toBe(true)
  expect(JSON.parse(w.files.get(w.owner) as string)).toMatchObject({ reason: 'b', expectedEndAt: NOW + 40 * MIN })
})

test('stale: a holder with no heartbeat for over 2 minutes is taken over through a tombstone rename', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'dead', 3 * MIN)
  const got = await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'take over' })
  expect(got.acquired).toBe(true)
  expect(ownerOf(w)?.sessionId).toBe(SID)
  expect(w.ran.some(c => c.startsWith('cmd /c move') && c.includes('stale-'))).toBe(true)
  expect([...w.dirs.keys()].filter(d => d.includes('stale-'))).toEqual([])
})

test('stale: a heartbeat 100 s old is still live', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'slow', 100_000)
  expect((await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })).acquired).toBe(false)
})

test('stale: a lock directory with no owner.json is a holder mid-creation until it is 2 minutes old', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  w.dirs.set(w.lock, NOW - 10_000)
  expect((await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })).acquired).toBe(false)
  freeLock(w)
  w.dirs.set(w.lock, NOW - 3 * MIN)
  expect((await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })).acquired).toBe(true)
  expect(ownerOf(w)?.sessionId).toBe(SID)
})

test('heartbeat: the holder refreshes heartbeatAt every 30 seconds, keeping the lock live past 2 minutes', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'long run', expectedMinutes: 60 })
  await w.clock.advance(31_000)
  expect(ownerOf(w)?.heartbeatAt).toBe(NOW + 30_000)
  await w.clock.advance(5 * MIN)
  expect(ownerOf(w)?.heartbeatAt).toBeGreaterThan(NOW + 5 * MIN - 31_000)
  expect(ownerOf(w)?.sessionId).toBe(SID)
  expect(w.files.has(`${w.lock}/owner.tmp`)).toBe(false)
})

test('heartbeat: a lock cleared by someone else is noticed, not recreated, and the model is told', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  freeLock(w)
  await w.clock.advance(31_000)
  expect(w.dirs.has(w.lock)).toBe(false)
  expect(w.session.appended().length).toBe(1)
  await w.clock.advance(5 * MIN)
  expect(w.session.appended().length).toBe(1)
})

test('release: the holder frees the lock and the heartbeat stops', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  const out = await lock($, { action: 'release' })
  expect(out.released).toEqual(['cpu'])
  expect(w.dirs.has(w.lock)).toBe(false)
  const before = w.ran.length
  await w.clock.advance(2 * MIN)
  expect(w.ran.length).toBe(before)
})

test('release: a session that does not hold the lock cannot release another one\'s', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 5_000)
  const out = await lock($, { action: 'release', resources: ['cpu'] })
  expect(out.released).toEqual([])
  expect(out.problems[0]).toContain('not held by this owner')
  expect(ownerOf(w)?.sessionId).toBe('other')
})

test('release: nothing held is not an error', MUTEX, async ($, on) => {
  shell(on)
  await rig($, on)
  expect((await lock($, { action: 'release' })).released).toEqual([])
})

test('status: shows the holder and the live waiters', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 5_000)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  const st = await lock($, { action: 'status' })
  const row = rowOf(st, 'cpu') as Record<string, any>
  expect(row.held).toBe(true)
  expect(row.heldByYou).toBe(false)
  expect(row.holder.sessionId).toBe('other')
  expect(row.waiters.map((x: { sessionId: string }) => x.sessionId)).toEqual([SID])
  expect(rowOf(st, 'gpu')?.held).toBe(false)
})

test('session end: releases the lock this session holds and marks its waiter entry dead', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  await $.session.end({ sessionId: SID, reason: 'other' } as never)
  expect(w.dirs.has(w.lock)).toBe(false)
  holdAs(w, 'other', 1000)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  expect(waiterFile(w, SID)).toBeDefined()
  await $.session.end({ sessionId: SID, reason: 'other' } as never)
  expect(waiterFile(w, SID)?.heartbeatAt).toBe(0)
  expect(ownerOf(w)?.sessionId).toBe('other')
})

test('posix: the lock root is created first and the lock with a plain mkdir', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on, { home: HOME_POSIX })
  expect((await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })).acquired).toBe(true)
  expect(w.ran).toContain('mkdir -p /home/me/.claude/hardware-lock/locks')
  expect(w.ran).toContain('mkdir /home/me/.claude/hardware-lock/locks/cpu')
  await lock($, { action: 'release' })
  expect(w.dirs.has(w.lock)).toBe(false)
})

test('a resumed session that already holds the lock keeps heartbeating it', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on, { start: false })
  holdAs(w, SID, 10_000)
  await $.session.start({ source: 'resume', cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  await w.clock.advance(31_000)
  expect(ownerOf(w)?.heartbeatAt).toBe(NOW + 30_000)
})

test('lockRoot: the lock and its queue live under the configured folder, spaces and all', { options: { lockModel: 'mutex', lockRoot: 'C:/Temp/hw lock' } }, async ($, on) => {
  shell(on)
  const w = await rig($, on, { lockRoot: 'C:/Temp/hw lock' })
  expect(w.lock).toBe('C:/Temp/hw lock/locks/cpu')
  expect((await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })).acquired).toBe(true)
  expect(ownerOf(w)?.sessionId).toBe(SID)
  expect(w.ran.some(c => c.startsWith('cmd /c mkdir') && c.endsWith('cpu') && c.includes('hw lock'))).toBe(true)
  expect([...w.files.keys(), ...w.dirs.keys()].filter(p => p.includes('.claude'))).toEqual([])
})

for (const bad of ['locks', '~/hwlock', String.raw`\\server\share\hw`,'//server/share/hw', 'D:hw']) {
  test(`lockRoot: "${bad}" is not an absolute local path: the default folder is used and the person is told`, { options: { lockModel: 'mutex', lockRoot: bad } }, async ($, on) => {
    shell(on)
    const w = await rig($, on)
    expect(w.toasts.some(t => t.includes('lockRoot') && t.includes('absolute local path'))).toBe(true)
    expect((await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })).acquired).toBe(true)
    expect(w.lock).toBe('C:/Users/me/.claude/hardware-lock/locks/cpu')
    expect(ownerOf(w)?.sessionId).toBe(SID)
  })
}

test('lockRoot: a POSIX absolute path is accepted on a POSIX home', { options: { lockModel: 'mutex', lockRoot: '/srv/hw lock' } }, async ($, on) => {
  shell(on)
  const w = await rig($, on, { home: HOME_POSIX, lockRoot: '/srv/hw lock', start: false })
  w.answers.lsblk = LSBLK_JSON
  await start($)
  await w.clock.settle()
  expect(w.toasts).toEqual([])
  expect((await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })).acquired).toBe(true)
  expect(w.ran).toContain('mkdir /srv/hw lock/locks/cpu')
})
