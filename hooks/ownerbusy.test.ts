import { expect, test } from 'claude-code/testing'

import { MUTEX, NOW, SID, bash, bashLater, lock, rig, runCommand, shell, waiterFile } from './harness'
import type { World } from './harness'
import { LEASES, leaseAs, leasesOn, machineIs } from './leaserig'

// The owner's switch "I'm using the PC": while it is on, one heavy job at a time machine-wide, sized to a core limit,
// and no graphics card lease. One file in the lock folder, read at every admission.

const BG = { run_in_background: true }
const statePath = (w: World): string => `${w.root}/owner-busy.json`
const stateOf = (w: World): Record<string, unknown> | null => JSON.parse(w.files.get(statePath(w)) ?? 'null')
const switchOn = (w: World, extra: Record<string, unknown> = {}): void => {
  w.dirs.set(w.root, w.clock.now())
  w.files.set(statePath(w), JSON.stringify({ v: 1, on: true, since: w.clock.now() - 14 * 60_000, cores: 4, gpuBlocked: true, ...extra }))
}

test('busy: on writes the switch with its defaults, status reads it, off clears it, and options set the limit', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  expect(await runCommand($, 'hwlock', 'busy')).toContain('off')
  const text = await runCommand($, 'hwlock', 'busy on')
  expect(text).toContain('on')
  expect(text).toContain('4 cores')
  expect(text).toContain('graphics card')
  expect(stateOf(w)).toMatchObject({ v: 1, on: true, since: NOW, cores: 4, gpuBlocked: true })
  // Written atomically: a temp file renamed onto the state file, none left behind.
  expect([...w.files.keys()].filter(k => k.includes('owner-busy'))).toEqual([statePath(w)])
  expect(w.ran.some(r => /\b(?:move|mv)\b.*owner-busy.*\.tmp.*owner-busy\.json/.test(r))).toBe(true)
  expect(await runCommand($, 'hwlock', 'busy status')).toContain('on')
  expect(await runCommand($, 'hwlock', 'busy off')).toContain('off')
  expect(stateOf(w)).toMatchObject({ on: false })
  await runCommand($, 'hwlock', 'busy on cores=2 gpu=allow')
  expect(stateOf(w)).toMatchObject({ on: true, cores: 2, gpuBlocked: false })
  expect(await runCommand($, 'hwlock', 'busy on cores=none')).toContain('cores')
  expect(await runCommand($, 'hwlock', 'busy maybe')).toContain('on, off, status')
})

test('busy: a job already running goes on; the next heavy job is refused, told why and for how long, and queued', LEASES, async ($, on) => {
  const seen = shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  expect((await bash($, 'cargo build -j 2', 'Bash', BG)).deny).toBeUndefined()
  switchOn(w)
  const next = await bashLater($, w, 'cargo build -j 2')
  expect(next.deny).toContain('The owner is using the PC')
  expect(next.deny).toContain('14 min')
  expect(next.deny).toContain('one heavy job at a time')
  expect(next.deny).toContain('queued')
  expect(waiterFile(w, SID)).toBeDefined()
  expect(seen.ran).toHaveLength(1)
  expect(leasesOn(w)).toHaveLength(1)
})

test('busy: with nothing running a build is admitted on no more than the core limit and run with that count', LEASES, async ($, on) => {
  const seen = shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  switchOn(w)
  expect((await bash($, 'cargo build', 'Bash', BG)).deny).toBeUndefined()
  expect(leasesOn(w)[0]?.lease.amounts.cpu).toBe(4)
  expect(seen.ran[0]).toContain('CARGO_BUILD_JOBS=4')
  expect((await bashLater($, w, 'make')).deny).toContain('The owner is using the PC')
  expect(seen.ran).toHaveLength(1)
})

test('busy: a build that asks for more jobs than the limit is refused with the count that fits', LEASES, async ($, on) => {
  const seen = shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  switchOn(w)
  const big = await bashLater($, w, 'cargo build -j 8')
  expect(big.deny).toContain('The owner is using the PC')
  expect(big.deny).toContain('8 jobs')
  expect(big.deny).toContain('-j 4')
  expect(seen.ran).toHaveLength(0)
})

