import { expect, test } from 'claude-code/testing'

import { jobsCount, jobsOf, testThreadsOf } from './jobs'
import { DEFAULT_SHARES, amountsAt, checkAmounts, defaultJobs, kindOfId, maxAmount, parseShares, shareOf } from './demand'
import { MUTEX, capacitiesOf, capacityIn, coresOf, parseCapacityOption, parseWindowsMachine, ramOfMemsize, ramTotalOfMeminfo } from './capacity'
import type { CapacityOptions } from './capacity'
import { classify, compileRules, parseUserRules } from './resources'

// Lease mode, pure parts: parallelism from build flags, the priors per class, default shares, the amounts a tool call
// names, and capacities with their fallback to a mutex.

const rules = compileRules([])
const demandsOf = (command: string) => classify(command, rules, { builds: true }).demands
const OPTS: CapacityOptions = { minFreeRamPercent: 10, minFreeVramMiB: 1024, diskMaxUtil: 95, gpuMaxUtil: 100, cpuMaxUtil: 100, overrides: {} }

test('jobs: the counts each build tool gives in its own flags', () => {
  expect(jobsOf('cargo', 'cargo build -j 8')).toEqual({ kind: 'given', j: 8 })
  expect(jobsOf('cargo', 'cargo build -j8')).toEqual({ kind: 'given', j: 8 })
  expect(jobsOf('cargo', 'cargo build --jobs=6')).toEqual({ kind: 'given', j: 6 })
  expect(jobsOf('cargo', 'cargo build --jobs 3')).toEqual({ kind: 'given', j: 3 })
  expect(jobsOf('cargo', 'CARGO_BUILD_JOBS=5 cargo build')).toEqual({ kind: 'given', j: 5 })
  expect(jobsOf('cargo', "$env:CARGO_BUILD_JOBS='4'; cargo build")).toEqual({ kind: 'given', j: 4 })
  expect(jobsOf('cargo', 'cargo build -j -2')).toEqual({ kind: 'minus', n: 2 })
  expect(jobsOf('cargo', 'cargo build --release')).toEqual({ kind: 'default' })
  expect(jobsOf('make', 'make -j4')).toEqual({ kind: 'given', j: 4 })
  expect(jobsOf('make', 'make -j')).toEqual({ kind: 'all' })
  expect(jobsOf('make', 'make all')).toEqual({ kind: 'default' })
  expect(jobsOf('ninja', 'ninja -j 0')).toEqual({ kind: 'all' })
  expect(jobsOf('ninja', 'ninja -j 6')).toEqual({ kind: 'given', j: 6 })
  expect(jobsOf('cmake', 'cmake --build build --parallel 4')).toEqual({ kind: 'given', j: 4 })
  expect(jobsOf('cmake', 'cmake --build build --parallel')).toEqual({ kind: 'all' })
  expect(jobsOf('msbuild', 'msbuild app.sln /m:3')).toEqual({ kind: 'given', j: 3 })
  expect(jobsOf('msbuild', 'msbuild app.sln /m')).toEqual({ kind: 'all' })
  expect(jobsOf('gradle', 'gradle build --max-workers=2')).toEqual({ kind: 'given', j: 2 })
  expect(jobsOf('pytest', 'pytest -n 4')).toEqual({ kind: 'given', j: 4 })
  expect(jobsOf('pytest', 'pytest -n auto')).toEqual({ kind: 'all' })
  expect(testThreadsOf('cargo test -- --test-threads 2')).toBe(2)
  expect(testThreadsOf('cargo test')).toBeUndefined()
})

test('jobs: an ask comes to a count on the machine; cargo -j -N leaves at least one core', () => {
  expect(jobsCount({ kind: 'given', j: 8 }, 16, 1)).toBe(8)
  expect(jobsCount({ kind: 'all' }, 16, 1)).toBe(16)
  expect(jobsCount({ kind: 'minus', n: 4 }, 16, 1)).toBe(12)
  expect(jobsCount({ kind: 'minus', n: 40 }, 16, 1)).toBe(1)
  expect(jobsCount({ kind: 'default' }, 16, 1)).toBe(1)
})

test('priors: cargo build -j 8 demands 8 cores, 1024 + 768 x 8 MiB and 30 disk load', () => {
  const [d] = demandsOf('cargo build -j 8')
  expect(d?.cls).toBe('cargo')
  if (!d?.jobs) throw new Error('cargo is elastic')
  expect(defaultJobs(d.jobs, 16)).toBe(8)
  expect(amountsAt(d, 8, 16)).toEqual({ cpu: 8, ram: 1024 + 768 * 8, disk: 30 })
})

