import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

import { MIN, NOW, SID, addWaiter, bash, bashLater, freeLock, heldDirs, holdAs, lock, notes, ownerOf, rig, runCommand, shell, waiterFile, MUTEX } from './harness'
import type { World } from './harness'
import { classify, compileRules, diskOfPath, extractPaths, isDetached, parseWindowsDisks, resolveDisks } from './resources'
import type { Disk } from './resources'

/** The subagent's run ends: its loop's turn completes (how the engine tells every hook of a subagent's end). */
const ended = ($: Engine, agentId: string, reason: 'answer' | 'aborted' | 'error' = 'answer') =>
  $.turn.complete({ turnId: `t-${agentId}`, agentId, reason, answer: 'done', durationMs: 1, isAborted: reason === 'aborted' } as never)

// ---- A1: a subagent's locks end with it ---------------------------------------------------------------------------------

test('agents: a subagent that ends releases what it holds and leaves the queue', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  expect((await bash($, 'cargo bench', 'Bash', { agentId: 'a1', run_in_background: true })).deny).toBeUndefined()
  expect(heldDirs(w)).toEqual(['cpu'])
  holdAs(w, 'other', 1_000, {}, 'gpu')
  await lock($, { action: 'acquire', resources: ['gpu'], reason: 'q', agentId: 'a1' })
  expect(waiterFile(w, `${SID}_a1`)).toBeDefined()
  await ended($, 'a1')
  await w.clock.settle()
  expect(heldDirs(w)).toEqual(['gpu'])
  expect(waiterFile(w, `${SID}_a1`)).toBeUndefined()
  // Nothing of it is left to heartbeat or poll.
  const before = w.ran.length
  await w.clock.advance(2 * MIN)
  expect(w.ran.length).toBe(before)
})

test('agents: a subagent that fails or is stopped is cleaned up the same way', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await bash($, 'python train.py', 'Bash', { agentId: 'a1', run_in_background: true })
  expect(heldDirs(w)).toEqual(['gpu', 'ram', 'vram'])
  await ended($, 'a1', 'aborted')
  await w.clock.settle()
  expect(heldDirs(w)).toEqual([])
})

test('agents: the main loop releasing frees only its own locks, by the tool and by /hwlock; the session end frees all', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await bash($, 'cargo bench', 'Bash', { agentId: 'a1', run_in_background: true })
  await lock($, { action: 'acquire', resources: ['ram'], reason: 'mine' })
  expect(heldDirs(w)).toEqual(['cpu', 'ram'])
  expect((await lock($, { action: 'release' })).released).toEqual(['ram'])
  expect(heldDirs(w)).toEqual(['cpu'])
  expect((await lock($, { action: 'release', resources: ['cpu'] })).released).toEqual([])
  expect(await runCommand($, 'hwlock', 'release')).toContain('Nothing released')
  expect(heldDirs(w)).toEqual(['cpu'])
  await $.session.end({ sessionId: SID, reason: 'other' } as never)
  expect(heldDirs(w)).toEqual([])
})

test('agents: a subagent cannot release the main loop\'s locks or another subagent\'s', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await bash($, 'cargo bench', 'Bash', { agentId: 'a1', run_in_background: true })
  const out = await lock($, { action: 'release', resources: ['cpu'], agentId: 'a2' })
  expect(out.released).toEqual([])
  expect(heldDirs(w)).toEqual(['cpu'])
})

// ---- A2 and A3: waiting in the hook, queues, reservations ------------------------------------------------------------------

const setup = async ($: Engine, on: On) => {
  shell(on)
  return rig($, on)
}

test('hook: a busy resource that frees within seconds is waited for, and the command then runs', MUTEX, async ($, on) => {
  const w = await setup($, on)
  holdAs(w, 'other', 1_000, {}, 'cpu')
  const pending = bash($, 'cargo bench')
  await w.clock.advance(1_200)
  freeLock(w, 'cpu')
  await w.clock.advance(1_000)
  expect((await pending).deny).toBeUndefined()
  expect(heldDirs(w)).toEqual([])
  expect(waiterFile(w, SID)).toBeUndefined()
})

