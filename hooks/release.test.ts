import { expect, test } from 'claude-code/testing'

import { SID, holdAs, lock, rig, runCommand, shell, waiterFile, MUTEX } from './harness'

test('release: a queued owner that releases leaves the queue, so it is not woken for hardware it gave up', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 10_000)
  expect((await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'bench' })).queued).toBe(true)
  expect(waiterFile(w, SID)).toBeTruthy()
  const got = await lock($, { action: 'release' })
  expect(got.leftQueue).toBe(true)
  expect(got.note).toContain('Left the queue')
  expect(waiterFile(w, SID)).toBeFalsy()
})

test('release: naming only part of what an owner waits for keeps it in line for the rest', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 10_000)
  expect((await lock($, { action: 'acquire', resources: ['cpu', 'gpu'], hardware: 'GPU', reason: 'train' })).queued).toBe(true)
  const got = await lock($, { action: 'release', resources: ['gpu'] })
  expect(got.leftQueue).toBeUndefined()
  expect(waiterFile(w, SID)).toBeTruthy()
})

test('release: naming everything an owner waits for takes it out of line', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 10_000)
  expect((await lock($, { action: 'acquire', resources: ['cpu', 'gpu'], hardware: 'GPU', reason: 'train' })).queued).toBe(true)
  const got = await lock($, { action: 'release', resources: ['cpu', 'gpu'] })
  expect(got.leftQueue).toBe(true)
  expect(waiterFile(w, SID)).toBeFalsy()
})

test('/hwlock release: a queued session leaves the queue and is told so', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 10_000)
  expect((await lock($, { action: 'acquire', resources: ['cpu'], hardware: 'GPU', reason: 'bench' })).queued).toBe(true)
  const text = await runCommand($, 'hwlock', 'release')
  expect(text).toContain('Left the queue.')
  expect(waiterFile(w, SID)).toBeFalsy()
})
