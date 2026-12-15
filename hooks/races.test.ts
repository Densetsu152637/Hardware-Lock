import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { SID, bash, heldDirs, holdAs, lock, notes, ownerOf, rig, runCommand, shell, start, waiterFile, MUTEX } from './harness'
import type { World } from './harness'

// Races and failed reads inside one session's lock work (audit of register.ts): each test fails on the 0.3.1 code.

const RULES = JSON.stringify([
  { pattern: '\\bjobcpuram\\b', resources: ['cpu', 'ram'], label: 'cpu and ram job' },
  { pattern: '\\bjobcpu\\b', resources: ['cpu'], label: 'cpu job' },
])

/** A shell beneath the mod whose commands each run until opened; what is locked is recorded as each one finishes. */
const gatedShell = (on: On, world: () => World | undefined) => {
  const gates = new Map<string, () => void>()
  const during = new Map<string, string[]>()
  on('tool.call', { tool: 'Bash' }, (async (_$: unknown, e: { command?: string }) => {
    const cmd = String(e.command)
    await new Promise<void>(resolve => gates.set(cmd, resolve))
    const w = world()
    if (w) during.set(cmd, heldDirs(w))
    return { result: 'ok' }
  }) as never)
  return { open: (cmd: string) => gates.get(cmd)?.(), during }
}

// ---- B1: a hold's last user and the next one ------------------------------------------------------------------------

test('B1 refs: a command that starts while the previous one\'s release waits on the chain keeps the lock through its run', { options: { lockModel: 'mutex', resourcePatterns: RULES } }, async ($, on) => {
  let world: World | undefined
  const sh = gatedShell(on, () => world)
  const w = world = await rig($, on)
  const a = bash($, 'jobcpu one')
  await w.clock.advance(100)
  expect(heldDirs(w)).toEqual(['cpu'])
  // The chain is busy with a slow take, so the release after the first command waits behind it.
  w.slowProcess = 3_000
  const g = lock($, { action: 'acquire', resources: ['gpu'], reason: 'slow' })
  await w.clock.advance(100)
  sh.open('jobcpu one')
  await w.clock.advance(100)
  const b = bash($, 'jobcpu two')
  await w.clock.advance(30_000)
  await a
  sh.open('jobcpu two')
  await w.clock.advance(30_000)
  expect((await b).deny).toBeUndefined()
  expect(sh.during.get('jobcpu two')).toContain('cpu')
  await g
  expect(heldDirs(w)).toEqual(['gpu'])
})

// ---- B2: holds of a set join only when the whole set is taken -------------------------------------------------------

test('B2 sets: a parallel command never builds on a hold that a failing set gives back', { options: { lockModel: 'mutex', resourcePatterns: RULES } }, async ($, on) => {
  let world: World | undefined
  const sh = gatedShell(on, () => world)
  const w = world = await rig($, on)
  holdAs(w, 'other', 1_000, {}, 'ram')
  w.slowProcess = 2_000
  // The cpu and ram job takes cpu, then finds ram held and gives cpu back; meanwhile a cpu job of the same owner starts.
  const a = bash($, 'jobcpuram')
  await w.clock.advance(5_000)
  const b = bash($, 'jobcpu')
  await w.clock.advance(40_000)
  sh.open('jobcpu')
  await w.clock.advance(5_000)
  expect((await a).deny).toBeDefined()
  // The cpu job either waited its turn and was refused as busy, or ran holding the cpu: never ran on a lock given back.
  const rb = await b
  expect(rb.deny !== undefined || (sh.during.get('jobcpu') ?? []).includes('cpu')).toBe(true)
  expect(rb.deny === undefined || rb.deny.includes('busy')).toBe(true)
})

// ---- B3: a background job keeps its lock only when it ran -----------------------------------------------------------

test('B3 background: a background command refused or failed beneath keeps nothing; one that ran keeps its lock', MUTEX, async ($, on) => {
  on('tool.call', { tool: 'Bash' }, ((_$: unknown, e: { command?: string }) =>
    String(e.command).includes('refused') ? { deny: 'not here' } : String(e.command).includes('broken') ? { result: 'boom', isError: true } : { result: 'ok' }) as never)
  const w = await rig($, on)
  expect((await bash($, 'cargo bench refused', 'Bash', { run_in_background: true })).deny).toBe('not here')
  await w.clock.advance(5_000)
  expect(heldDirs(w)).toEqual([])
  await bash($, 'cargo bench broken', 'Bash', { run_in_background: true })
  await w.clock.advance(5_000)
  expect(heldDirs(w)).toEqual([])
  const ran = await bash($, 'cargo bench', 'Bash', { run_in_background: true })
  expect((ran.context ?? []).join(' ')).toContain('holds the hardware lock for cpu')
  await w.clock.advance(5_000)
  expect(heldDirs(w)).toEqual(['cpu'])
})

