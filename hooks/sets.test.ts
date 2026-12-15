import { expect, test } from 'claude-code/testing'

import { DISKS_JSON, LSBLK_JSON, bashLater, MIN, NOW, SID, TOOL, addWaiter, bash, freeLock, heldDirs, holdAs, legacyLock, lock, ownerOf, rig, rowOf, runCommand, shell, start, waiterFile, MUTEX } from './harness'

// Several resources: concurrent owners, all-or-nothing sets, queues of sets, owners per agent, detected disks, 0.1.x compat.

test('resources: two owners hold different resources at the same time', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 1_000, {}, 'gpu')
  const got = await lock($, { action: 'acquire', resources: ['cpu', 'ram'], reason: 'bench' })
  expect(got.acquired).toBe(true)
  expect(got.resources).toEqual(['cpu', 'ram'])
  expect(heldDirs(w)).toEqual(['cpu', 'gpu', 'ram'])
  expect(ownerOf(w, 'cpu')?.sessionId).toBe(SID)
  expect(ownerOf(w, 'ram')?.sessionId).toBe(SID)
  expect(ownerOf(w, 'gpu')?.sessionId).toBe('other')
})

test('resources: the same resource has one holder; the loser is told who', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 1_000, {}, 'cpu')
  const got = await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })
  expect(got.acquired).toBe(false)
  expect(got.holders).toHaveLength(1)
  expect(got.holders[0]).toMatchObject({ resource: 'cpu', sessionId: 'other' })
  expect(ownerOf(w, 'cpu')?.sessionId).toBe('other')
})

test('set: all or nothing: what was taken is released when one of the set is held, and every holder is named', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 1_000, {}, 'gpu')
  holdAs(w, 'third', 1_000, {}, 'vram')
  const got = await lock($, { action: 'acquire', resources: ['vram', 'ram', 'cpu', 'gpu'], reason: 'train' })
  expect(got.acquired).toBe(false)
  expect(got.holders.map((h: { resource: string; sessionId: string }) => `${h.resource}:${h.sessionId}`)).toEqual(['gpu:other', 'vram:third'])
  expect(heldDirs(w)).toEqual(['gpu', 'vram'])
  // cpu was taken first, in canonical order, and given back.
  expect(w.ran.some(c => c.startsWith('cmd /c mkdir') && c.endsWith('locks\\cpu'))).toBe(true)
  expect(ownerOf(w, 'cpu')).toBeUndefined()
  expect(waiterFile(w, SID)).toMatchObject({ resources: ['cpu', 'gpu', 'ram', 'vram'] })
})

test('set: a set is taken in the canonical order whatever order it was asked in', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['vram', 'cpu', 'gpu'], reason: 'x' })
  const mkdirs = w.ran.filter(c => c.startsWith('cmd /c mkdir') && c.includes('locks\\')).map(c => c.slice(c.lastIndexOf('\\') + 1))
  expect(mkdirs).toEqual(['cpu', 'gpu', 'vram'])
})

test('set: a resource the caller already holds counts as held by it', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], reason: 'a' })
  holdAs(w, 'other', 1_000, {}, 'ram')
  const blocked = await lock($, { action: 'acquire', resources: ['cpu', 'ram'], reason: 'b' })
  expect(blocked.acquired).toBe(false)
  expect(ownerOf(w, 'cpu')?.sessionId).toBe(SID)
  freeLock(w, 'ram')
  expect((await lock($, { action: 'acquire', resources: ['cpu', 'ram'], reason: 'b' })).acquired).toBe(true)
  expect(heldDirs(w)).toEqual(['cpu', 'ram'])
})

test('set: unknown resource names are refused with the valid ones listed', MUTEX, async ($, on) => {
  shell(on)
  await rig($, on)
  const got = await lock($, { action: 'acquire', resources: ['tape', 'cpu'], reason: 'x' })
  expect(got.acquired).toBe(false)
  expect(got.error).toContain('tape')
  expect(got.resources).toContain('disk-1')
})

test('set: the old hardware label alone still works and maps to resources', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  const got = await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })
  expect(got.acquired).toBe(true)
  expect(got.resources).toEqual(['gpu', 'vram'])
  expect(heldDirs(w)).toEqual(['gpu', 'vram'])
})

test('set: release without resources frees what was taken with the tool; named resources free just those', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu', 'ram', 'gpu'], reason: 'x' })
  expect((await lock($, { action: 'release', resources: ['ram'] })).released).toEqual(['ram'])
  expect(heldDirs(w)).toEqual(['cpu', 'gpu'])
  expect((await lock($, { action: 'release' })).released).toEqual(['cpu', 'gpu'])
  expect(heldDirs(w)).toEqual([])
})

test('set: one heartbeat keeps every lock of the session live', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu', 'ram', 'disk-1'], reason: 'x' })
  await w.clock.advance(5 * MIN)
  for (const id of ['cpu', 'ram', 'disk-1']) expect(ownerOf(w, id)?.heartbeatAt, id).toBeGreaterThan(NOW + 4 * MIN)
})