test('priors: cargo defaults to every core, make to 1; cargo test runs at least as many cpu as test threads', () => {
  const [cargo] = demandsOf('cargo build')
  const [make] = demandsOf('make all')
  const [tests] = demandsOf('cargo test -j 2')
  if (!cargo?.jobs || !make?.jobs || !tests?.jobs) throw new Error('elastic')
  expect(defaultJobs(cargo.jobs, 16)).toBe(16)
  expect(defaultJobs(make.jobs, 16)).toBe(1)
  expect(amountsAt(tests, 2, 16).cpu).toBe(16)
  const [threads] = demandsOf('cargo test -j 2 -- --test-threads 4')
  if (!threads) throw new Error('matched')
  expect(amountsAt(threads, 2, 16).cpu).toBe(4)
})

test('priors: exclusive classes, GPU jobs, disk-heavy jobs and their classes', () => {
  expect(demandsOf('cargo bench')[0]).toMatchObject({ cls: 'benchmark', terms: { cpu: { kind: 'all' } } })
  expect(demandsOf('torchrun train.py')[0]).toMatchObject({ cls: 'training', terms: { gpu: { kind: 'fixed', n: 100 }, vram: { kind: 'all' }, cpu: { kind: 'fixed', n: 2 } } })
  expect(demandsOf('vllm serve model')[0]).toMatchObject({ cls: 'serving', terms: { gpu: { kind: 'fixed', n: 60 } } })
  expect(demandsOf('robocopy C:\\a D:\\b /e')[0]).toMatchObject({ cls: 'bulk io', terms: { disk: { kind: 'fixed', n: 80 } } })
  expect(demandsOf('fio --name=x /mnt/data/f')[0]).toMatchObject({ cls: 'disk benchmark', terms: { disk: { kind: 'all' } } })
  expect(demandsOf('esptool write_flash 0x0 fw.bin')[0]).toMatchObject({ cls: 'flashing', terms: { device: { kind: 'fixed', n: 1 } } })
  expect(demandsOf('stress-ng --vm 4')[0]).toMatchObject({ cls: 'stress', terms: { cpu: { kind: 'all' }, ram: { kind: 'all' } } })
})

test('priors: a user rule takes its own demand, and each resource it does not size whole', () => {
  const user = parseUserRules('[{"pattern":"\\\\bmyjob\\\\b","resources":["cpu","ram"],"label":"my job","demand":{"cpu":4}},{"pattern":"\\\\bother\\\\b","resources":["gpu"]}]')
  expect(user.invalid).toEqual([])
  const mine = compileRules(user.rules)
  expect(classify('myjob run', mine, { builds: true }).demands).toEqual([{ cls: 'my job', terms: { cpu: { kind: 'fixed', n: 4 }, ram: { kind: 'all' } } }])
  expect(classify('other', mine, { builds: true }).demands).toEqual([{ cls: '\\bother\\b', terms: { gpu: { kind: 'all' } } }])
  expect(parseUserRules('[{"pattern":"x","resources":["cpu"],"demand":{"tape":1}}]').invalid).toHaveLength(1)
})

test('priors: two commands on one line combine by the larger amount, and whole wins', () => {
  expect(maxAmount(undefined, 3)).toBe(3)
  expect(maxAmount(4, 3)).toBe(4)
  expect(maxAmount(4, 'all')).toBe('all')
})

test('shares: a names-only acquire takes cpu 1 core, ram and vram 25 %, gpu 50 %, disk 25 %, a device whole', () => {
  expect(shareOf('cpu', { cap: 16, mutex: false }, DEFAULT_SHARES)).toBe(1)
  expect(shareOf('ram', { cap: 28_000, mutex: false }, DEFAULT_SHARES)).toBe(7_000)
  expect(shareOf('vram-1', { cap: 23_000, mutex: false }, DEFAULT_SHARES)).toBe(5_750)
  expect(shareOf('gpu', { cap: 100, mutex: false }, DEFAULT_SHARES)).toBe(50)
  expect(shareOf('disk-1', { cap: 95, mutex: false }, DEFAULT_SHARES)).toBe(24)
  expect(shareOf('device', { cap: 1, mutex: false }, DEFAULT_SHARES)).toBe(1)
  // A resource degraded to a mutex is taken whole.
  expect(shareOf('ram', { cap: 1, mutex: true }, DEFAULT_SHARES)).toBe(1)
})

test('shares: the defaultShares option overrides keys it names, and invalid entries are reported', () => {
  const got = parseShares('{"cpu": 2, "disk": 50, "ram": 0, "tape": 3}')
  expect(got.shares).toEqual({ ...DEFAULT_SHARES, cpu: 2, disk: 50, ssd: 50 })
  expect(parseShares('{"disk": 50, "ssd": 10}').shares).toMatchObject({ disk: 50, ssd: 10 })
  expect(got.invalid).toEqual(['defaultShares.ram', 'defaultShares.tape'])
  expect(parseShares('[1]').invalid).toHaveLength(1)
  expect(parseShares('').shares).toEqual(DEFAULT_SHARES)
})

