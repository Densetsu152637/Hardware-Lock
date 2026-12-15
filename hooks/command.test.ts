import { expect, test } from 'claude-code/testing'

import { SID, addWaiter, holdAs, lock, ownerOf, rig, runCommand, shell, MUTEX } from './harness'

test('/hwlock: status is the default and names the holder and waiters', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 5_000)
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  addWaiter(w, 'zzz', 1)
  for (const args of ['', 'status']) {
    const text = await runCommand($, 'hwlock', args)
    expect(text).toContain('held: session other holds it for GPU')
    expect(text).toContain(`session ${SID} for cpu`)
    expect(text).toContain('session zzz')
  }
})

test('/hwlock release: frees this session\'s lock; says so when it holds none', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  expect(await runCommand($, 'hwlock', 'release')).toContain('Nothing released')
  await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })
  expect(await runCommand($, 'hwlock', 'release')).toContain('Released')
  expect(w.dirs.has(w.lock)).toBe(false)
})

test('/hwlock release: never releases another session\'s lock', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 5_000)
  expect(await runCommand($, 'hwlock', 'release')).toContain('Nothing released')
  expect(ownerOf(w)?.sessionId).toBe('other')
})

test('/hwlock break: force-clears a lock held by another session', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 5_000)
  expect(await runCommand($, 'hwlock', 'break')).toContain('Cleared cpu')
  expect(w.dirs.has(w.lock)).toBe(false)
  expect((await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'x' })).acquired).toBe(true)
})

test('/hwlock: an unknown word is refused', MUTEX, async ($, on) => {
  shell(on)
  await rig($, on)
  expect(await runCommand($, 'hwlock', 'nuke')).toContain('is not a Hardware Lock command')
})
