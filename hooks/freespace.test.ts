import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

import { HOME_POSIX, LSBLK_JSON, MUTEX, bash, heldDirs, lock, rig, runCommand, shell, waiterFile, SID } from './harness'
import { LEASES, leasesOn } from './leaserig'
import type { Options, World } from './harness'

// Cargo builds on a disk that is nearly full are refused. The session folder of the rig is on C:.

const GIB = 1024 ** 3
/** DriveInfo's answer: `[letter, free GiB, total GiB]` per volume. */
const drives = (...list: [string, number, number][]): string => JSON.stringify(list.map(([name, free, total]) => ({ name, free: free * GIB, total: total * GIB })))
const FULL = drives(['C', 12, 931])
const ROOMY = drives(['C', 500, 931])

const setup = async ($: Engine, on: On, free: string | null, opts: Options = {}) => {
  const seen = shell(on)
  const w: World = await rig($, on, opts)
  w.answers.free = free
  w.ran.length = 0
  return { w, seen }
}

test('below the limit: a build is refused with disk, free space and limit, and nothing is taken or queued', MUTEX, async ($, on) => {
  const { w, seen } = await setup($, on, FULL)
  const denied = await bash($, 'cargo build')
  expect(denied.deny).toContain('C:')
  expect(denied.deny).toContain('12.0 GiB free')
  expect(denied.deny).toContain('30.0 GiB')
  expect(seen.ran).toEqual([])
  expect(heldDirs(w)).toEqual([])
  expect(waiterFile(w, SID)).toBeUndefined()
})

/** With 12 GiB free on C: (the session folder) and 500 GiB on E:. */
const ADMITTED = [
  // A target folder or a project folder on the roomy disk.
  'cargo build --target-dir E:/t', 'cargo test --target-dir=E:/t', 'CARGO_TARGET_DIR=E:/t cargo build', 'export CARGO_TARGET_DIR=E:/t && cargo build',
  '$env:CARGO_TARGET_DIR="E:/t"; cargo build', '$env:CARGO_TARGET_DIR = "E:/t"; cargo build', 'cargo build \\\n  --target-dir E:/t',
  'cd E:/app && cargo build', 'cd /e/app && cargo +nightly test > C:/tmp/out.txt 2>&1', 'cd E:/app && cargo test 2>&1 | tee C:/tmp/out.txt',
  // The text does not tell where these build.
  'env -C E:/app cargo build', 'start /d E:\\app cargo build', 'Start-Process cargo build -WorkingDirectory E:/app', 'ssh builder cargo test',
  'bash -c "cd E:/app && cargo build"', '(cd E:/app && cargo build)', 'source ./env.sh && cargo build', 'docker run --rm rust cargo build',
  'WT=E:/app; cd "$WT" && cargo build', 'cd $APP && cargo build', 'cd && cargo build', 'cargo build --target-dir "$T"', 'cargo build $env:FLAGS',
  'CARGO_TARGET_DIR=$T cargo build', 'cargo build --manifest-path E:/app/Cargo.toml', 'cargo build --config build.target-dir="E:/t"',
  'CARGO_BUILD_TARGET_DIR=E:/t cargo build', 'set CARGO_TARGET_DIR=E:/t && cargo build',
  // Every other build tool, copies and archives.
  'docker build E:/ctx -t x', 'docker build .', 'dotnet build -o E:/out', 'dotnet build', 'pytest --rootdir E:/a', 'pytest', 'npm run build', 'make',
  'cmake --build build', 'robocopy E:/data C:/backup /E', 'tar -czf C:/out.tar.gz E:/src', 'git clone https://example.com/a/b.git',
  // Freeing space.
  'cargo clean && cargo build', 'cargo build && cargo clean', 'rm -rf target && cargo build',
]

const REFUSED = [
  'cargo build', 'cargo test', 'export CARGO_TARGET_DIR=C:/t; cd E:/app && cargo build', 'cd E:/app && cargo build --target-dir C:/t',
  'cd E:/app && CARGO_TARGET_DIR=C:/t cargo build', '$env:CARGO_TARGET_DIR = "C:/t"; cd E:/app; cargo build',
  'cargo build --features "clean prune" && echo "rm -rf x"', 'cargo build 2>&1 | tail -5',
]

test('the table: only a Cargo build whose target disk the line tells is refused', MUTEX, async ($, on) => {
  const { seen } = await setup($, on, drives(['C', 12, 931], ['E', 500, 931]))
  for (const command of ADMITTED) expect((await bash($, command)).deny, command).toBeUndefined()
  expect(seen.ran).toEqual(ADMITTED)
  seen.ran.length = 0
  for (const command of REFUSED) expect((await bash($, command)).deny, command).toContain('C: has 12.0 GiB free')
  expect(seen.ran).toEqual([])
})