test('hook: the wait is bounded; then the command is refused and its owner queued', MUTEX, async ($, on) => {
  const w = await setup($, on)
  holdAs(w, 'other', 1_000, { reason: 'long run' }, 'cpu')
  const pending = bash($, 'cargo bench')
  await w.clock.advance(5_000)
  let settled = false
  void pending.then(() => { settled = true })
  await w.clock.advance(1_500)
  expect(settled).toBe(true)
  const denied = await pending
  expect(denied.deny).toContain('cpu is held')
  expect(denied.deny).toContain('This session is queued')
  expect(denied.deny).toContain('hardware_lock')
  expect(waiterFile(w, SID)).toMatchObject({ resources: ['cpu'], agentId: '' })
})

test('hook: it does not take a resource whose first live waiter is another owner', MUTEX, async ($, on) => {
  const w = await setup($, on)
  addWaiter(w, 'early', NOW - MIN, NOW, ['cpu'])
  const denied = await bashLater($, w, 'cargo bench')
  expect(denied.deny).toContain('cpu is next in line for session early')
  expect(heldDirs(w)).toEqual([])
  const got = await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })
  expect(got.acquired).toBe(false)
  expect(got.holders[0]).toMatchObject({ resource: 'cpu', queuedFor: { sessionId: 'early' } })
  // A stale entry in line does not count, and the owner's own entry does not block it.
  addWaiter(w, 'early', NOW - MIN, NOW - 10 * MIN, ['cpu'])
  addWaiter(w, SID, NOW - 5 * MIN, NOW, ['cpu'])
  expect((await bash($, 'cargo bench')).deny).toBeUndefined()
})

test('queue: when a queued set is free and it is first in line, it is taken for the waiter and the waiter is told', MUTEX, async ($, on) => {
  const w = await setup($, on)
  holdAs(w, 'other', 1_000, {}, 'cpu')
  expect((await lock($, { action: 'acquire', resources: ['cpu', 'ram'], reason: 'x' })).acquired).toBe(false)
  freeLock(w, 'cpu')
  await w.clock.advance(15_000)
  expect(heldDirs(w)).toEqual(['cpu', 'ram'])
  expect(ownerOf(w, 'cpu')?.sessionId).toBe(SID)
  expect(waiterFile(w, SID)).toBeUndefined()
  expect(w.submitted).toHaveLength(1)
  expect(w.submitted[0]).toContain('reserved for you')
  // Another session cannot take what is reserved.
  expect((await lock($, { action: 'status' })).resources.find((r: { resource: string }) => r.resource === 'cpu').heldByYou).toBe(true)
})

test('queue: the next command of the reserved owner uses the reservation and releases it after a foreground run', MUTEX, async ($, on) => {
  const w = await setup($, on)
  holdAs(w, 'other', 1_000, {}, 'cpu')
  await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })
  freeLock(w, 'cpu')
  await w.clock.advance(15_000)
  expect(heldDirs(w)).toEqual(['cpu'])
  w.ran.length = 0
  expect((await bash($, 'cargo bench')).deny).toBeUndefined()
  expect(heldDirs(w)).toEqual([])
})

test('queue: a reservation that is not used is released after two minutes, and a background use keeps it', MUTEX, async ($, on) => {
  const w = await setup($, on)
  holdAs(w, 'other', 1_000, {}, 'cpu')
  await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })
  freeLock(w, 'cpu')
  await w.clock.advance(15_000)
  expect(heldDirs(w)).toEqual(['cpu'])
  await w.clock.advance(3 * MIN)
  expect(heldDirs(w)).toEqual([])
  // Used in the background: it stays.
  holdAs(w, 'other', 1_000, {}, 'gpu')
  await lock($, { action: 'acquire', resources: ['gpu'], reason: 'x' })
  freeLock(w, 'gpu')
  await w.clock.advance(15_000)
  await bash($, 'nvidia-smi -pl 200', 'Bash', { run_in_background: true })
  await w.clock.advance(5 * MIN)
  expect(heldDirs(w)).toEqual(['gpu'])
})

