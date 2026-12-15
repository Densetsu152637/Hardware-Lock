import { expect, test } from 'claude-code/testing'

import { heldDirs, lock, lockDir, rig, shell, MUTEX } from './harness'
import { BRIDGE_SESSION, bridgeIdsFor, bridgeRecord, isBridge } from './bridge'
import { parseOwner } from './records'
import { isStale } from './logic'

// Bridges, the 0.3 side: a bridge record is a valid 0.3 owner, it is live while lease mode keeps it, and a 0.3 take
// (mutex mode is the 0.3 client) is refused by it. The lease-mode side is tested through the hooks in leases.test.ts.

test('bridge: contract 4: the bridge record passes 0.3 parseOwner and is live while fresh', () => {
  const now = Date.parse('2026-10-26T12:00:00Z')
  const parsed = parseOwner(JSON.stringify(bridgeRecord('tok', 'session a (cargo)', now)))
  expect(parsed).toMatchObject({ sessionId: BRIDGE_SESSION, hardware: 'shared leases (0.4)', token: 'tok', reason: 'held by session a (cargo)' })
  expect(isBridge(parsed)).toBe(true)
  expect(isStale(parsed, undefined, now + 60_000)).toBe(false)
  expect(isStale(parsed, undefined, now + 121_000)).toBe(true)
})

test('bridge: contract 4: a 0.3 take (mutex mode) is refused by a live bridge and names it', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  w.dirs.set(w.locks, w.clock.now())
  w.dirs.set(lockDir(w, 'cpu'), w.clock.now())
  w.files.set(`${lockDir(w, 'cpu')}/owner.json`, JSON.stringify(bridgeRecord('bridge-tok', 'session other', w.clock.now())))
  const got = await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x', exclusive: true })
  expect(got.acquired).toBe(false)
  expect(got.holders[0]).toMatchObject({ resource: 'cpu', sessionId: BRIDGE_SESSION })
  expect(heldDirs(w)).toEqual(['cpu'])
})

test('bridge: a lease on GPU 0 bridges both gpu and vram, as 0.3 locks both', () => {
  expect(bridgeIdsFor(['ram', 'vram'])).toEqual(['gpu', 'ram', 'vram'])
  expect(bridgeIdsFor(['cpu', 'disk-1'])).toEqual(['cpu', 'disk-1'])
  expect(bridgeIdsFor(['gpu-1', 'vram-1'])).toEqual(['gpu-1', 'vram-1'])
})