test('amounts: unknown ids, values of 0 or below, and values over capacity are refused; whole is accepted', () => {
  const known = (id: string) => ['cpu', 'ram', 'disk-1'].includes(id)
  const cap = (id: string) => (id === 'cpu' ? 16 : id === 'ram' ? 28_000 : 95)
  expect(checkAmounts({ cpu: 4, ram: 'all', 'disk-1': 10.2 }, known, cap)).toEqual({ ok: true, amounts: { cpu: 4, ram: 'all', 'disk-1': 11 } })
  expect(checkAmounts({ tape: 1 }, known, cap)).toMatchObject({ ok: false })
  expect(checkAmounts({ cpu: 0 }, known, cap)).toMatchObject({ ok: false })
  expect(checkAmounts({ cpu: -1 }, known, cap)).toMatchObject({ ok: false })
  expect(checkAmounts({ cpu: 17 }, known, cap)).toMatchObject({ ok: false })
  expect(checkAmounts([1], known, cap)).toMatchObject({ ok: false })
  expect(checkAmounts(undefined, known, cap)).toEqual({ ok: true, amounts: {} })
})

test('kinds: resource ids map to their kinds', () => {
  expect(['cpu', 'ram', 'device', 'gpu', 'gpu-1', 'vram', 'vram-2', 'disk', 'disk-1', 'disk-sda', 'tape'].map(kindOfId))
    .toEqual(['cpu', 'ram', 'device', 'gpu', 'gpu', 'vram', 'vram', 'disk', 'disk', 'disk', undefined])
})

test('capacity: cores, RAM less its reserve, VRAM less its margin, load scales for disks and GPUs', () => {
  const caps = capacitiesOf({ cores: 16, ramTotalMiB: 32_768, gpus: [{ index: 0, vramTotalMiB: 24_576 }, { index: 1, vramTotalMiB: 8_192 }] }, ['disk-0', 'disk-1'], OPTS)
  expect(caps.cpu).toEqual({ cap: 16, unit: 'core', total: 16, mutex: false })
  expect(caps.ram).toEqual({ cap: 29_491, unit: 'MiB', total: 32_768, mutex: false })
  expect(caps.vram).toEqual({ cap: 24_576 - 1_024, unit: 'MiB', total: 24_576, mutex: false })
  expect(caps['vram-1']?.cap).toBe(8_192 - 1_024)
  expect(caps.gpu).toEqual({ cap: 100, unit: 'load', total: 100, mutex: false })
  expect(caps['gpu-1']?.cap).toBe(100)
  expect(caps['disk-1']).toEqual({ cap: 95, unit: 'load', total: 95, mutex: false })
  expect(caps.device?.cap).toBe(1)
  // The RAM reserve is at least 2 GiB.
  expect(capacitiesOf({ ramTotalMiB: 8_192 }, [], OPTS).ram?.cap).toBe(8_192 - 2_048)
})

test('capacity: what was not detected falls back to a mutex of 1, and the capacity option overrides any id', () => {
  const caps = capacitiesOf({}, ['disk-1'], { ...OPTS, overrides: { cpu: 12, 'disk-1': 100 } })
  expect(caps.ram).toEqual(MUTEX)
  expect(caps.gpu).toEqual(MUTEX)
  expect(caps.cpu).toEqual({ cap: 12, unit: 'core', mutex: false })
  expect(caps['disk-1']?.cap).toBe(100)
  expect(capacityIn(caps, 'disk-9')).toEqual(MUTEX)
  expect(parseCapacityOption('{"cpu": 12, "ram": 0, "gpu": "x"}')).toEqual({ overrides: { cpu: 12 }, invalid: ['capacity.ram', 'capacity.gpu'] })
  expect(parseCapacityOption('nope').invalid).toHaveLength(1)
})

test('capacity: the machine readings parse on Windows, Linux and macOS', () => {
  expect(parseWindowsMachine('{"cores":16,"ramTotalKb":33554432}')).toEqual({ cores: 16, ramTotalMiB: 32_768 })
  expect(parseWindowsMachine('oops')).toEqual({})
  expect(ramTotalOfMeminfo('MemTotal:       16384000 kB\nMemFree: 1 kB')).toBe(16_000)
  expect(coresOf('8\n')).toBe(8)
  expect(coresOf(null)).toBeUndefined()
  expect(ramOfMemsize('17179869184')).toBe(16_384)
})