test('queue: an explicit release gives a reservation up at once', MUTEX, async ($, on) => {
  const w = await setup($, on)
  holdAs(w, 'other', 1_000, {}, 'cpu')
  await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })
  freeLock(w, 'cpu')
  await w.clock.advance(15_000)
  expect((await lock($, { action: 'release' })).released).toEqual(['cpu'])
  expect(heldDirs(w)).toEqual([])
})

test('queue: a subagent is queued by a refused command, gets the set reserved, and is sent a message', MUTEX, async ($, on) => {
  const w = await setup($, on)
  holdAs(w, 'other', 1_000, {}, 'cpu')
  w.agents = [{ id: 'a1', status: 'running' }]
  const denied = await bashLater($, w, 'cargo bench', 'Bash', { agentId: 'a1' })
  expect(denied.deny).toContain('You are queued')
  expect(denied.deny).toContain('retry this command later')
  expect(denied.deny).toContain('reserved for you')
  expect(waiterFile(w, `${SID}_a1`)).toMatchObject({ agentId: 'a1' })
  freeLock(w, 'cpu')
  await w.clock.advance(15_000)
  expect(ownerOf(w, 'cpu')).toMatchObject({ sessionId: SID, agentId: 'a1' })
  expect(w.sent).toHaveLength(1)
  expect(w.sent[0]?.to).toBe('a1')
  expect(w.sent[0]?.text).toContain('reserved for you')
  // The main loop is not woken for a subagent's reservation.
  expect(w.submitted).toEqual([])
  // The retry runs on the reservation and gives it back.
  expect((await bash($, 'cargo bench', 'Bash', { agentId: 'a1' })).deny).toBeUndefined()
  expect(heldDirs(w)).toEqual([])
})

test('queue: a subagent whose own main loop holds the resource is told to ask for sharing, and is not queued', MUTEX, async ($, on) => {
  const w = await setup($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })
  const denied = await bashLater($, w, 'cargo bench', 'Bash', { agentId: 'a1' })
  expect(denied.deny).toContain('held by your own main loop')
  expect(denied.deny).toContain('shareWithSubagents')
  expect(waiterFile(w, `${SID}_a1`)).toBeUndefined()
})

test('queue: a main-loop wake while a turn runs is a note, and a set with a covered resource is reserved whole', MUTEX, async ($, on) => {
  const w = await setup($, on)
  holdAs(w, 'other', 1_000, {}, 'gpu')
  await lock($, { action: 'acquire', resources: ['cpu'], reason: 'mine' })
  expect((await lock($, { action: 'acquire', resources: ['cpu', 'gpu'], reason: 'x' })).acquired).toBe(false)
  await $.turn.start({ text: 'go', turnId: 't1' } as never)
  freeLock(w, 'gpu')
  await w.clock.advance(15_000)
  expect(notes(w).some(n => n.includes('reserved for you'))).toBe(true)
  expect(heldDirs(w)).toEqual(['cpu', 'gpu'])
})

// ---- A4: disks that detection did not list ------------------------------------------------------------------------------------

const DISKS: Disk[] = [
  { id: 'disk-0', label: 'C: (SSD, Example SSD)', letters: ['C'], mounts: [], media: 'SSD' },
  { id: 'disk-1', label: 'D: E: (HDD, Example HDD)', letters: ['D', 'E'], mounts: [], media: 'HDD' },
  { id: 'disk-net', label: 'Z: (network drives, one shared lock)', letters: ['Z'], mounts: [], media: 'network' },
]

test('disks: a drive letter no disk lists locks as its own disk; \\\\?\\ and \\\\.\\ prefixes are read; network paths share one lock', () => {
  expect(diskOfPath('F:\\data', DISKS, true)).toBe('disk-F')
  expect(diskOfPath('f:/data', DISKS, true)).toBe('disk-F')
  expect(diskOfPath('\\\\?\\C:\\data\\x', DISKS, true)).toBe('disk-0')
  expect(diskOfPath('\\\\.\\D:\\x', DISKS, true)).toBe('disk-1')
  expect(diskOfPath('\\\\?\\UNC\\srv\\share\\x', DISKS, true)).toBe('disk-net')
  expect(diskOfPath('\\\\srv\\share\\x', DISKS, true)).toBe('disk-net')
  expect(diskOfPath('//srv/share/x', DISKS, true)).toBe('disk-net')
  expect(diskOfPath('Z:\\mapped', DISKS, true)).toBe('disk-net')
  expect(extractPaths('robocopy \\\\srv\\share\\a \\\\?\\D:\\b /E', true)).toEqual(['\\\\?\\D:\\b', '\\\\srv\\share\\a'])
  expect(resolveDisks('robocopy \\\\srv\\share\\a \\\\?\\D:\\b /E', 'C:/w', DISKS, true)).toEqual(['disk-1', 'disk-net'])
  expect(resolveDisks('cp -r a b', 'F:/w', [], true)).toEqual(['disk-F'])
})

