import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

import { HOME_POSIX, LSBLK_JSON, MUTEX, bash, heldDirs, lock, rig, runCommand, shell, waiterFile, SID } from './harness'
import type { Options, World } from './harness'

// Builds, archives and large copies on a disk that is nearly full are refused.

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

test('below the limit: a large copy and an archive are refused, in lease mode too', async ($, on) => {
  const { seen } = await setup($, on, drives(['D', 3, 931], ['E', 500, 931]))
  for (const command of ['robocopy E:/data D:/backup /E', 'tar -czf D:/out.tar.gz E:/src']) {
    expect((await bash($, command)).deny, command).toContain('D: has 3.0 GiB free')
  }
  expect(seen.ran).toEqual([])
})

test('a full source with a roomy destination is admitted: copying off a full disk relieves it', MUTEX, async ($, on) => {
  const { seen } = await setup($, on, drives(['C', 5, 931], ['E', 500, 931]))
  const commands = [
    'robocopy C:/data E:/backup /E', 'robocopy "C:/My Data" "E:/backup" /E /XD C:/data/tmp', 'xcopy C:/data E:/backup /e/y',
    'cp -r C:/data E:/backup', 'cp -r -t E:/backup C:/data C:/more', 'rsync -a C:/data E:/backup --exclude node_modules',
    'Copy-Item C:/data E:/backup -Recurse', 'Copy-Item -Recurse -Destination E:/backup -Path C:/data', 'Copy-Item -Path C:/data E:/backup -Recurse',
  ]
  for (const command of commands) expect((await bash($, command)).deny, command).toBeUndefined()
  expect(seen.ran).toEqual(commands)
})

test('a full source with a roomy destination is admitted for archives and clones too', MUTEX, async ($, on) => {
  const { seen } = await setup($, on, drives(['C', 5, 931], ['E', 500, 931]))
  const commands = [
    'tar -czf E:/b.tgz C:/data', 'tar czf E:/b.tgz -C C:/data .', 'tar -C C:/data -cf - . > E:/b.tar', 'tar -cf - C:/data | gzip > E:/b.tgz',
    'tar -xf C:/b.tar -C E:/out', '7z a E:/b.7z C:/data', '7z x C:/big.7z -oE:/out', 'unzip C:/big.zip -d E:/out', 'zip -r E:/b.zip C:/data',
    'Compress-Archive -Path C:/data -DestinationPath E:/b.zip', 'Expand-Archive C:/b.zip E:/out', 'git clone C:/repo.git E:/repo', 'cd E:/work && cp -r C:/data .',
    'sudo cp -r C:/data E:/backup', 'bash -c "cp -r C:/data E:/backup"', 'git -C E:/work clone C:/repo.git', 'cp -r C:/data "$DEST"', 'rsync -a C:/data host:/backup',
  ]
  for (const command of commands) expect((await bash($, command)).deny, command).toBeUndefined()
  expect(seen.ran).toEqual(commands)
})

test('a source with no free space at all, such as a mounted image, is admitted', MUTEX, async ($, on) => {
  const { seen } = await setup($, on, drives(['C', 500, 931], ['D', 0, 4]))
  const commands = ['robocopy D:/ C:/iso /E', 'cp -r D:/sources C:/iso', 'Copy-Item D:/sources C:/iso -Recurse', '7z x D:/install.7z -oC:/iso', 'tar -xf D:/a.tar']
  for (const command of commands) expect((await bash($, command)).deny, command).toBeUndefined()
  expect(seen.ran).toEqual(commands)
})

test('a roomy source with the destination in a full session folder is refused', MUTEX, async ($, on) => {
  // The session folder of the rig is on C:.
  const { seen } = await setup($, on, drives(['C', 2, 931], ['E', 500, 931]))
  const commands = [
    'cp -r E:/data ./data', 'cp -r E:/data .', 'Copy-Item E:/data . -Recurse', 'Copy-Item E:/data -Recurse', 'tar -xf E:/big.tar', 'tar xzf E:/big.tgz',
    '7z x E:/big.7z', 'unzip E:/big.zip', 'Expand-Archive E:/big.zip', 'git clone E:/repo.git', 'git clone https://example.com/a/b.git',
    'robocopy E:/data data /E', 'xcopy E:/data /e', 'rsync -a E:/data ./', 'dd if=E:/disk.img of=copy.img', 'cd E:/x && cp -r . C:/backup',
    'make && cp -r E:/data E:/backup',
  ]
  for (const command of commands) expect((await bash($, command)).deny, command).toContain('C: has 2.0 GiB free')
  expect(seen.ran).toEqual([])
})