test('busy: another session\'s job holds the one place; an outside program\'s record does not', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  switchOn(w)
  const other = leaseAs(w, 'other', { 'disk-0': 10 })
  expect((await bashLater($, w, 'cargo build -j 2')).deny).toContain('one heavy job at a time')
  w.files.delete(`${w.root}/v2/leases/${other}/lease.json`)
  w.dirs.delete(`${w.root}/v2/leases/${other}`)
  leaseAs(w, 'runtime', { ram: 512 }, { kind: 'external' })
  expect((await bashLater($, w, 'cargo build -j 2')).deny).toBeUndefined()
})

test('busy: graphics card leases are refused to the tool and to a command; gpu=allow lets them through', LEASES, async ($, on) => {
  const seen = shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  switchOn(w)
  const tool = await lock($, { action: 'acquire', resources: ['gpu'], reason: 'inference' })
  expect(tool.acquired).toBe(false)
  expect(tool.queued).toBe(true)
  expect(String(tool.ownerBusy)).toContain('The owner is using the PC')
  expect(JSON.stringify(tool)).toContain('graphics card')
  const cmd = await bashLater($, w, 'nvidia-smi -pl 200')
  expect(cmd.deny).toContain('graphics card')
  expect(cmd.deny).toContain('The owner is using the PC')
  expect(seen.ran).toHaveLength(0)
  await lock($, { action: 'release' })
  switchOn(w, { gpuBlocked: false })
  expect((await lock($, { action: 'acquire', resources: ['gpu'], reason: 'inference' })).acquired).toBe(true)
})

test('busy: small commands are never held', LEASES, async ($, on) => {
  const seen = shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  switchOn(w)
  leaseAs(w, 'other', { cpu: 4 })
  for (const command of ['git status', 'ls -la', 'cargo --version']) expect((await bash($, command)).deny).toBeUndefined()
  expect(seen.ran).toHaveLength(3)
})

test('busy: a damaged state file counts as off, with a notice', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  w.dirs.set(w.root, w.clock.now())
  w.files.set(statePath(w), '{ "on": tru')
  expect((await bash($, 'cargo build -j 2', 'Bash', BG)).deny).toBeUndefined()
  expect((await bash($, 'cargo build -j 2', 'Bash', BG)).deny).toBeUndefined()
  expect(w.toasts.filter(t => t.includes('damaged'))).toHaveLength(1)
  expect(await runCommand($, 'hwlock', 'busy status')).toContain('damaged')
  // Switching it on repairs the file.
  await runCommand($, 'hwlock', 'busy on')
  expect(stateOf(w)).toMatchObject({ on: true })
})

test('busy: the switch outlives the session that set it and binds one that did not', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on, { start: false })
  switchOn(w)
  await $.session.start({ source: 'startup', cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  await w.clock.settle()
  machineIs(w, 16, 32_768, 2_048)
  expect(w.statuses.at(-1)).toContain('Owner is using the PC')
  expect((await lock($, { action: 'acquire', resources: ['gpu'], reason: 'x' })).acquired).toBe(false)
})

test('busy: the status line shows the switch only while it is on, beside the lock text', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  expect(w.statuses.at(-1)).toBeUndefined()
  await runCommand($, 'hwlock', 'busy on')
  expect(w.statuses.at(-1)).toContain('Owner is using the PC')
  await lock($, { action: 'acquire', resources: ['cpu'], reason: 'run' })
  expect(w.statuses.at(-1)).toContain('Hardware lock held: cpu')
  expect(w.statuses.at(-1)).toContain('Owner is using the PC')
  await runCommand($, 'hwlock', 'busy off')
  expect(w.statuses.at(-1)).toContain('Hardware lock held: cpu')
  expect(w.statuses.at(-1)).not.toContain('Owner is using the PC')
})

test('busy: a switch another session turned on reaches this session\'s status line on its next tick', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  switchOn(w)
  await w.clock.advance(16_000)
  expect(w.statuses.at(-1)).toContain('Owner is using the PC')
})

