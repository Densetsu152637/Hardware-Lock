import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

import { MIN, NOW, SID, bash, bashLater, freeLock, heldDirs, holdAs, lock, ownerOf, rig, shell, waiterFile, MUTEX } from './harness'
import type { World } from './harness'

// The hook around Bash and PowerShell: it takes what a command needs, runs it, and gives it back.

/** The engine beneath: runs a command, recording which locks existed while it ran. */
const probe = (on: On, world: () => World | undefined, work = 0): { during: string[][]; commands: string[]; wait: (w: World) => Promise<void> } => {
  const seen = { during: [] as string[][], commands: [] as string[], wait: async (_w: World) => {} }
  const runs = async (_$: unknown, e: { command?: string }) => {
    const w = world()
    seen.commands.push(String(e.command))
    if (w) seen.during.push(heldDirs(w))
    if (work > 0 && w) await w.clock.sleep(work)
    return { result: 'ok' } as never
  }
  on('tool.call', { tool: 'Bash' }, runs as never)
  on('tool.call', { tool: 'PowerShell' }, runs as never)
  return seen
}

const setup = async ($: Engine, on: On, work = 0) => {
  let world: World | undefined
  const seen = probe(on, () => world, work)
  world = await rig($, on)
  return { w: world, seen }
}

test('foreground: the locks a command needs are taken for the run and released when it ends', MUTEX, async ($, on) => {
  const { w, seen } = await setup($, on)
  const done = await bash($, 'cargo bench')
  expect(done.deny).toBeUndefined()
  expect(seen.during).toEqual([['cpu']])
  expect(heldDirs(w)).toEqual([])
  const train = await bash($, 'python train.py --epochs 1')
  expect(train.deny).toBeUndefined()
  expect(seen.during[1]).toEqual(['gpu', 'ram', 'vram'])
  expect(heldDirs(w)).toEqual([])
})

test('foreground: PowerShell is treated as Bash is', MUTEX, async ($, on) => {
  const { w, seen } = await setup($, on)
  await bash($, 'robocopy C:/data D:/backup /E', 'PowerShell')
  expect(seen.during).toEqual([['disk-0', 'disk-1']])
  expect(heldDirs(w)).toEqual([])
})

test('foreground: a quick command takes nothing and spawns nothing', MUTEX, async ($, on) => {
  const { w, seen } = await setup($, on)
  w.ran.length = 0
  for (const command of ['git status', 'ls -la', 'echo "run cargo bench"', 'cat > f <<EOF\ncargo bench\nEOF']) {
    expect((await bash($, command)).deny, command).toBeUndefined()
  }
  expect(w.ran).toEqual([])
  expect(seen.during.every(d => d.length === 0)).toBe(true)
})

test('foreground: the lock is released even when the command fails to run', MUTEX, async ($, on) => {
  let world: World | undefined
  on('tool.call', { tool: 'Bash' }, () => { throw new Error('boom') })
  world = await rig($, on)
  await bash($, 'cargo bench').catch(() => undefined)
  expect(heldDirs(world)).toEqual([])
})

test('foreground: a refused command takes nothing and queues the owner', MUTEX, async ($, on) => {
  const { w, seen } = await setup($, on)
  holdAs(w, 'other', 1_000, { reason: 'training run' }, 'gpu')
  const denied = await bashLater($, w, 'torchrun --nproc_per_node=2 main.py')
  expect(denied.deny).toContain('gpu is held')
  expect(denied.deny).toContain('session other')
  expect(denied.deny).toContain('training run')
  expect(denied.deny).toContain('hardware_lock')
  expect(seen.commands).toEqual([])
  expect(heldDirs(w)).toEqual(['gpu'])
  // The refused owner is queued, so the resource is kept for it when it frees.
  expect(waiterFile(w, SID)).toMatchObject({ resources: ['gpu', 'ram', 'vram'] })
})