test('above the limit: the same jobs are admitted', MUTEX, async ($, on) => {
  const { seen } = await setup($, on, drives(['C', 500, 931], ['D', 40, 931], ['E', 31, 931]))
  for (const command of ['cargo build', 'robocopy D:/data E:/backup /E']) expect((await bash($, command)).deny, command).toBeUndefined()
  expect(seen.ran.length).toBe(2)
})

test('below the limit: commands that free space and small commands are never refused', MUTEX, async ($, on) => {
  const { w, seen } = await setup($, on, FULL)
  const commands = [
    'rm -rf C:/Projects/app/target', 'Remove-Item -Recurse -Force C:/Projects/app/target', 'cargo clean', 'make clean', 'npm run clean',
    'docker system prune -af', 'cargo clean && cargo build', 'rm -rf target; npm run build', 'gradlew clean', 'find build -type f -exec rm {} + && make', 'find build -delete && make', 'cmake --build build --target clean',
    'robocopy C:/data D:/backup /E /MOVE', 'rsync -a --remove-source-files C:/data D:/backup', 'git status', 'ls -la', 'robocopy D:/data C:/backup /E /L', 'rsync -an D:/data C:/backup',
  ]
  for (const command of commands) expect((await bash($, command)).deny, command).toBeUndefined()
  expect(seen.ran).toEqual(commands)
  w.ran.length = 0
  await bash($, 'git status')
  expect(w.ran).toEqual([])
})

test('a quoted word about deleting does not exempt a build', MUTEX, async ($, on) => {
  await setup($, on, FULL)
  expect((await bash($, 'cargo build --features "clean prune" && echo "rm -rf x"')).deny).toContain('12.0 GiB free')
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
  expect((await bash($, 'cp -r /home/me/app/src /mnt/data/backup')).deny).toContain('/mnt/data has 2.0 GiB free')
  expect((await bash($, 'cargo build')).deny).toBeUndefined()
  expect(seen.ran).toEqual(['cargo build'])
})

test('a build is judged by the folder it runs in or names, not by a full session folder', MUTEX, async ($, on) => {
  const { seen } = await setup($, on, drives(['C', 12, 931], ['E', 500, 931]))
  const commands = [
    'cd E:/app && cargo build', 'cd /e/app && npm run build', '(cd E:/app && cargo build)', 'bash -c "cd E:/app && cargo build"',
    'try { cd E:/app; cargo build } finally { echo done }', 'git clone https://x/a E:/a && cd E:/a && npm run build',
    'cargo build --manifest-path E:/app/Cargo.toml', 'cmake --build E:/app/build', 'make -C E:/app', 'npm --prefix E:/app run build',
  ]
  for (const command of commands) expect((await bash($, command)).deny, command).toBeUndefined()
  expect(seen.ran).toEqual(commands)
  expect((await bash($, 'cargo build')).deny).toContain('C: has 12.0 GiB free')
})

