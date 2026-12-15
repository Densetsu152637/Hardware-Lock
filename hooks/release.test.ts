import { expect, test } from 'claude-code/testing'

import { SID, holdAs, lock, rig, shell, waiterFile } from './harness'

test('release: a queued owner that releases leaves the queue, so it is not woken for hardware it gave up', async ($, on) => {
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

test('release: naming only part of what an owner waits for keeps it in line for the rest', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 10_000)
  expect((await lock($, { action: 'acquire', resources: ['cpu', 'gpu'], hardware: 'GPU', reason: 'train' })).queued).toBe(true)
  const got = await lock($, { action: 'release', resources: ['gpu'] })
  expect(got.leftQueue).toBeUndefined()
  expect(waiterFile(w, SID)).toBeTruthy()
})