test('busy: mutex mode says plainly that it does not enforce the switch', MUTEX, async ($, on) => {
  const seen = shell(on)
  const w = await rig($, on)
  const text = await runCommand($, 'hwlock', 'busy on')
  expect(text).toContain('not enforced')
  expect(text).toContain('mutex')
  expect(stateOf(w)).toMatchObject({ on: true })
  expect((await bash($, 'nvidia-smi -pl 200')).deny).toBeUndefined()
  expect(seen.ran).toHaveLength(1)
})

// ---- review round 1 -------------------------------------------------------------------------------------------------

const waiterAs = (w: World, sessionId: string, record: Record<string, unknown>): void => {
  w.dirs.set(w.root, w.clock.now())
  w.dirs.set(w.waiters, w.clock.now())
  w.files.set(`${w.waiters}/${sessionId}.json`, JSON.stringify({ sessionId, agentId: '', hardware: 'job', reason: 'other', registeredAt: w.clock.now() - 10 * 60_000, heartbeatAt: w.clock.now(), ...record }))
}

test('busy: the switch only lowers a job count: plain make and make -j 2 run as written', LEASES, async ($, on) => {
  const seen = shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  switchOn(w)
  expect((await bash($, 'make')).deny).toBeUndefined()
  expect((await bash($, 'make -j 2')).deny).toBeUndefined()
  expect(seen.ran).toEqual(['make', 'make -j 2'])
})

test('busy: cargo test runs its tests on no more threads than the limit, unless the command says how many', LEASES, async ($, on) => {
  const seen = shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  switchOn(w)
  expect((await bash($, 'cargo test')).deny).toBeUndefined()
  expect(seen.ran[0]).toContain('CARGO_BUILD_JOBS=4')
  expect(seen.ran[0]).toContain('RUST_TEST_THREADS:-4')
  expect((await bash($, 'cargo test -j 2')).deny).toBeUndefined()
  expect(seen.ran[1]).toContain('RUST_TEST_THREADS:-4')
  expect(seen.ran[1]).not.toContain('CARGO_BUILD_JOBS')
  expect((await bash($, 'cargo test', 'PowerShell')).deny).toBeUndefined()
  expect(seen.ran[2]).toContain("if (-not $env:RUST_TEST_THREADS) { $env:RUST_TEST_THREADS='4' }")
  expect((await bash($, 'cargo test -- --test-threads=2')).deny).toBeUndefined()
  expect(seen.ran[3]).not.toContain('RUST_TEST_THREADS')
  const many = await bashLater($, w, 'cargo test -- --test-threads=16')
  expect(many.deny).toContain('16 jobs')
  expect(seen.ran).toHaveLength(4)
  // A build is not a test run: no test threads are set for it.
  expect((await bash($, 'cargo build')).deny).toBeUndefined()
  expect(seen.ran[4]).not.toContain('RUST_TEST_THREADS')
})

test('busy: with the switch off no command is given test threads', LEASES, async ($, on) => {
  const seen = shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  expect((await bash($, 'cargo test')).deny).toBeUndefined()
  expect(seen.ran).toEqual(['cargo test'])
})

test('busy: a waiter the switch bars claims nothing from the others', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  switchOn(w)
  waiterAs(w, 'card-user', { resources: ['cpu', 'gpu', 'ram', 'vram'], amounts: { cpu: 2, ram: 4096, gpu: 60, vram: 'all' } })
  waiterAs(w, 'big-build', { resources: ['cpu', 'disk-0', 'ram'], amounts: { cpu: 4, ram: 4096, 'disk-0': 30 }, jobs: 8 })
  expect((await bashLater($, w, 'cargo build -j 4')).deny).toBeUndefined()
})

test('busy: a barred job is queued without a reservation, and is served at the next look once the switch is off', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  switchOn(w)
  expect((await bashLater($, w, 'cargo build -j 8')).deny).toContain('8 jobs')
  expect(waiterFile(w, SID)).toMatchObject({ jobs: 8 })
  await w.clock.advance(31_000)
  expect(leasesOn(w)).toEqual([])
  expect(waiterFile(w, SID)).toBeDefined()
  // Another build is not held back by it meanwhile.
  expect((await bash($, 'make -j 2')).deny).toBeUndefined()
  w.files.set(statePath(w), JSON.stringify({ v: 1, on: false, since: 0, cores: 4, gpuBlocked: true }))
  await w.clock.advance(16_000)
  expect(leasesOn(w).map(l => l.lease.kind)).toEqual(['reservation'])
  expect(waiterFile(w, SID)).toBeUndefined()
})