test('set: ending the session renames each lock it holds once and nothing else', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu', 'ram'], reason: 'x' })
  w.ran.length = 0
  await $.session.end({ sessionId: SID, reason: 'other' } as never)
  expect(w.ran.length).toBe(2)
  expect(w.ran.every(c => c.includes('move') && c.includes('stale-release-'))).toBe(true)
  expect(heldDirs(w)).toEqual([])
})

// ---- queues of sets ------------------------------------------------------------------------------------------------

test('wake: a waiter for a set is woken only when the whole set is free', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 1_000, {}, 'cpu')
  holdAs(w, 'third', 1_000, {}, 'gpu')
  expect((await lock($, { action: 'acquire', resources: ['cpu', 'gpu'], reason: 'x' })).acquired).toBe(false)
  freeLock(w, 'cpu')
  await w.clock.advance(60_000)
  holdAs(w, 'third', 1_000, {}, 'gpu')
  expect(w.submitted).toEqual([])
  freeLock(w, 'gpu')
  await w.clock.advance(15_000)
  expect(w.submitted.length).toBe(1)
  expect(w.submitted[0]).toContain('cpu, gpu')
  // A woken waiter stops polling and is no longer queued.
  await w.clock.advance(5 * MIN)
  expect(w.submitted.length).toBe(1)
})

test('wake: a waiter ahead on any resource of the set goes first; one on other resources does not hold it back', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 1_000, {}, 'cpu')
  holdAs(w, 'other', 1_000, {}, 'gpu')
  await lock($, { action: 'acquire', resources: ['cpu', 'gpu'], reason: 'x' })
  addWaiter(w, 'early', NOW - MIN, NOW, ['gpu'])
  addWaiter(w, 'unrelated', NOW - 2 * MIN, NOW, ['ram'])
  freeLock(w, 'cpu')
  freeLock(w, 'gpu')
  await w.clock.advance(15_000)
  expect(w.submitted).toEqual([])
  // The earlier waiter never refreshes: after 2 minutes it is gone and this one is first.
  await w.clock.advance(2 * MIN)
  expect(w.submitted.length).toBe(1)
})

test('wake: a waiter whose set is partly its own already needs only the rest', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], reason: 'a' })
  holdAs(w, 'other', 1_000, {}, 'ram')
  expect((await lock($, { action: 'acquire', resources: ['cpu', 'ram'], reason: 'b' })).acquired).toBe(false)
  freeLock(w, 'ram')
  await w.clock.advance(15_000)
  expect(w.submitted.length).toBe(1)
})

// ---- owners per agent -----------------------------------------------------------------------------------------------

test('agents: each agent owns its own locks, so parallel agents cannot run conflicting jobs', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  expect((await lock($, { action: 'acquire', resources: ['cpu'], reason: 'a1', agentId: 'a1' })).acquired).toBe(true)
  const clash = await lock($, { action: 'acquire', resources: ['cpu'], reason: 'a2', agentId: 'a2' })
  expect(clash.acquired).toBe(false)
  expect(clash.holders[0]).toMatchObject({ sessionId: SID, agentId: 'a1' })
  expect((await lock($, { action: 'acquire', resources: ['ram'], reason: 'a2', agentId: 'a2' })).acquired).toBe(true)
  expect(ownerOf(w, 'cpu')?.agentId).toBe('a1')
  expect(waiterFile(w, `${SID}_a2`)).toMatchObject({ agentId: 'a2', resources: ['cpu'] })
  // The main loop is not an agent: it is a third owner.
  expect((await lock($, { action: 'acquire', resources: ['cpu'], reason: 'main' })).acquired).toBe(false)
  // An agent cannot release another's.
  expect((await lock($, { action: 'release', resources: ['cpu'], agentId: 'a2' })).problems[0]).toContain('not held by this owner')
  expect((await lock($, { action: 'release', agentId: 'a1' })).released).toEqual(['cpu'])
})

test('agents: a main-loop lock taken with shareWithSubagents covers its subagents, others do not', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x', shareWithSubagents: true })
  await lock($, { action: 'acquire', resources: ['ram'], reason: 'y' })
  w.ran.length = 0
  // A subagent's command that needs the shared cpu runs without taking anything.
  expect((await bash($, 'cargo bench', 'Bash', { agentId: 'a1' })).deny).toBeUndefined()
  expect(w.ran.filter(c => c.includes('mkdir'))).toEqual([])
  expect(ownerOf(w, 'cpu')?.agentId).toBe('')
  // ram was not shared: the subagent is refused, and the holder named.
  const denied = await bashLater($, w, 'stress-ng --cpu 2', 'Bash', { agentId: 'a1' })
  expect(denied.deny).toContain('ram is held')
  // The subagent cannot release the main loop's lock.
  expect((await lock($, { action: 'release', resources: ['cpu'], agentId: 'a1' })).problems[0]).toContain('not held by this owner')
})

test('agents: a subagent is refused what the main loop holds unshared', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })
  const denied = await bashLater($, w, 'cargo bench', 'Bash', { agentId: 'a1' })
  expect(denied.deny).toContain(`session ${SID}`)
  expect(ownerOf(w, 'cpu')?.agentId).toBe('')
})

