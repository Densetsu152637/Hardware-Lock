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