// ---- B4, B5: the waiting list ---------------------------------------------------------------------------------------

test('B4 waiters: an own entry that cannot be read keeps the owner in line, and it is still woken', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 1_000)
  expect((await lock($, { action: 'acquire', resources: ['cpu'], reason: 'q' })).queued).toBe(true)
  await w.clock.advance(2_000)
  w.files.set(`${w.waiters}/${SID}.json`, '{"sessionId": "sess-')
  w.dirs.delete(w.lock)
  w.files.delete(w.owner)
  await w.clock.advance(16_000)
  expect(ownerOf(w)?.sessionId).toBe(SID)
  expect(w.submitted).toHaveLength(1)
})

test('B4 waiters: an entry is written whole, through a temp file renamed over it, and no temp file is left', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 1_000)
  await lock($, { action: 'acquire', resources: ['cpu'], reason: 'q' })
  await w.clock.advance(2_000)
  expect(waiterFile(w, SID)).toMatchObject({ resources: ['cpu'] })
  expect(w.ran.some(c => /move \/y .*waiters\\sess-me-\d+-[a-z0-9]+\.tmp .*waiters\\sess-me\.json/.test(c))).toBe(true)
  expect([...w.files.keys()].filter(f => f.endsWith('.tmp'))).toEqual([])
})

test('B5 waiters: a poll in flight does not put back an entry that a newer queueing replaced', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 0)
  await lock($, { action: 'acquire', resources: ['cpu'], reason: 'first' })
  // The next poll reads the list, then stalls on the lock (a sleeping disk) before it writes the entry back.
  w.stall = true
  await w.clock.advance(15_100)
  w.stall = false
  // Meanwhile the owner queues again, for more.
  expect((await lock($, { action: 'acquire', resources: ['cpu', 'gpu'], reason: 'second' })).queued).toBe(true)
  expect(waiterFile(w, SID)).toMatchObject({ resources: ['cpu', 'gpu'] })
  await w.clock.advance(9 * 60_000)
  holdAs(w, 'other', 0)
  await w.clock.advance(90_000)
  expect(waiterFile(w, SID)).toMatchObject({ resources: ['cpu', 'gpu'], reason: 'second' })
})

// ---- B6, B7, B8: records that cannot be read ------------------------------------------------------------------------

test('B6 heartbeat: a record unreadable for a moment does not make the session forget its lock', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })
  const record = w.files.get(w.owner) ?? ''
  w.files.set(w.owner, '{"sessionId": ')
  await w.clock.advance(30_100)
  w.files.set(w.owner, record)
  await w.clock.advance(35_000)
  expect(notes(w).filter(n => n.includes('no longer holds'))).toEqual([])
  expect((await lock($, { action: 'release' })).released).toEqual(['cpu'])
  expect(heldDirs(w)).toEqual([])
})

test('B7 acquire: our own record that cannot be read back is moved away, not left as a lock nobody holds', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  w.afterOwnerMove = () => { w.files.set(w.owner, '{"half') }
  const pending = lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })
  await w.clock.advance(5_000)
  const got = await pending
  expect(got.acquired).toBe(false)
  expect(got.error).toContain('could not be read back')
  expect(w.dirs.has(w.lock)).toBe(false)
})

test('B8 release: a record that cannot be read is not reported released, and the lock is released once it can be', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })
  const record = w.files.get(w.owner) ?? ''
  w.files.set(w.owner, 'garbled')
  const pending = lock($, { action: 'release' })
  await w.clock.advance(2_000)
  const first = await pending
  expect(first.released).toEqual([])
  expect(first.problems).toEqual(['cpu: could not remove the lock directory'])
  expect(w.dirs.has(w.lock)).toBe(true)
  w.files.set(w.owner, record)
  expect((await lock($, { action: 'release' })).released).toEqual(['cpu'])
  expect(w.dirs.has(w.lock)).toBe(false)
})

// ---- R1: the end of the session -------------------------------------------------------------------------------------