test('foreground: jobs that need different hardware run side by side', MUTEX, async ($, on) => {
  const { w, seen } = await setup($, on)
  holdAs(w, 'other', 1_000, {}, 'gpu')
  expect((await bash($, 'cargo bench')).deny).toBeUndefined()
  holdAs(w, 'third', 1_000, {}, 'device')
  expect((await bash($, 'stress-ng --cpu 2')).deny).toBeUndefined()
  expect((await bashLater($, w, 'esptool.py --port COM3 flash_id')).deny).toContain('device is held')
  expect(seen.during).toEqual([['cpu', 'gpu'], ['cpu', 'device', 'gpu', 'ram']])
})

test('foreground: a command needing a set takes all of it or none of it', MUTEX, async ($, on) => {
  const { w } = await setup($, on)
  holdAs(w, 'other', 1_000, {}, 'vram')
  const denied = await bashLater($, w, 'python train.py')
  expect(denied.deny).toContain('vram is held')
  expect(heldDirs(w)).toEqual(['vram'])
})

test('foreground: two commands at once share a lock and the last one to finish releases it', MUTEX, async ($, on) => {
  const { w } = await setup($, on, 1000)
  const first = bash($, 'cargo bench')
  const second = bash($, 'hyperfine x')
  await w.clock.advance(500)
  expect(heldDirs(w)).toEqual(['cpu'])
  await w.clock.advance(1500)
  expect((await first).deny).toBeUndefined()
  expect((await second).deny).toBeUndefined()
  expect(heldDirs(w)).toEqual([])
})

test('foreground: a lock taken with the tool stays after a command that used it', MUTEX, async ($, on) => {
  const { w } = await setup($, on)
  await lock($, { action: 'acquire', resources: ['cpu'], reason: 'long run' })
  expect((await bash($, 'cargo bench')).deny).toBeUndefined()
  expect(heldDirs(w)).toEqual(['cpu'])
  expect((await lock($, { action: 'release' })).released).toEqual(['cpu'])
})

// ---- disks ---------------------------------------------------------------------------------------------------------

test('disks: a build locks the cpu and the disk of the session directory', MUTEX, async ($, on) => {
  const { w, seen } = await setup($, on)
  await bash($, 'cargo build --release')
  expect(seen.during).toEqual([['cpu', 'disk-0']])
  w.cwd = 'D:/work/app'
  await bash($, 'npm run build')
  expect(seen.during[1]).toEqual(['cpu', 'disk-1'])
  w.cwd = 'E:/other'
  await bash($, 'make')
  expect(seen.during[2]).toEqual(['cpu', 'disk-1'])
})

test('disks: absolute paths in the command decide the disks, not the directory', MUTEX, async ($, on) => {
  const { w, seen } = await setup($, on)
  w.cwd = 'C:/work'
  await bash($, 'rsync -a D:/data/ D:/backup/')
  await bash($, 'robocopy "C:/a" "D:/b" /E')
  await bash($, 'cp -r src dst')
  expect(seen.during).toEqual([['disk-1'], ['disk-0', 'disk-1'], ['disk-0']])
})

test('disks: two jobs on one disk wait for each other; jobs on different disks do not', MUTEX, async ($, on) => {
  const { w, seen } = await setup($, on)
  w.cwd = 'D:/work'
  holdAs(w, 'other', 1_000, {}, 'disk-1')
  const denied = await bashLater($, w, 'rsync -a D:/a D:/b')
  expect(denied.deny).toContain('disk-1 is held')
  expect((await bash($, 'rsync -a C:/a C:/b')).deny).toBeUndefined()
  expect(seen.during).toEqual([['disk-0', 'disk-1']])
})

test('disks: a build that needs a busy disk is refused whole, and the cpu is not kept', MUTEX, async ($, on) => {
  const { w } = await setup($, on)
  w.cwd = 'D:/work'
  holdAs(w, 'other', 1_000, {}, 'disk-1')
  const denied = await bashLater($, w, 'cargo test')
  expect(denied.deny).toContain('disk-1 is held')
  expect(heldDirs(w)).toEqual(['disk-1'])
})

