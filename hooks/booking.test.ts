import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'

import { bash, lock, rig, shell } from './harness'
import type { World } from './harness'
import { LEASES, leasesOn, machineIs, v2Dir } from './leaserig'
import { capacitiesOf } from './capacity'
import { classify, compileRules, parseUserRules } from './rules'
import { planOf } from './plan'
import { withKnown } from './adjust'
import { amountsAt, defaultJobs } from './demand'
import { emptyProfiles, factorOf, learned, profileKey } from './profiles'
import type { Profiles } from './profiles'
import { floorsAfter } from './samples'
import { coresWithin, memoryLimit, withinContainer } from './cgroup'

// 0.5.3: a job books what it uses. Counts given by variable, percentage or computed; the disks of a solid-state machine;
// tool calls that name amounts; learning that leaves other programs' load out; a container's own limits.

const CAPS = capacitiesOf({ cores: 24, ramTotalMiB: 65_536 }, ['disk-0', 'disk-1'], {
  minFreeRamPercent: 10, minFreeVramMiB: 1_024, diskMaxUtil: 95, gpuMaxUtil: 100, cpuMaxUtil: 100, overrides: {}, solidDisks: ['disk-1'],
})
const booked = (command: string, o: { shell?: 'Bash' | 'PowerShell'; disk?: string; profiles?: Profiles; rules?: string } = {}) => {
  const got = classify(command, compileRules(parseUserRules(o.rules ?? '').rules), { builds: true, shell: o.shell ?? 'Bash' })
  return planOf({ kind: 'rules', demands: got.demands, adjustJobs: false }, [...got.resources, ...(got.wantsDisk ? [o.disk ?? 'disk-1'] : [])], CAPS, o.profiles).fixed?.amounts ?? {}
}

for (const [command, cpu] of [
  ['cargo build -j=6', 6],
  ['CARGO_BUILD_JOBS=6 cargo build', 6],
  ['env CARGO_BUILD_JOBS=6 cargo build', 6],
  ["export CARGO_BUILD_JOBS='6'; cargo build", 6],
  ['cd app && export CARGO_BUILD_JOBS=6 && cargo build', 6],
  ['CARGO_BUILD_JOBS=6 cargo build -j 3', 3],
  ['cargo test -j 6 --no-run', 6],
  ['RUST_TEST_THREADS=4 cargo test -j 6', 6],
  ['npx jest --maxWorkers=50%', 12],
  ['npx playwright test --workers=25%', 6],
  ['msbuild app.sln', 1],
  ['msbuild app.sln /m', 24],
  ['mvn package', 2],
  ['mvn -T 0.5C package', 12],
  ['CMAKE_BUILD_PARALLEL_LEVEL=4 cmake --build .', 4],
  ['MAKEFLAGS=-j8 make', 8],
  ['make -kj8', 8],
  // As many as the machine has: until 0.5.3 booked as one core, or not at all.
  ['make -j$(nproc)', 24],
  ['make -j"$(nproc)"', 24],
  ['make -j$(sysctl -n hw.ncpu)', 24],
  ['pytest --numprocesses=auto', 24],
  // A variable that does not reach the build, or may not have been set, is not read.
  ['CARGO_BUILD_JOBS=6 cargo check; cargo build', 24],
  ['CARGO_BUILD_JOBS=6; cargo build', 24],
  ['(export CARGO_BUILD_JOBS=6); cargo build', 24],
  ['false || export CARGO_BUILD_JOBS=6; cargo build', 24],
  // Each command of a line counts, not only the first.
  ['cargo build -j 4 && cargo build -j 9', 9],
  ['cargo test -j 2 -- --test-threads=2; cargo build', 24],
  ['make -n; make -j3', 3],
  // A count that cannot be read, or that may not be in force, never lowers a build that runs on every core.
  ['CARGO_BUILD_JOBS=2 cargo build -j $(nproc)', 24],
  ['CARGO_BUILD_JOBS=2 cargo build -j default', 24],
  ['CARGO_BUILD_JOBS=2 cargo build --config build.jobs=24', 24],
  ['CARGO_BUILD_JOBS=2$X cargo build', 24],
  ['CARGO_BUILD_JOBS=2 env -u CARGO_BUILD_JOBS cargo build', 24],
  ['export CARGO_BUILD_JOBS=2; unset CARGO_BUILD_JOBS; cargo build', 24],
  ['(true; export CARGO_BUILD_JOBS=2); cargo build', 24],
  ['export CARGO_BUILD_JOBS=2; unset "CARGO_BUILD_JOBS"; cargo build', 24],
  ["export CARGO_BUILD_JOBS=2; unset 'CARGO_BUILD_JOBS'; cargo build", 24],
  ['true ||\nexport CARGO_BUILD_JOBS=2; cargo build', 24],
  ['export CARGO_BUILD_JOBS="2"\ncargo build', 2],
  ['cargo build -rj16', 16],
  ['CARGO_BUILD_JOBS=2 cargo build -rj16', 16],
  ['if false; then\nexport CARGO_BUILD_JOBS=2\nfi\ncargo build', 24],
  ['cd app && export CARGO_BUILD_JOBS=2; cargo build', 24],
  ['export CARGO_BUILD_JOBS=2 | cat; cargo build', 24],
  ['RUST_TEST_THREADS=2 cargo test -j 2 -- --test-threads=$N', 24],
  ['GOMAXPROCS=2 go test ./... -p $N', 24],
  ['make -Cobj2 -j16', 16],
  ['make -oobj1', 1],
  ['MAKEFLAGS=-j make', 24],
  ['MAKEFLAGS="-j$(nproc)" make', 24],
  ['export MAKEFLAGS="-k -j16"; make', 16],
  ['MAKEFLAGS=-s make', 1],
] as const) test(`cores: ${command} books ${cpu}`, () => expect(booked(command).cpu).toBe(cpu))