test('busy: a refusal for the one place names its holder, how long it has run, and /hwlock break', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  switchOn(w)
  leaseAs(w, 'big', { cpu: 3, ram: 512 })
  w.clock.advance(1)
  leaseAs(w, 'holder-one', { cpu: 1 }, { ageMs: 60_000 })
  const next = await bashLater($, w, 'cargo build -j 2')
  expect(next.deny).toContain('session holder-one')
  expect(next.deny).toContain('running for 1 min')
  expect(next.deny).toContain('/hwlock break')
})

test('busy: a prompt a program can send turns it on or tightens it, never off or looser', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  const sdk = { kind: 'sdk' }
  expect(await runCommand($, 'hwlock', 'busy on', sdk)).toContain('is on')
  expect(await runCommand($, 'hwlock', 'busy off', sdk)).toContain('button')
  expect(await runCommand($, 'hwlock', 'busy on cores=8', sdk)).toContain('looser')
  expect(await runCommand($, 'hwlock', 'busy on gpu=allow', sdk)).toContain('looser')
  expect(stateOf(w)).toMatchObject({ on: true, cores: 4, gpuBlocked: true })
  await runCommand($, 'hwlock', 'busy on cores=2', sdk)
  expect(stateOf(w)).toMatchObject({ on: true, cores: 2, gpuBlocked: true })
  expect(await runCommand($, 'hwlock', 'busy off', { kind: 'bridge' })).toContain('is off')
})

test('busy: a change made in another window while this one writes is kept', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await runCommand($, 'hwlock', 'busy on cores=2')
  // While this window saves "off", another one closes its widget.
  w.onWrite = { match: 'owner-busy-', run: () => { w.files.set(statePath(w), JSON.stringify({ ...stateOf(w), widgetClosed: true })) } }
  await runCommand($, 'hwlock', 'busy off')
  expect(stateOf(w)).toMatchObject({ on: false, cores: 2, widgetClosed: true })
  expect([...w.files.keys()].filter(k => k.includes('owner-busy'))).toEqual([statePath(w)])
})

// Which tools the switch may give a job count: only those that use every core when none is given, so the count can
// only lower them. Every other one is left as written and runs one at a time, at its own parallelism.
const AS_WRITTEN = 'as written'
const TOOLS: ReadonlyArray<readonly [command: string, runs: string, why: string]> = [
  ['cargo build', 'export CARGO_BUILD_JOBS=4; cargo build', 'cargo uses every core by itself'],
  ['ninja', 'ninja -j4', 'ninja uses every core by itself'],
  ['make', AS_WRITTEN, 'make runs one job by itself'],
  ['cmake --build build', AS_WRITTEN, 'cmake passes no count on: one job with Makefiles'],
  ['ctest', AS_WRITTEN, 'ctest runs one test at a time by itself'],
  ['msbuild app.sln', AS_WRITTEN, 'msbuild builds one project at a time without -m'],
  ['dotnet build', AS_WRITTEN, 'its count is not the plugin\'s to set'],
  ['npm run build', AS_WRITTEN, 'the script decides; no count to set'],
  ['gradle build', AS_WRITTEN, 'its workers are not the plugin\'s to set'],
  ['mvn package', AS_WRITTEN, 'one thread without -T'],
  ['go test ./...', AS_WRITTEN, 'its count is not the plugin\'s to set'],
  ['pytest', AS_WRITTEN, 'one process without -n'],
]

test('busy: the switch gives a job count only to tools that use every core by themselves', LEASES, async ($, on) => {
  const seen = shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  switchOn(w)
  for (const [command] of TOOLS) expect((await bash($, command)).deny).toBeUndefined()
  expect(seen.ran).toEqual(TOOLS.map(([command, runs]) => (runs === AS_WRITTEN ? command : runs)))
})