test('a build in a folder on a full disk is refused from a roomy session folder', MUTEX, async ($, on) => {
  const { seen } = await setup($, on, drives(['C', 500, 931], ['E', 12, 931]))
  for (const command of ['cd E:/app && cargo build', 'cd /e/app; cargo test', 'cargo build --target-dir E:/t']) {
    expect((await bash($, command)).deny, command).toContain('E: has 12.0 GiB free')
  }
  expect(seen.ran).toEqual([])
})

test('CARGO_TARGET_DIR of the environment is judged instead of the folder', { options: { lockModel: 'mutex' } }, async ($, on) => {
  const { seen } = await setup($, on, drives(['C', 12, 931], ['E', 500, 931]), { env: { CARGO_TARGET_DIR: 'E:/t' } })
  expect((await bash($, 'cargo build')).deny).toBeUndefined()
  expect((await bash($, 'cargo build --target-dir C:/t')).deny).toContain('C: has 12.0 GiB free')
  expect(seen.ran).toEqual(['cargo build'])
})

test('CARGO_TARGET_DIR of the environment on a full disk is refused, unless the line names another', MUTEX, async ($, on) => {
  const { seen } = await setup($, on, drives(['C', 500, 931], ['E', 12, 931]), { env: { CARGO_TARGET_DIR: 'E:/t' } })
  expect((await bash($, 'cargo build')).deny).toContain('E: has 12.0 GiB free')
  expect((await bash($, 'CARGO_TARGET_DIR=C:/t cargo build')).deny).toBeUndefined()
  expect(seen.ran).toEqual(['CARGO_TARGET_DIR=C:/t cargo build'])
})

test('with the owner switch on and the disk full: one refusal, for the disk, and nothing is queued', LEASES, async ($, on) => {
  const { w, seen } = await setup($, on, FULL)
  w.dirs.set(w.root, w.clock.now())
  w.files.set(`${w.root}/owner-busy.json`, JSON.stringify({ v: 1, on: true, since: w.clock.now(), cores: 4, gpuBlocked: true }))
  const denied = await bash($, 'cargo build -j 32')
  expect(denied.deny).toContain('12.0 GiB free')
  expect(denied.deny).not.toContain('owner')
  expect(seen.ran).toEqual([])
  expect(leasesOn(w)).toEqual([])
  expect(waiterFile(w, SID)).toBeUndefined()
})

const MOVED = '[build]\ntarget-dir = "E:/t"\n'

test('a Cargo configuration that names a target folder, or cannot be read, refuses nothing', MUTEX, async ($, on) => {
  const { w } = await setup($, on, FULL, { env: { CARGO_HOME: 'D:/cargo' } })
  for (const file of ['C:/Projects/app/.cargo/config.toml', 'C:/Projects/.cargo/config', 'C:/.cargo/config.toml', 'D:/cargo/config.toml']) {
    w.files.set(file, MOVED)
    expect((await bash($, 'cargo build')).deny, file).toBeUndefined()
    expect((await bash($, 'cargo build --target-dir C:/t')).deny, file).toContain('12.0 GiB free')
    w.files.set(file, '[build]\njobs = 4\n')
    expect((await bash($, 'cargo build')).deny, file).toContain('12.0 GiB free')
    // Two: `config` is also a prefix of `config.toml`, which is read first.
    w.failReads = { match: file, count: 2 }
    expect((await bash($, 'cargo build')).deny, file).toBeUndefined()
    w.failReads = undefined
    w.files.delete(file)
  }
  expect((await bash($, 'CARGO_HOME=E:/home cargo build')).deny).toBeUndefined()
})

test('the configuration in the user folder is read when CARGO_HOME is not set', MUTEX, async ($, on) => {
  const { w } = await setup($, on, FULL, { home: 'C:\\Users\\me' })
  w.files.set('C:/Users/me/.cargo/config.toml', MOVED)
  expect((await bash($, 'cargo build')).deny).toBeUndefined()
})

test('a target folder that is, or lies below, a link or junction refuses nothing', MUTEX, async ($, on) => {
  const { w } = await setup($, on, FULL)
  const cases: [string, string][] = [
    ['C:/Projects/app/target', 'cargo build'], ['C:/Projects', 'cargo build'], ['C:/j', 'cargo build --target-dir C:/j/t'], ['C:/j', 'cd /c/j/app && cargo test'],
  ]
  for (const [link, command] of cases) {
    expect((await bash($, command)).deny, command).toContain('12.0 GiB free')
    w.links.add(link)
    expect((await bash($, command)).deny, `${link}: ${command}`).toBeUndefined()
    w.links.clear()
  }
})