// ---- disks ----------------------------------------------------------------------------------------------------------

test('disks: detected at start (once, then cached) and offered as one lock each; drive letters on one disk share it', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  const detects = () => w.ran.filter(c => c.includes('Get-PhysicalDisk')).length
  expect(detects()).toBe(1)
  await start($)
  await w.clock.settle()
  expect(detects()).toBe(1)
  const st = await lock($, { action: 'status' })
  expect(st.disks.map((d: { id: string }) => d.id)).toEqual(['disk-0', 'disk-1', 'disk-net'])
  expect(st.disks[1].label).toBe('D: E: (HDD, Example HDD)')
  expect(rowOf(st, 'disk-1')?.label).toBe('D: E: (HDD, Example HDD)')
  for (const alias of ['disk:D:', 'disk:E']) {
    const got = await lock($, { action: 'acquire', resources: [alias], reason: 'x' })
    expect(got.resources, alias).toEqual(['disk-1'])
    await lock($, { action: 'release' })
  }
  expect((await lock($, { action: 'acquire', resources: ['disk'], reason: 'x' })).resources).toEqual(['disk-0'])
  // /hwlock status looks again.
  await runCommand($, 'hwlock', 'status')
  expect(detects()).toBe(2)
})

test('disks: a failed detection leaves one lock for all disks and says so', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on, { start: false })
  w.answers.disks = null
  await start($)
  await w.clock.settle()
  expect(w.toasts.some(t => t.includes('could not detect the disks'))).toBe(true)
  const st = await lock($, { action: 'status' })
  expect(st.disksDetected).toBe(false)
  expect(st.disks.map((d: { id: string }) => d.id)).toEqual(['disk'])
  expect((await lock($, { action: 'acquire', resources: ['disk:D:'], reason: 'x' })).resources).toEqual(['disk'])
})

test('disks: POSIX detection reads lsblk, and a disk resolves from the mount point', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on, { home: '/home/me', start: false })
  w.answers.lsblk = LSBLK_JSON
  await start($)
  await w.clock.settle()
  const st = await lock($, { action: 'status' })
  expect(st.disks.map((d: { id: string }) => d.id)).toEqual(['disk-sda', 'disk-sdb'])
  expect((await lock($, { action: 'acquire', resources: ['disk:/mnt/data'], reason: 'x' })).resources).toEqual(['disk-sdb'])
  expect(DISKS_JSON.length).toBeGreaterThan(0)
})

// ---- 0.1.x compatibility ----------------------------------------------------------------------------------------------

test('compat: a live 0.1.x lock stands for every resource and is never written', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  legacyLock(w, 'old', 5_000)
  const before = w.files.get(`${w.root}/lock/owner.json`)
  const got = await lock($, { action: 'acquire', resources: ['cpu', 'gpu'], reason: 'x' })
  expect(got.acquired).toBe(false)
  expect(got.holders.map((h: { resource: string; sessionId: string }) => `${h.resource}:${h.sessionId}`)).toEqual(['cpu:old', 'gpu:old'])
  expect((await bashLater($, w, 'cargo bench')).deny).toContain('session old')
  expect(heldDirs(w)).toEqual([])
  expect(w.files.get(`${w.root}/lock/owner.json`)).toBe(before)
  const st = await lock($, { action: 'status' })
  expect(st.legacyLock).toMatchObject({ sessionId: 'old' })
})

test('compat: a waiter is woken when the 0.1.x lock ends, and a stale one blocks nobody', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  legacyLock(w, 'old', 5_000)
  expect((await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })).acquired).toBe(false)
  w.dirs.delete(`${w.root}/lock`)
  w.files.delete(`${w.root}/lock/owner.json`)
  await w.clock.advance(15_000)
  expect(w.submitted.length).toBe(1)
  legacyLock(w, 'dead', 3 * MIN)
  const before = w.files.get(`${w.root}/lock/owner.json`)
  expect((await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })).acquired).toBe(true)
  expect(w.files.get(`${w.root}/lock/owner.json`)).toBe(before)
  expect(w.ran.some(c => c.includes('stale-') && c.includes('hardware-lock\\lock '))).toBe(false)
})

test('status: every resource has a row with its holder and waiters, and the tool name is the registered one', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 5_000, {}, 'vram')
  addWaiter(w, 'zzz', 1, NOW, ['vram', 'ram'])
  const st = await lock($, { action: 'status' }, TOOL)
  expect(st.resources.map((r: { resource: string }) => r.resource)).toEqual(['cpu', 'ram', 'gpu', 'vram', 'device', 'disk-0', 'disk-1', 'disk-net', 'disk-unmapped'])
  expect(rowOf(st, 'vram')).toMatchObject({ held: true, heldByYou: false })
  expect(rowOf(st, 'vram')?.waiters[0]).toMatchObject({ sessionId: 'zzz', resources: ['vram', 'ram'] })
  expect(rowOf(st, 'ram')?.waiters).toHaveLength(1)
  expect(rowOf(st, 'cpu')?.held).toBe(false)
  expect(st.load).toContain('CPU 10% busy')
})