test('R1 end: a take still running when the session ends gives back what it took and starts no heartbeat', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  w.slowProcess = 2_000
  const pending = lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })
  await w.clock.advance(1_000)
  await $.session.end({ sessionId: SID, reason: 'other' } as never)
  await w.clock.advance(30_000)
  await pending
  expect(heldDirs(w)).toEqual([])
  const before = w.ran.length
  await w.clock.advance(2 * 60_000)
  expect(w.ran.length).toBe(before)
})

// ---- R3: a command whose lock cannot be looked up -------------------------------------------------------------------

test('R3 classify: a heavy command whose locks cannot be looked up (no home folder) is refused, not run unlocked', MUTEX, async ($, on) => {
  const seen = shell(on)
  await rig($, on, { home: '' })
  const r = await bash($, 'cargo bench')
  expect(r.deny).toContain('could not be checked')
  expect(seen.ran).toEqual([])
  // A light command is not looked up at all, and runs.
  expect((await bash($, 'ls')).deny).toBeUndefined()
})

// ---- R4: release of a hold a command uses ---------------------------------------------------------------------------

test('R4 release: a lock taken with the tool and used by a running command is freed when that command ends, not under it', MUTEX, async ($, on) => {
  let world: World | undefined
  const sh = gatedShell(on, () => world)
  const w = world = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })
  const run = bash($, 'cargo bench')
  await w.clock.advance(100)
  const r = await lock($, { action: 'release' })
  expect(r.released).toEqual([])
  expect(r.problems).toEqual(['cpu: in use by a running command; it is released when that command ends'])
  expect(heldDirs(w)).toEqual(['cpu'])
  sh.open('cargo bench')
  await w.clock.advance(5_000)
  await run
  expect(sh.during.get('cargo bench')).toEqual(['cpu'])
  expect(heldDirs(w)).toEqual([])
})

test('R4 release: a main-loop lock shared with subagents is not freed under a subagent\'s running command', MUTEX, async ($, on) => {
  let world: World | undefined
  const sh = gatedShell(on, () => world)
  const w = world = await rig($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x', shareWithSubagents: true })
  const run = bash($, 'cargo bench', 'Bash', { agentId: 'a1' })
  await w.clock.advance(100)
  await lock($, { action: 'release' })
  await w.clock.advance(100)
  sh.open('cargo bench')
  await w.clock.advance(5_000)
  expect((await run).deny).toBeUndefined()
  expect(sh.during.get('cargo bench')).toEqual(['cpu'])
  expect(heldDirs(w)).toEqual([])
})

// ---- R5: disk detection ---------------------------------------------------------------------------------------------

test('R5 disks: a disk this session holds keeps its id when a later detection lists its letter under another', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on, { start: false })
  w.answers.disks = JSON.stringify([{ number: 0, name: 'Example SSD', media: 'SSD', bus: 'NVMe', letters: ['C'] }])
  await start($)
  await w.clock.settle()
  w.cwd = 'F:/work'
  expect((await bash($, 'cargo build', 'Bash', { run_in_background: true })).deny).toBeUndefined()
  expect(heldDirs(w)).toEqual(['cpu', 'disk-F'])
  w.answers.disks = JSON.stringify([{ number: 0, name: 'Example SSD', media: 'SSD', bus: 'NVMe', letters: ['C'] }, { number: 1, name: 'Example HDD', media: 'HDD', bus: 'SATA', letters: ['F'] }])
  await runCommand($, 'hwlock', 'status')
  expect((await bash($, 'cargo build --release', 'Bash', { run_in_background: true })).deny).toBeUndefined()
  expect(heldDirs(w)).toEqual(['cpu', 'disk-F'])
})

// ---- modules R2: sessions with and without a disk detection ---------------------------------------------------------

test('disks: a session whose detection failed also takes the per-disk locks other sessions hold', MUTEX, async ($, on) => {
  const seen = shell(on)
  const w = await rig($, on, { start: false })
  w.answers.disks = null
  await start($)
  await w.clock.settle()
  holdAs(w, 'other', 1_000, {}, 'disk-1')
  const pending = bash($, 'robocopy C:/a C:/b /E')
  await w.clock.advance(10_000)
  const r = await pending
  expect(r.deny).toContain('disk-1')
  expect(seen.ran).toEqual([])
})

test('disks: a session with a detection also takes the one-for-all lock of a session whose detection failed', MUTEX, async ($, on) => {
  const seen = shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 1_000, {}, 'disk')
  const pending = bash($, 'robocopy C:/a C:/b /E')
  await w.clock.advance(10_000)
  const r = await pending
  expect(r.deny).toBeDefined()
  expect(seen.ran).toEqual([])
})
