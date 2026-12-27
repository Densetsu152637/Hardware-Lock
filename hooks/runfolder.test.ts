import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { runFolders } from './destination'
import { MUTEX, bash, bashLater, heldDirs, holdAs, rig } from './harness'
import type { World } from './harness'
import { diskUse } from './resources'
import type { Disk } from './resources'

const disk = (id: string, letters: string[], mounts: string[] = []): Disk => ({ id, label: id, letters, mounts, media: 'SSD' })
const WIN = [disk('disk-0', ['C']), disk('disk-1', ['D']), disk('disk-2', ['E'])]

test('run folders: the disk of the session folder counts only when the command runs there or names it', () => {
  const rows: [string, string[]][] = [
    ['cargo build', ['disk-0']],
    ['cd D:/repo && cargo build', ['disk-1']],
    ['cd /d/repo && cargo build --target-dir E:/t', ['disk-1', 'disk-2']],
    ['cd /d D:\\repo && cargo test', ['disk-1']],
    ["Set-Location -Path 'D:\\a repo'; cargo build", ['disk-1']],
    ['$env:RUSTC_WRAPPER="sccache"; cd D:/repo; cargo build', ['disk-1']],
    ['export CARGO_TARGET_DIR=E:/t; cd D:/repo && cargo build | tail -3', ['disk-1', 'disk-2']],
    ['pushd D:/repo && make', ['disk-1']],
    ['cd D:/repo && cargo build --manifest-path C:/work/app/Cargo.toml', ['disk-0', 'disk-1']],
    ['cargo build; cd D:/repo && cargo build', ['disk-0', 'disk-1']],
    ['cd D:/repo || true; cargo build', ['disk-0', 'disk-1']],
    ['cd D:/repo || exit 1; cargo build', ['disk-1']],
    // Cannot be told: the session folder is assumed.
    ['cd "$REPO" && cargo build', ['disk-0']],
    ['(cd D:/repo && cargo build); cargo build', ['disk-0', 'disk-1']],
    ['cd /tmp/x && cargo build', ['disk-0']],
  ]
  for (const [command, ids] of rows) expect(diskUse(command, 'C:/work/app', WIN, true, true).ids, command).toEqual(ids)
})

test('run folders: each disk says why it is counted, and an assumed folder says so', () => {
  expect(diskUse('cd D:/repo && cargo build --target-dir E:/t', 'C:/work', WIN, true, true).why)
    .toEqual({ 'disk-1': 'the path D:/repo', 'disk-2': 'the path E:/t' })
  expect(diskUse('cargo build', 'C:/work', WIN, true, true).why['disk-0']).toBe('the command runs in C:/work')
  expect(diskUse('cd $X && cargo build', 'C:/work', WIN, true, true).why['disk-0']).toContain('assumed')
})

test('run folders: POSIX folders follow cd and .. to the mount', () => {
  const posix = [disk('disk-sda', [], ['/']), disk('disk-sdb', [], ['/mnt/data'])]
  expect(runFolders('cd /mnt/data/repo && make', '/home/me/app', false)).toEqual(['/mnt/data/repo'])
  expect(diskUse('cd /mnt/data/repo/sub && cd .. && make', '/home/me/app', posix, false, true).ids).toEqual(['disk-sdb'])
})

test('run folders: a build elsewhere is admitted while the session folder disk is held; one that runs there is refused with the reason', MUTEX, async ($, on: On) => {
  const seen: string[][] = []
  let world: World | undefined
  on('tool.call', { tool: 'Bash' }, (() => { if (world) seen.push(heldDirs(world)); return { result: 'ok' } }) as never)
  world = await rig($, on)
  world.cwd = 'C:/work/app'
  holdAs(world, 'other', 1_000, {}, 'disk-0')
  expect((await bash($, 'cd D:/repo && cargo build --target-dir E:/t')).deny).toBeUndefined()
  expect(seen).toEqual([['cpu', 'disk-0', 'disk-1']])
  const refused = (await bashLater($, world, 'cargo build')).deny
  expect(refused).toContain('disk-0')
  expect(refused).toContain('Disks counted: disk-0 (the command runs in C:/work/app)')
})