test('disks: with a failed detection every disk job shares the one disk lock', MUTEX, async ($, on) => {
  let world: World | undefined
  const seen = probe(on, () => world)
  world = await rig($, on, { start: false })
  world.answers.disks = null
  await $.session.start({ source: 'startup', cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  await world.clock.settle()
  await bash($, 'rsync -a D:/a C:/b')
  expect(seen.during).toEqual([['disk']])
})

test('lockBuilds off: builds and test suites are not locked, benchmarks and disk jobs still are', { options: { lockModel: 'mutex', lockBuilds: 'off' } }, async ($, on) => {
  const { w, seen } = await setup($, on)
  await bash($, 'cargo build')
  await bash($, 'npm test')
  await bash($, 'cargo bench')
  await bash($, 'rsync -a a b')
  expect(seen.during).toEqual([[], [], ['cpu'], ['disk-0']])
  expect(heldDirs(w)).toEqual([])
})

// ---- background commands ---------------------------------------------------------------------------------------------

test('background: the locks are kept after the command starts, with a note to release them', MUTEX, async ($, on) => {
  const { w, seen } = await setup($, on)
  const done = await bash($, 'cargo bench', 'Bash', { run_in_background: true })
  expect(done.deny).toBeUndefined()
  expect(seen.during).toEqual([['cpu']])
  expect(heldDirs(w)).toEqual(['cpu'])
  expect(JSON.stringify(done.context)).toContain('until you call hardware_lock with action \\"release\\"')
  expect(JSON.stringify(done.context)).toContain('cpu')
  // The heartbeat keeps it live while the job runs.
  await w.clock.advance(5 * MIN)
  expect(ownerOf(w, 'cpu')?.heartbeatAt).toBeGreaterThan(NOW + 4 * MIN)
  // Another owner is refused meanwhile; releasing frees it.
  expect((await bashLater($, w, 'hyperfine x', 'Bash', { agentId: 'a1' })).deny).toContain('cpu is held')
  expect((await lock($, { action: 'release' })).released).toEqual(['cpu'])
  expect(heldDirs(w)).toEqual([])
})

test('background: a lock kept by a background command is released by the end of the session', MUTEX, async ($, on) => {
  const { w } = await setup($, on)
  await bash($, 'python train.py', 'Bash', { run_in_background: true })
  expect(heldDirs(w)).toEqual(['gpu', 'ram', 'vram'])
  await $.session.end({ sessionId: SID, reason: 'other' } as never)
  expect(heldDirs(w)).toEqual([])
})

// ---- enforcement levels ------------------------------------------------------------------------------------------------

test('enforce warn: the command runs without locks, with a note', { options: { lockModel: 'mutex', enforce: 'warn' } }, async ($, on) => {
  const { w, seen } = await setup($, on)
  holdAs(w, 'other', 1_000, {}, 'cpu')
  const done = await bash($, 'cargo bench')
  expect(done.deny).toBeUndefined()
  expect(seen.commands).toEqual(['cargo bench'])
  expect(JSON.stringify(done.context)).toContain('not enforced')
  expect(heldDirs(w)).toEqual(['cpu'])
})

test('enforce off: nothing is checked and nothing is taken, the tool still works', { options: { lockModel: 'mutex', enforce: 'off' } }, async ($, on) => {
  const { w, seen } = await setup($, on)
  holdAs(w, 'other', 1_000, {}, 'cpu')
  w.ran.length = 0
  expect((await bash($, 'cargo bench')).deny).toBeUndefined()
  expect(seen.commands).toEqual(['cargo bench'])
  expect(w.ran).toEqual([])
  expect((await lock($, { action: 'acquire', resources: ['ram'], reason: 'x' })).acquired).toBe(true)
})

test('user rules: extra rules add resources, and an empty list exempts a command', {
  options: { lockModel: 'mutex', resourcePatterns: '[{"pattern":"\\\\bmyjob\\\\b","resources":["gpu","disk"]},{"pattern":"^cargo bench --quick$","resources":[]}]' },
}, async ($, on) => {
  const { w, seen } = await setup($, on)
  await bash($, 'myjob --go')
  expect(seen.during).toEqual([['disk-0', 'gpu']])
  holdAs(w, 'other', 1_000, {}, 'cpu')
  expect((await bash($, 'cargo bench --quick')).deny).toBeUndefined()
  expect((await bashLater($, w, 'cargo bench')).deny).toContain('cpu is held')
})

test('user rules: an invalid rule list is reported at start and the built-in table still applies', { options: { lockModel: 'mutex', resourcePatterns: 'nonsense' } }, async ($, on) => {
  const { w, seen } = await setup($, on)
  expect(w.toasts.some(t => t.includes('invalid resourcePatterns'))).toBe(true)
  await bash($, 'cargo bench')
  expect(seen.during).toEqual([['cpu']])
})

// ---- the advisory load check ---------------------------------------------------------------------------------------------

test('load check: a loaded machine adds a note and the job still runs', MUTEX, async ($, on) => {
  const { w, seen } = await setup($, on)
  w.answers.readings = JSON.stringify({ ramFreeKb: 800_000, ramTotalKb: 16_000_000, cpu: 97 })
  const done = await bash($, 'stress-ng --cpu 4')
  expect(done.deny).toBeUndefined()
  expect(seen.commands).toEqual(['stress-ng --cpu 4'])
  const text = JSON.stringify(done.context)
  expect(text).toContain('RAM is 5% free (below 10%)')
  expect(text).toContain('CPU is 97% busy (above 90%)')
})

test('load check: a healthy machine adds no note, and only the resources a job needs are read', MUTEX, async ($, on) => {
  on('tool.check', () => ({ decision: 'allow' }) as never)
  const { w } = await setup($, on)
  const done = await bash($, 'cargo bench')
  expect(done.context).toBeUndefined()
  expect(w.ran.filter(c => c.includes('nvidia-smi'))).toEqual([])
  w.answers.readings = JSON.stringify({ ramFreeKb: 100, ramTotalKb: 16_000_000, cpu: 5 })
  await w.clock.advance(61_000)
  // A device job needs neither cpu nor ram: the low RAM is not its business.
  expect((await bash($, 'esptool.py flash_id')).context).toBeUndefined()
})

test('load check: GPU memory is read with nvidia-smi when present, and a job needing the GPU is warned', MUTEX, async ($, on) => {
  on('tool.check', () => ({ decision: 'allow' }) as never)
  const { w } = await setup($, on)
  w.answers.nvidia = '512 MiB, 40 %\n'
  const done = await bash($, 'python train.py')
  expect(JSON.stringify(done.context)).toContain('GPU memory has 512 MiB free (below 1024 MiB)')
  freeLock(w, 'gpu')
  w.answers.nvidia = null
  await w.clock.advance(61_000)
  expect((await bash($, 'python train.py')).context).toBeUndefined()
})

test('load check: readings are cached for a minute', MUTEX, async ($, on) => {
  const { w } = await setup($, on)
  const reads = () => w.ran.filter(c => c.includes('Win32_OperatingSystem')).length
  await bash($, 'cargo bench')
  await bash($, 'cargo bench')
  expect(reads()).toBe(1)
  await w.clock.advance(61_000)
  await bash($, 'cargo bench')
  expect(reads()).toBe(2)
})

test('load check: thresholds are options', { options: { lockModel: 'mutex', minFreeRamPercent: '70', maxCpuPercent: '5' } }, async ($, on) => {
  const { w } = await setup($, on)
  w.answers.readings = JSON.stringify({ ramFreeKb: 8_000_000, ramTotalKb: 16_000_000, cpu: 10 })
  const text = JSON.stringify((await bash($, 'stress-ng --cpu 4')).context)
  expect(text).toContain('RAM is 50% free (below 70%)')
  expect(text).toContain('CPU is 10% busy (above 5%)')
})

test('load check: the acquire answer carries the warnings, and a failing reading is just left out', MUTEX, async ($, on) => {
  const { w } = await setup($, on)
  w.answers.readings = null
  const got = await lock($, { action: 'acquire', resources: ['cpu', 'ram'], reason: 'x' })
  expect(got.acquired).toBe(true)
  expect(got.loadWarnings).toBeUndefined()
  await lock($, { action: 'release' })
  w.answers.readings = JSON.stringify({ ramFreeKb: 100, ramTotalKb: 16_000_000, cpu: 5 })
  await w.clock.advance(61_000)
  expect((await lock($, { action: 'acquire', resources: ['ram'], reason: 'x' })).loadWarnings).toEqual(['RAM is 0% free (below 10%)'])
})