test('disks: detection reports mapped network drives, which share one lock', () => {
  const json = JSON.stringify({
    disks: [{ number: 0, name: 'Example SSD', media: 'SSD', bus: 'NVMe', letters: ['C'] }],
    network: ['Z', 'Y'],
  })
  const disks = parseWindowsDisks(json) as Disk[]
  expect(disks.map(d => d.id)).toEqual(['disk-0', 'disk-net'])
  expect(disks[1]).toMatchObject({ letters: ['Z', 'Y'], media: 'network' })
  expect(parseWindowsDisks(JSON.stringify({ disks: [{ number: 0, name: 'x', media: 'HDD', bus: 'SATA', letters: ['C'] }], network: [] }))).toHaveLength(1)
})

test('disks: a build on an unlisted letter locks that letter, and the detection is run again (not more than every 5 minutes)', MUTEX, async ($, on) => {
  let world: World | undefined
  on('tool.call', { tool: 'Bash' }, (() => ({ result: 'ok' })) as never)
  world = await rig($, on)
  const w = world
  const detects = () => w.ran.filter(c => c.includes('Get-PhysicalDisk')).length
  await w.clock.advance(6 * MIN)
  w.cwd = 'F:/work'
  expect(detects()).toBe(1)
  await bash($, 'cargo build')
  await w.clock.settle()
  expect(detects()).toBe(2)
  await bash($, 'cargo build')
  await w.clock.settle()
  expect(detects()).toBe(2)
  await w.clock.advance(6 * MIN)
  w.cwd = 'G:/work'
  await bash($, 'cargo build')
  await w.clock.settle()
  expect(detects()).toBe(3)
})

test('disks: the lock of an unlisted letter and of a network path is taken for a command', MUTEX, async ($, on) => {
  const seen: string[][] = []
  let world: World | undefined
  on('tool.call', { tool: 'Bash' }, (() => { if (world) seen.push(heldDirs(world)); return { result: 'ok' } }) as never)
  world = await rig($, on)
  const w = world
  w.cwd = 'F:/work'
  await bash($, 'cargo build')
  await bash($, 'robocopy \\\\srv\\share\\a C:/b /E')
  expect(seen).toEqual([['cpu', 'disk-F'], ['disk-0', 'disk-net']])
})

// ---- N1: jobs that outlive the command ------------------------------------------------------------------------------------------

test('detached: a trailing &, start, Start-Process, nohup and setsid keep the locks like a background command', () => {
  for (const command of ['cargo bench &', 'nohup cargo bench > out.txt 2>&1 &', 'start /b cargo bench', 'Start-Process cargo -ArgumentList bench', 'setsid cargo bench', 'cd x && cargo bench &']) {
    expect(isDetached(command), command).toBe(true)
  }
  for (const command of ['cargo bench', 'cargo bench && echo done', 'echo "run in the background &"', 'git commit -m "start here"', 'cargo bench 2>&1 | tee out']) {
    expect(isDetached(command), command).toBe(false)
  }
})

test('detached: a foreground command that detaches its job keeps the locks until released', MUTEX, async ($, on) => {
  const w = await setup($, on)
  const done = await bash($, 'nohup stress-ng --cpu 2 &')
  expect(heldDirs(w)).toEqual(['cpu', 'ram'])
  expect(JSON.stringify(done.context)).toContain('release')
  await lock($, { action: 'release' })
  expect(heldDirs(w)).toEqual([])
})

// ---- N3: loads and builds ------------------------------------------------------------------------------------------------------