test('a workspace member whose root target is a junction is not refused', MUTEX, async ($, on) => {
  const { w } = await setup($, on, FULL)
  expect((await bash($, 'cd member && cargo build')).deny).toContain('12.0 GiB free')
  w.links.add('C:/Projects/app/target')
  expect((await bash($, 'cd member && cargo build')).deny).toBeUndefined()
})

test('a disk under 300 GB is held to 10 percent, a larger one to the option', MUTEX, async ($, on) => {
  const { w } = await setup($, on, drives(['C', 12, 100]))
  expect((await bash($, 'cargo build')).deny).toBeUndefined()
  w.answers.free = drives(['C', 5, 100])
  expect((await bash($, 'cargo build')).deny).toContain('limit 10.0 GiB')
  w.answers.free = drives(['C', 29, 500])
  expect((await bash($, 'cargo build')).deny).toContain('limit 30.0 GiB')
})

test('the option sets the limit and 0 turns it off', { options: { lockModel: 'mutex', minFreeDiskGiB: '0' } }, async ($, on) => {
  const { w } = await setup($, on, drives(['C', 0, 931]))
  expect((await bash($, 'cargo build')).deny).toBeUndefined()
  expect(w.ran.filter(x => x.includes('DriveInfo'))).toEqual([])
})

test('a lower option admits what the default refuses', { options: { lockModel: 'mutex', minFreeDiskGiB: '5' } }, async ($, on) => {
  await setup($, on, FULL)
  expect((await bash($, 'cargo build')).deny).toBeUndefined()
})

test('warn mode runs the command with a note', { options: { lockModel: 'mutex', enforce: 'warn' } }, async ($, on) => {
  const { seen } = await setup($, on, FULL)
  const done = await bash($, 'cargo build')
  expect(done.deny).toBeUndefined()
  expect(JSON.stringify(done.context)).toContain('12.0 GiB free')
  expect(seen.ran).toEqual(['cargo build'])
})

test('unreadable free space does not block, and status says it is unknown', MUTEX, async ($, on) => {
  const { seen } = await setup($, on, null)
  expect((await bash($, 'cargo build')).deny).toBeUndefined()
  expect(seen.ran).toEqual(['cargo build'])
  expect(await runCommand($, 'hwlock', 'status')).toContain('C: unknown')
  const status = await lock($, { action: 'status' })
  expect(status.freeSpace).toContainEqual({ volume: 'C:', free: 'unknown' })
})

test('status shows the free space and the limit of each disk', MUTEX, async ($, on) => {
  await setup($, on, drives(['C', 12, 931], ['D', 500, 931], ['E', 40, 100]))
  const text = await runCommand($, 'hwlock', 'status')
  expect(text).toContain('C: 12.0 GiB free of 931 GiB (limit 30.0 GiB: LOW)')
  expect(text).toContain('E: 40.0 GiB free of 100 GiB (limit 10.0 GiB)')
  const status = await lock($, { action: 'status' })
  expect(status.freeSpace).toContainEqual({ volume: 'D:', freeGiB: 500, totalGiB: 931, limitGiB: 30 })
})

test('the measurement is one query of the volumes, with no folder scan', MUTEX, async ($, on) => {
  const { w } = await setup($, on, ROOMY)
  await bash($, 'cargo build')
  expect(w.ran.filter(x => x.includes('DriveInfo')).length, w.ran.join('\n').slice(0, 3000)).toBe(1)
  expect(w.ran.filter(x => /Get-ChildItem|-Recurse|\bdu\b|\bfind\b|(?<!rm)dir \/s/.test(x))).toEqual([])
})

test('POSIX: the mount a path is on is the one judged', MUTEX, async ($, on) => {
  const row = (fs: string, totalGiB: number, freeGiB: number, mount: string) => `${fs} ${totalGiB * 1024 ** 2} 0 ${freeGiB * 1024 ** 2} 0% ${mount}`
  const df = ['Filesystem 1024-blocks Used Available Capacity Mounted on', row('/dev/sda1', 931, 500, '/'), row('/dev/sdb1', 931, 2, '/mnt/data'), ''].join('\n')
  const { w, seen } = await setup($, on, df, { home: HOME_POSIX })
  w.answers.lsblk = LSBLK_JSON
  expect((await bash($, 'cd /mnt/data/app && cargo build')).deny).toContain('/mnt/data has 2.0 GiB free')
  expect((await bash($, 'cargo build')).deny).toBeUndefined()
  expect(seen.ran).toEqual(['cargo build'])
})

test('a command that builds nothing with Cargo asks for no free space', MUTEX, async ($, on) => {
  const { w } = await setup($, on, FULL)
  for (const command of ['git status', 'npm run build', 'docker build .']) await bash($, command)
  expect(w.ran.filter(x => x.includes('DriveInfo'))).toEqual([])
})