test('cores: PowerShell gives a count by $env:, quoted or not', () => {
  expect(booked('$env:CARGO_BUILD_JOBS=6; cargo build', { shell: 'PowerShell' }).cpu).toBe(6)
  expect(booked('$env:CARGO_BUILD_JOBS=2; $env:CARGO_BUILD_JOBS=$null; cargo build', { shell: 'PowerShell' }).cpu).toBe(24)
  expect(booked('$env:CARGO_BUILD_JOBS=2; Remove-Item "Env:CARGO_BUILD_JOBS"; cargo build', { shell: 'PowerShell' }).cpu).toBe(24)
  expect(booked('$env:CARGO_BUILD_JOBS=2; Remove-Item Env:CARGO_BUILD_JOBS; cargo build', { shell: 'PowerShell' }).cpu).toBe(24)
  expect(booked("$env:CARGO_BUILD_JOBS = '6'; $env:RUST_TEST_THREADS = \"4\"; cargo test", { shell: 'PowerShell' }).cpu).toBe(6)
})

test('cores: a count in the environment or in Cargo\'s configuration is booked also while the owner is away', { ...LEASES }, async ($, on) => {
  shell(on)
  const w = await rig($, on, { env: { CARGO_BUILD_JOBS: '4', RUST_TEST_THREADS: '3' } })
  machineIs(w, 24, 65_536, 2_048)
  await bash($, 'cargo build', 'Bash', { run_in_background: true })
  expect(leasesOn(w).map(x => x.lease.amounts.cpu)).toEqual([4])
  await lock($, { action: 'release' })
  await bash($, 'cargo test -j 2', 'Bash', { run_in_background: true })
  expect(leasesOn(w).map(x => x.lease.amounts.cpu)).toEqual([3])
})

test('cores: a configured count is not booked for a line that says anything of its count itself', () => {
  const cpu = (command: string) => withKnown(command, classify(command, compileRules([]), { builds: true }).demands, { jobs: 2, threads: 2 }).map(d => amountsAt(d, d.jobs ? defaultJobs(d.jobs, 24) : 1, 24).cpu)
  expect(cpu('cargo build')).toEqual([2])
  expect(cpu('cargo test')).toEqual([2])
  expect(cpu('cargo build -rj16')).toEqual([16])
  for (const c of ['cargo build -j$(nproc)', 'cargo build -j $(nproc)', 'cargo build --jobs=$N', 'cargo build -j default', 'cargo build -j $env:NUMBER_OF_PROCESSORS',
    'CARGO_BUILD_JOBS=$(nproc) cargo build', 'CARGO_BUILD_JOBS= cargo build', 'env -i cargo build', 'cargo build --config build.jobs=24', 'cargo test -- --test-threads=$N']) expect(cpu(c), c).toEqual([24])
})

test('disks: an ordinary job books 5 of a solid-state disk, a bulk copy 20, a benchmark all; a mechanical disk is booked as before', () => {
  for (const c of ['cargo build', 'npm test', 'pytest', 'node --test']) expect(booked(c)['disk-1'], c).toBe(5)
  expect(booked('tar -xf a.tgz')['disk-1']).toBe(20)
  expect(booked('fio job')['disk-1']).toBe(95)
  expect(booked('cargo build', { disk: 'disk-0' })['disk-0']).toBe(30)
  expect(booked('tar -xf a.tgz', { disk: 'disk-0' })['disk-0']).toBe(80)
  expect(booked('myjob', { rules: '[{"pattern":"myjob","resources":["disk"],"demand":{"disk":40}}]' })['disk-1']).toBe(40)
})