test('load check: build commands take no readings', MUTEX, async ($, on) => {
  const w = await setup($, on)
  await bash($, 'cargo build')
  await bash($, 'npm test')
  expect(w.ran.filter(c => c.includes('Win32_OperatingSystem'))).toEqual([])
  await bash($, 'cargo bench')
  expect(w.ran.filter(c => c.includes('Win32_OperatingSystem'))).toHaveLength(1)
})

// ---- N5: releases and takes run in order -----------------------------------------------------------------------------------------

test('serial: a command that starts as another ends takes the lock only after the release has finished', MUTEX, async ($, on) => {
  const w = await setup($, on)
  const first = bash($, 'cargo bench')
  const second = bash($, 'hyperfine x')
  const third = bash($, 'cargo bench --bench b')
  await w.clock.advance(1_000)
  await Promise.all([first, second, third])
  expect(heldDirs(w)).toEqual([])
  // Every tombstone of a release was deleted, and every release renamed before it deleted.
  expect([...w.dirs.keys()].filter(d => d.includes('stale-'))).toEqual([])
  const moves = w.ran.filter(c => c.includes('move') && c.includes('stale-release')).length
  const deletes = w.ran.filter(c => c.includes('rmdir') && c.includes('stale-release')).length
  expect(moves).toBe(deletes)
  expect(moves).toBeGreaterThan(0)
})

// ---- N6: listing and no-op forms --------------------------------------------------------------------------------------------------

const rules = compileRules([])
const needs = (command: string) => classify(command, rules, { builds: true })

test('classify: listing, dry-run and help forms need nothing, the real ones still do', () => {
  for (const command of ['make help', 'make clean', 'make -n all', 'make --dry-run', 'make -q', 'tar -tf a.tar', 'tar tzf a.tgz', 'tar --list -f a.tar', 'unzip -l a.zip', '7z l a.7z', 'cargo build --help', 'pytest --help', 'npm test --version', 'docker build --help']) {
    const c = needs(command)
    expect({ resources: c.resources, disk: c.wantsDisk }, command).toEqual({ resources: [], disk: false })
  }
  for (const command of ['make', 'make all', 'tar -czf a.tgz dir', 'tar xf a.tar', 'unzip a.zip', '7z a x.7z dir', 'cargo build', 'make clean && make']) {
    const c = needs(command)
    expect(c.wantsDisk, command).toBe(true)
  }
})

test('classify: a ninja build is a build; names, lookups, dry runs, tools, clean and help need nothing', () => {
  for (const command of ['which ninja', 'apt install ninja-build', 'pip install ninja', 'ninja-build --version', 'ninja -n', 'ninja -C out -n', 'ninja -nv', 'ninja -t targets', 'ninja -C out -t clean', 'ninja -tclean', 'ninja clean', 'ninja -C out clean', 'ninja help', 'ninja -h', 'ninja --help', 'ninja --version']) {
    const c = needs(command)
    expect({ resources: c.resources, disk: c.wantsDisk }, command).toEqual({ resources: [], disk: false })
  }
  for (const command of ['ninja', 'ninja.exe -C out', 'ninja -C out all', 'ninja -j 4', 'cd out && ninja', 'sudo ninja install', 'ninja -C clean', 'ninja -v', 'ninja clean && ninja']) {
    const c = needs(command)
    expect({ labels: c.labels, resources: c.resources, disk: c.wantsDisk, cls: c.demands.map(d => d.cls) }, command)
      .toEqual({ labels: ['ninja'], resources: ['cpu'], disk: true, cls: ['ninja'] })
  }
})

test('classify: a build locks the disks of its paths and the disk of the working directory', MUTEX, async ($, on) => {
  const seen: string[][] = []
  let world: World | undefined
  on('tool.call', { tool: 'Bash' }, (() => { if (world) seen.push(heldDirs(world)); return { result: 'ok' } }) as never)
  world = await rig($, on)
  world.cwd = 'C:/work/app'
  await bash($, 'cargo build --manifest-path D:/proj/Cargo.toml')
  await bash($, 'rsync -a D:/a D:/b')
  expect(seen).toEqual([['cpu', 'disk-0', 'disk-1'], ['disk-1']])
})