test('a build is not judged by paths it only reads or mentions', MUTEX, async ($, on) => {
  const { seen } = await setup($, on, drives(['C', 12, 931], ['E', 500, 931]))
  const commands = [
    'export PATH="/c/msys64/ucrt64/bin:$PATH"; cd E:/app && cargo build',
    'source /c/venv/Scripts/activate && cd E:/app && npm run build',
    'cd E:/app && cargo test > /c/Users/x/AppData/Local/Temp/out.txt 2>&1',
    'cd E:/app && cargo test 2>&1 | tee C:/tmp/out.txt | tail -5',
    'cd E:/app && cargo test && cp target/report.txt C:/tmp/',
    'echo CARGO_TARGET_DIR=C:/t; cd E:/app && cargo build',
    'cd E:/app && dotnet build E:/app/App.sln -c Release', 'dotnet test E:/app', 'mvn -f E:/app/pom.xml package',
    'cd E:/app && docker build -t x --secret id=n,src=C:/Users/x/.npmrc .', 'docker build -f C:/tmp/Dockerfile E:/ctx',
    'diskspd -c1G -d5 E:/t.dat', 'find C:/data -name a -exec cp -r {} E:/b ;',
    'sudo docker run --rm -v E:/app:/w rust cargo build', 'ssh builder cargo test',
    // The text does not tell where these build.
    'WT=E:/app; cd "$WT" && cargo build', 'cd $APP && cargo build', 'cargo build --manifest-path $APP/Cargo.toml',
  ]
  for (const command of commands) expect((await bash($, command)).deny, command).toBeUndefined()
  expect(seen.ran).toEqual(commands)
})

test('a command in a block is judged in order, and CARGO_TARGET_DIR set in the line counts', MUTEX, async ($, on) => {
  const { seen } = await setup($, on, drives(['C', 12, 931], ['E', 500, 931]))
  const admitted = [
    'Push-Location E:/app; try { npm run build } finally { Pop-Location }',
    'cd E:/app; try { cargo build } finally { cd C:/s }',
    'cd E:/app && cargo build ${EXTRA} && { npm run build; }',
  ]
  for (const command of admitted) expect((await bash($, command)).deny, command).toBeUndefined()
  expect(seen.ran).toEqual(admitted)
  const refused = [
    'export CARGO_TARGET_DIR=C:/t; cd E:/app && cargo build', 'cd E:/app && CARGO_TARGET_DIR=C:/t cargo build',
    '$env:CARGO_TARGET_DIR = "C:/t"; cd E:/app; cargo build', 'cd E:/app && CARGO_TARGET_DIR=C:/t bash -c "cargo build"',
  ]
  for (const command of refused) expect((await bash($, command)).deny, command).toContain('C: has 12.0 GiB free')
})

test('a block that builds in a full folder is refused from a roomy session folder', MUTEX, async ($, on) => {
  const { seen } = await setup($, on, drives(['C', 12, 931], ['E', 500, 931]), { cwd: 'E:\\work' })
  for (const command of ['Push-Location C:/app; try { npm run build } finally { Pop-Location }', 'docker build C:/ctx', 'diskspd -c1G C:/t.dat']) {
    expect((await bash($, command)).deny, command).toContain('C: has 12.0 GiB free')
  }
  expect(seen.ran).toEqual([])
})

test('a build that runs in or names a folder on a full disk is refused from a roomy session folder', MUTEX, async ($, on) => {
  const { seen } = await setup($, on, drives(['C', 500, 931], ['E', 12, 931]))
  const commands = [
    'cd E:/app && cargo build', 'cd /e/app && npm run build', 'cargo build --manifest-path E:/app/Cargo.toml',
    'cmake --build E:/app/build', 'make -CE:/app', 'npm run build --prefix=E:/app',
  ]
  for (const command of commands) expect((await bash($, command)).deny, command).toContain('E: has 12.0 GiB free')
  expect(seen.ran).toEqual([])
})

test('a copy inside a block or after an assignment is judged by its destination', MUTEX, async ($, on) => {
  const { seen } = await setup($, on, drives(['C', 5, 931], ['E', 500, 931]))
  const commands = [
    'try { Copy-Item C:/a E:/b -Recurse } catch { }', '$r = Copy-Item C:/a E:/b -Recurse -PassThru', '$r=Copy-Item C:/a E:/b -Recurse',
    'Start-Job { Copy-Item C:/a E:/b -Recurse }', 'Get-Item x | % {Copy-Item C:/a E:/b -Recurse}', '{ cp -r C:/a E:/b }',
    'for f in a b; do cp -r C:/a E:/b; done',
  ]
  for (const command of commands) expect((await bash($, command)).deny, command).toBeUndefined()
  expect(seen.ran).toEqual(commands)
  expect((await bash($, 'try { Copy-Item E:/a C:/b -Recurse } catch { }')).deny).toContain('C: has 5.0 GiB free')
})