test('disks: what was learned from the old share of a solid-state disk is not read; a new entry raises the 5 and never lowers it', () => {
  const entry = (f: number) => ({ v: 1 as const, entries: { 'cargo|disk-1': { f: 3, n: 9, at: 0 }, [profileKey('cargo', 'disk-1', true)]: { f, n: 9, at: 0 } } })
  expect(booked('cargo build', { profiles: { v: 1, entries: { 'cargo|disk-1': { f: 3, n: 9, at: 0 } } } })['disk-1']).toBe(5)
  expect(booked('cargo build', { profiles: entry(0.01) })['disk-1']).toBe(5)
  expect(booked('cargo build', { profiles: entry(4) })['disk-1']).toBe(24)
})

test('disks: a user rule keeps its own demand and what it learned on a solid-state disk', () => {
  const rules = '[{"pattern":"myjob","resources":["disk"],"label":"my job","demand":{"disk":50}}]'
  expect(booked('myjob', { rules, profiles: { v: 1, entries: { 'my job|disk-1': { f: 0.1, n: 5, at: 0 } } } })['disk-1']).toBe(13)
})

test('learning: a cargo test is learned apart from builds, by the builds\' factor until it has its own', () => {
  const p: Profiles = { v: 1, entries: { 'cargo|cpu': { f: 0.5, n: 9, at: 0 } } }
  expect(booked('cargo test -j 6', { profiles: p }).cpu).toBe(15)
  p.entries['cargo test run|cpu'] = { f: 0.25, n: 3, at: 0 }
  expect(booked('cargo test -j 6', { profiles: p }).cpu).toBe(8)
  expect(booked('cargo build -j 6', { profiles: p }).cpu).toBe(4)
  expect(factorOf(emptyProfiles(), 'cargo test run', 'cpu')).toBe(1)
})

test('tool: amounts are all it takes, whatever the label says; a label alone still names what it stood for', { ...LEASES }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  for (const hardware of ['hook suite', 'GPU suite']) {
    expect((await lock($, { action: 'acquire', amounts: { cpu: 3, ram: 3_000 }, hardware, reason: 'x' })).granted).toEqual({ cpu: 3, ram: 3_000 })
    await lock($, { action: 'release' })
  }
  expect((await lock($, { action: 'acquire', hardware: 'benchmarks', reason: 'x' })).granted).toEqual({ cpu: 1 })
  await lock($, { action: 'release' })
  expect((await lock($, { action: 'acquire', amounts: {}, hardware: 'benchmarks', reason: 'x' })).granted).toEqual({ cpu: 1 })
})

test('tool: with whole locks (lockModel mutex) amounts mean nothing, so a label still names what to lock', { options: { lockModel: 'mutex' } }, async ($, on) => {
  shell(on)
  await rig($, on)
  expect(await lock($, { action: 'acquire', amounts: { cpu: 4 }, hardware: 'benchmarks', reason: 'x' })).toMatchObject({ acquired: true, resources: ['cpu'] })
})

test('tool: a names-only acquire takes 5 % of a solid-state disk', { ...LEASES }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  expect((await lock($, { action: 'acquire', resources: ['disk-0'], reason: 'x' })).granted).toEqual({ 'disk-0': 5 })
})

/** One pytest suite (1 core) of five minutes that uses `own` cores, beside `outside` cores of other programs that were there before it. */
const suite = async ($: Parameters<typeof lock>[0], w: World, outside: number, own: number): Promise<number> => {
  const busy = (cores: number) => { w.answers.readings = JSON.stringify({ ...JSON.parse(w.answers.readings ?? '{}'), cpu: (cores / 16) * 100 }) }
  busy(outside)
  const started = bash($, 'pytest -n 4', 'Bash', { run_in_background: true })
  await w.clock.advance(3_000)
  await started
  const granted = Number(leasesOn(w)[0]?.lease.amounts.cpu)
  busy(outside + own)
  await w.clock.advance(150_000)
  busy(outside)
  await lock($, { action: 'release' })
  await w.clock.advance(20_000)
  return granted
}

test('learning: load that other programs had before the job is not taught as the job\'s', { ...LEASES, timeoutMs: 30_000 }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  const grants: number[] = []
  for (let i = 0; i < 8; i++) grants.push(await suite($, w, 6, 1))
  // The job used 1 to 4 cores for all that can be told beside the others' 6: it keeps
  // what it had, with the headroom of 1.2 once learned, where it crept up run by run.
  expect(grants).toEqual([4, 4, 4, 5, 5, 5, 5, 5])
  // On a quiet machine it can be told: 1 of 4 cores.
  for (let i = 0; i < 8; i++) grants.push(await suite($, w, 0, 1))
  expect(grants.at(-1)).toBe(2)
})

test('learning: a tool lease does not teach the command class its label happens to name', { ...LEASES, timeoutMs: 30_000 }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  await lock($, { action: 'acquire', amounts: { ram: 1_000 }, hardware: 'pytest', reason: 'x' })
  machineIs(w, 16, 32_768, 9_000)
  for (let i = 0; i < 5; i++) await w.clock.advance(30_000)
  await lock($, { action: 'release' })
  await w.clock.advance(20_000)
  const { entries } = JSON.parse(w.files.get(`${v2Dir(w)}/profiles.json`) ?? '{"entries":{}}') as Profiles
  expect(Object.keys(entries)).toEqual(['tool: pytest|ram@peak'])
})

test('learning: a run known within bounds moves a factor outside them to the nearer one, and leaves one between', () => {
  const at = (f: number) => learned({ v: 1, entries: { k: { f, n: 3, at: 0 } } }, { key: 'k', factor: 0.1, upper: 0.7, raiseOnly: false }, 1).entries.k?.f.toFixed(3)
  expect(at(0.5)).toBe('0.500')
  expect(at(1.7)).toBe('1.400')
  expect(at(0.05)).toBe('0.065')
  expect(learned(emptyProfiles(), { key: 'k', factor: 0.1, upper: 0.7, raiseOnly: false }, 1).entries.k?.f).toBe(0.7)
})

test('learning: the idle floor of a load rises slowly, falls at once, and is never above what is used while jobs run', () => {
  const after = (prev: number, used: number, grant: number) => floorsAfter({ cpu: prev }, { mem: {}, load: { cpu: used } }, { cpu: grant }).cpu
  expect(after(2, 12, 0)).toBe(5)
  expect(after(5, 1, 0)).toBe(1)
  expect(after(5, 9, 4)).toBe(5)
  expect(after(5, 3, 4)).toBe(3)
})

const files = (f: Record<string, string>) => ({ fs: { read: async (p: string) => { if (f[p] === undefined) throw new Error('ENOENT'); return f[p] } } }) as unknown as EngineInterface
const MIB = 1_048_576
const HOST = { used: 20_000, total: 64_000 }

test('container: its memory limit and CPU quota bound what is handed out; a host without them is read as it is', async () => {
  expect(await withinContainer(files({}), HOST)).toEqual(HOST)
  expect(await withinContainer(files({ '/sys/fs/cgroup/memory.max': 'max\n' }), HOST)).toEqual(HOST)
  const v2 = files({
    '/sys/fs/cgroup/memory.max': `${8_000 * MIB}\n`, '/sys/fs/cgroup/memory.current': `${3_000 * MIB}\n`,
    '/sys/fs/cgroup/memory.stat': `anon 5\ninactive_file ${1_000 * MIB}\n`, '/sys/fs/cgroup/cpu.max': '250000 100000\n',
  })
  expect(await withinContainer(v2, HOST)).toEqual({ used: 2_000, total: 8_000 })
  expect(await memoryLimit(v2)).toBe(8_000)
  expect(await coresWithin(v2, 16)).toBe(2)
  // The host itself has only 1000 MiB left to give.
  expect(await withinContainer(v2, { used: 63_000, total: 64_000 })).toEqual({ used: 7_000, total: 8_000 })
  const v1 = files({ '/sys/fs/cgroup/memory/memory.limit_in_bytes': `${4_000 * MIB}`, '/sys/fs/cgroup/memory/memory.usage_in_bytes': `${1_500 * MIB}`, '/sys/fs/cgroup/memory/memory.stat': `inactive_file 1\ntotal_inactive_file ${500 * MIB}` })
  expect(await withinContainer(v1, HOST)).toEqual({ used: 1_000, total: 4_000 })
  expect(await withinContainer(files({ '/sys/fs/cgroup/memory/memory.limit_in_bytes': '9223372036854771712' }), HOST)).toEqual(HOST)
  expect(await coresWithin(files({ '/sys/fs/cgroup/cpu.max': 'max 100000' }), 16)).toBe(16)
  expect(await coresWithin(files({ '/sys/fs/cgroup/cpu/cpu.cfs_quota_us': '200000\n', '/sys/fs/cgroup/cpu/cpu.cfs_period_us': '100000\n' }), 16)).toBe(2)
  expect(await coresWithin(files({ '/sys/fs/cgroup/cpu/cpu.cfs_quota_us': '-1\n', '/sys/fs/cgroup/cpu/cpu.cfs_period_us': '100000\n' }), 16)).toBe(16)
  expect(await coresWithin(files({}), 16)).toBe(16)
})
