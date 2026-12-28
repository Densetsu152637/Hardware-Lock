import { expect, test } from 'claude-code/testing'

import {
  DETECT_LSBLK, FALLBACK_DISK, classify, compileRules, diskOfPath, extractPaths, legacyResources, loadWarnings, parseLsblk, parseNvidiaSmi,
  parseProc, parseUserRules, parseWindowsDisks, parseWindowsReadings, resolveDisks, resolveResources, sortIds,
} from './resources'
import type { Disk } from './resources'

// Classification of commands into resources, disks, and the pure parts of the load check. No engine.

const HEAVY = [
  'cargo bench --bench parse',
  'hyperfine "./target/release/app"',
  'go test ./... -bench=.',
  'python train.py --epochs 3',
  'torchrun --nproc_per_node=2 main.py',
  'accelerate launch run.py',
  'stress-ng --cpu 8 --timeout 60s',
  'emulator -avd Pixel_8',
  'flutter run -d emulator-5554',
  'esptool.py --port COM3 write_flash 0x0 fw.bin',
  'avrdude -c usbasp -p m328p -U flash:w:main.hex',
  'pytest tests/ --benchmark-only',
  'CUDA_VISIBLE_DEVICES=0 vllm serve meta-llama/Llama-3-8B',
  '  llama-bench -m model.gguf',
  'FOO=1 BAR=2 deepspeed run.py',
  'HF_HOME=/x esptool.py --port COM3 flash_id',
  'CUDA_VISIBLE_DEVICES=0 npx vitest bench',
  'CUDA_VISIBLE_DEVICES=0 python train.py',
  'cd x && NODE_ENV=prod vitest bench',
  './build/bin/llama-bench -m model.gguf',
  'cd repo && llama-bench -m model.gguf',
  'docker run --rm --gpus all nvidia/cuda nvidia-smi',
  'python -m torch.distributed.run --nproc_per_node=2 main.py',
  'npx vitest bench',
  'pnpm vitest bench --run',
  'cargo criterion',
  'cargo +nightly criterion --bench parse',
  'vllm serve meta-llama/Llama-3-8B',
  'cargo +nightly bench',
  'python3 -u scripts/train_model.py --lr 1e-4',
  './train.py',
  './tests/pretrain-lora.py',
  'python scripts\\train.py',
  'py -3 training.py',
  'python train_test_split.py',
  'python train_latest.py',
  'python train_test.py',
  'python scripts/train-test.py',
  'python "train_test.py"',
  // the name says that it trains and tests
  'python train_and_test.py',
  'python run_train_test.py',
  'python "scripts/finetune_train_test.py"',
  'python test_time_training.py',
  'python test-time-train.py',
  './test_and_train.py',
  'python lossTrain.py',
  'python classTrain.py',
  'python scoresTrain.py',
  'cd repo && python train.py',
  'deepspeed --num_gpus 2 run.py',
  'sudo deepspeed run.py',
  'python -m esptool --port COM3 flash_id',
  'k6 run load.js',
  'npm run load-test',
  'yarn soak:test',
  'python soak_test.py',
  './stress_test.sh',
  'locust -f locustfile.py --headless',
  'cd x && wrk -t4 -c64 http://localhost:8080',
  'ab -n 1000 -c 10 http://localhost/',
  'vegeta attack -duration=60s',
  'stress --cpu 4',
  'bash -c "cargo bench"',
  'powershell -Command "cargo bench"',
  `python -c "import os; os.system('cargo bench')"`,
  `bash -lc 'cd repo && stress-ng --cpu 2'`,
  'echo ok; hyperfine "x" && echo "done"',
  // executed text is not prose: bodies piped into an interpreter, quotes in command position or handed to a runner
  'bash <<\'EOF\'\ncargo bench\nEOF',
  '/bin/bash <<EOF\ncargo bench\nEOF',
  'ssh host <<EOF\ncargo bench\nEOF',
  'adb shell <<EOF\ncargo bench\nEOF',
  'python - <<EOF\nimport os\nos.system("python train.py")\nEOF',
  'cat <<EOF | bash\ncargo bench\nEOF',
  'Invoke-Expression @\'\ncargo bench\n\'@',
  String.raw`& "C:\Program Files\llama\llama-bench.exe" -m x`,
  '"cargo" bench',
  'python "scripts/train.py"',
  'out="$(cargo bench 2>&1)"',
  'echo "result: `hyperfine x`"',
  'cmd /c "cargo bench"',
  'eval "cargo bench"',
  'iex "cargo bench"',
  'Start-Process "python" -ArgumentList "train.py"',
  'bash <<< "cargo bench"',
  // wrappers before the command
  'time stress-ng --cpu 4',
  'timeout 60 stress-ng --cpu 4',
  'nohup stress-ng --cpu 4 &',
  'sudo -n true; env FOO=1 vllm serve m',
  'nice -n 5 cargo bench',
]

const ORDINARY = [
  'npm test',
  'cargo test --workspace',
  'cargo build --release',
  'pytest -q',
  'git commit -m "tidy the notes"',
  'nvidia-smi',
  'ls -la',
  'go test ./...',
  'npx tsc -p .',
  'pytest --benchmark-disable',
  'pytest tests --benchmark-skip',
  // prose: words in quotes, heredocs and here-strings are not runs
  'git commit -m "add load test docs"',
  'echo "run benchmarks with cargo bench"',
  `echo 'applies to stress or soak tests; try stress-ng and k6 run load.js'`,
  'node edit.js <<\'EOF\'\nconst text = "Applies to long runs: benchmarks, GPU workloads, stress or soak tests, emulators"\nEOF',
  'cat > guide.md <<EOF\nApplies to stress or soak tests.\ncargo bench\nhyperfine x\nEOF\ngit add guide.md',
  'cat <<-EOF > notes.md\n\tstress-ng --cpu 8\n\tEOF',
  '$t = @\'\nrun cargo bench and stress-ng, then flutter run\n\'@\nSet-Content notes.md $t',
  '$t = @"\nsoak tests and torchrun\n"@\nSet-Content notes.md $t',
  'python build_docs.py --title "stress or soak tests"',
  'grep -rn soak docs',
  'cat > f <<\'EOF\'\nApplies to long runs: stress or soak tests, benchmarks.\nstress-ng --cpu 8\nEOF',
  'git commit -m "add cargo bench"',
  'cat > docs/python/guide.md <<\'EOF\'\nApplies to stress or soak tests.\ncargo bench\nEOF',
  'cat > ~/bash/notes.md <<EOF\nApplies to stress or soak tests.\ncargo bench\nEOF',
  'git commit -F - <<\'EOF\'\nadd docs for stress or soak tests\n\nrun cargo bench to compare\nEOF',
  'git commit --file=- <<\'EOF\'\nrun cargo bench\nEOF',
  'gh pr create --title t --body-file - <<\'EOF\'\nstress or soak tests; cargo bench\nEOF',
  'gh pr comment 3 -F - <<EOF\ncargo bench\nEOF',
  'grep -e "cargo bench" notes.md',
  'git -c core.x=y status',
  'cat load_test.py',
  'git add soak-test.sh',
  'git add x.py train.py',
  'git add train.py',
  'cat train.py',
  // a test of training code, or `train` inside another word, does not train
  'python scripts/train_coverage_test.py',
  'python test-train-scope.py',
  'python -u "tests/test_train.py"',
  './tools/test-train-scope.py --all',
  'python train.tests.py',
  'python test_train_test.py',
  'python constrain_test.py',
  'python test_timer_train.py',
  'python test_time_training_test.py',
  'python solve_constraints.py',
  'python unconstrained.py',
  'python restraints.py',
  'python strain_gauge.py',
  'python plot_strain.py',
  'git diff -- scripts/train_model.py',
  'pip install deepspeed',
  'pip install esptool',
  'pip install vllm',
  'pip install llama-cpp-python',
  'cat llama-bench.md',
  'git add vitest.config.ts',
  'npm install --save-dev vitest',
  'cargo install cargo-criterion',
  'cat docs/vllm-serve.md',
  'docker run --rm hello-world',
  'vitest run',
  'CUDA_VISIBLE_DEVICES=0 pip install vllm',
  'FOO=1 cat vllm.md',
  'echo vllm serve',
  'python -m pip install esptool',
]

const BUILDS = [
  'cargo build --release', 'cargo +nightly test --workspace', 'npm run build', 'npm test', 'pnpm run test:unit', 'yarn build', 'pytest -q', 'pytest --benchmark-disable',
  'python -m pytest tests', 'dotnet build', 'dotnet test src/App.sln', './gradlew build', 'gradle test', 'mvn -q package', './mvnw verify', 'msbuild app.sln', 'make', 'make -j8 all',
  'cmake --build build', 'go test ./...', 'cd x && cargo build',
]

const DISK_JOBS = [
  'robocopy C:\\a D:\\b /E', 'xcopy /s a b', 'rsync -a src/ dst/', 'cp -r a b', 'cp -a a b', 'dd if=/dev/zero of=/mnt/x/file bs=1M count=100', 'tar -czf out.tgz dir', '7z a out.7z dir',
  'zip -r out.zip dir', 'unzip big.zip', 'fio --name=t --rw=read', 'diskspd -c1G t.dat', 'docker build -t app .', 'git clone https://example.com/r.git',
  'Copy-Item a b -Recurse', 'Compress-Archive -Path a -DestinationPath b.zip', 'Expand-Archive b.zip c',
]

const QUICK = [
  'ls -la', 'git status', 'git add -A', 'git commit -m "build and test notes"', 'cat Makefile', 'echo make', 'grep -rn "cargo build" docs', 'cargo fmt', 'cargo check',
  'pytest tests/test_one.py', 'pytest -k parser', 'pytest tests/test_one.py::test_a', 'npm install', 'npm run lint', 'cp a b', 'cat a.tar', 'git log --oneline', 'node script.js',
]

const rules = compileRules([])
const none = { resources: [] as string[], wantsDisk: false }
const needs = (command: string, builds = false) => classify(command, rules, { builds })

test('classify: every heavy command needs some resource', () => {
  for (const command of HEAVY) {
    const c = needs(command)
    expect(c.resources.length > 0 || c.wantsDisk, command).toBe(true)
  }
})

test('classify: ordinary and quick commands need nothing (builds off)', () => {
  for (const command of [...ORDINARY, ...QUICK]) {
    const c = needs(command)
    expect({ resources: c.resources, wantsDisk: c.wantsDisk }, command).toEqual(none)
  }
})

test('classify: builds and full test suites need the cpu and a disk when lockBuilds is on, nothing when off', () => {
  for (const command of BUILDS) {
    const on = needs(command, true)
    expect(on.resources, command).toEqual(['cpu'])
    expect(on.wantsDisk, command).toBe(true)
    const off = needs(command, false)
    expect({ resources: off.resources, wantsDisk: off.wantsDisk }, command).toEqual(none)
  }
})

test('classify: quick commands stay quick with builds on', () => {
  for (const command of QUICK) {
    const c = needs(command, true)
    expect({ resources: c.resources, wantsDisk: c.wantsDisk }, command).toEqual(none)
  }
})

test('classify: disk-heavy jobs need a disk and no other resource', () => {
  for (const command of DISK_JOBS) {
    const c = needs(command)
    expect(c.wantsDisk, command).toBe(true)
    expect(c.resources, command).toEqual([])
  }
})

test('classify: the resource sets of the main kinds', () => {
  expect(needs('cargo bench').resources).toEqual(['cpu'])
  expect(needs('python train.py').resources).toEqual(['gpu', 'ram', 'vram'])
  expect(needs('vllm serve m').resources).toEqual(['gpu', 'ram', 'vram'])
  expect(needs('stress-ng --cpu 4').resources).toEqual(['cpu', 'ram'])
  expect(needs('k6 run load.js').resources).toEqual(['cpu'])
  expect(needs('emulator -avd Pixel_8').resources).toEqual(['cpu', 'device', 'ram'])
  expect(needs('esptool.py --port COM3 flash_id').resources).toEqual(['device'])
  expect(needs('nvidia-smi -pl 200').resources).toEqual(['gpu'])
})

test('classify: a command that needs several kinds needs their union', () => {
  const c = needs('cd x && cargo bench && python train.py && rsync -a a b')
  expect(c.resources).toEqual(['cpu', 'gpu', 'ram', 'vram'])
  expect(c.wantsDisk).toBe(true)
})

test('classify: executed text counts, quoted prose does not', () => {
  expect(needs('bash -c "cargo bench"').resources).toEqual(['cpu'])
  expect(needs('echo "cargo bench"').resources).toEqual([])
  expect(needs('git commit -m "run robocopy and make"', true)).toMatchObject(none)
})

test('classify: user rules run before the built-in table, add resources, and an empty list exempts', () => {
  const user = parseUserRules('[{"pattern":"\\\\bmyjob\\\\b","resources":["gpu","disk"],"label":"my job"},{"pattern":"^make docs$","resources":[]}]')
  expect(user.invalid).toEqual([])
  const mine = compileRules(user.rules)
  const c = classify('myjob --fast', mine, { builds: true })
  expect(c.resources).toEqual(['gpu'])
  expect(c.wantsDisk).toBe(true)
  expect(c.labels).toContain('my job')
  expect(classify('make docs', mine, { builds: true }).isExempt).toBe(true)
  expect(classify('make docs', mine, { builds: true }).resources).toEqual([])
  expect(classify('make all', mine, { builds: true }).wantsDisk).toBe(true)
})

test('classify: invalid user rules are listed and skipped', () => {
  expect(parseUserRules('not json').invalid.length).toBe(1)
  expect(parseUserRules('{"a":1}').invalid.length).toBe(1)
  const r = parseUserRules('[{"pattern":"(","resources":["cpu"]},{"pattern":"x","resources":["tape"]},{"pattern":"ok","resources":["cpu"]}]')
  expect(r.invalid.length).toBe(2)
  expect(r.rules.length).toBe(1)
  expect(parseUserRules('').rules).toEqual([])
})

// ---- disks --------------------------------------------------------------------------------------------------------

const WIN_DISKS: Disk[] = [
  { id: 'disk-0', label: 'C: (SSD, Example SSD)', letters: ['C'], mounts: [], media: 'SSD' },
  { id: 'disk-1', label: 'D: E: (HDD, Example HDD)', letters: ['D', 'E'], mounts: [], media: 'HDD' },
]
const NIX_DISKS: Disk[] = [
  { id: 'disk-sda', label: '/ /home (SSD, sda)', letters: [], mounts: ['/', '/home'], media: 'SSD' },
  { id: 'disk-sdb', label: '/mnt/data (HDD, sdb)', letters: [], mounts: ['/mnt/data'], media: 'HDD' },
]

test('disks: Windows PowerShell JSON puts two drive letters of one physical disk under one lock, with media', () => {
  const json = JSON.stringify([
    { number: 0, name: 'Example SSD', media: 'SSD', bus: 'NVMe', letters: ['C'] },
    { number: 1, name: 'Example HDD', media: 'HDD', bus: 'SATA', letters: ['D', 'E'] },
    { number: 2, name: 'Empty', media: 'HDD', bus: 'USB', letters: [] },
  ])
  const disks = parseWindowsDisks(json) as Disk[]
  expect(disks.map(d => d.id)).toEqual(['disk-0', 'disk-1'])
  expect(disks[1]).toMatchObject({ letters: ['D', 'E'], media: 'HDD', label: 'D: E: (HDD, Example HDD)' })
  expect(disks[0]).toMatchObject({ media: 'SSD', label: 'C: (SSD, Example SSD)' })
})

test('disks: a single disk comes as a bare object, letters as a string, media as a number', () => {
  const disks = parseWindowsDisks(JSON.stringify({ number: 3, name: 'X', media: 4, bus: 'SATA', letters: 'f' })) as Disk[]
  expect(disks).toHaveLength(1)
  expect(disks[0]).toMatchObject({ id: 'disk-3', letters: ['F'], media: 'SSD' })
})

test('disks: unusable Windows output is a failure, not a guess', () => {
  expect(parseWindowsDisks('')).toBeNull()
  expect(parseWindowsDisks('Get-PhysicalDisk : access denied')).toBeNull()
  expect(parseWindowsDisks('[]')).toBeNull()
  expect(parseWindowsDisks('[{"name":"no number"}]')).toBeNull()
})

test('disks: lsblk JSON gives each whole disk the mounts of its partitions and stacked volumes, rotational as HDD', () => {
  const json = JSON.stringify({ blockdevices: [
    { name: 'sda', type: 'disk', rota: false, mountpoints: [null], children: [
      { name: 'sda1', type: 'part', rota: false, mountpoints: ['/boot/efi'] },
      { name: 'sda2', type: 'part', rota: false, mountpoints: [null], children: [{ name: 'vg-root', type: 'lvm', rota: false, mountpoints: ['/'] }] },
    ] },
    { name: 'sdb', type: 'disk', rota: true, mountpoints: [null], children: [{ name: 'sdb1', type: 'part', rota: true, mountpoint: '/mnt/data' }] },
    { name: 'sdc', type: 'disk', rota: '1', mountpoints: [null] },
    { name: 'loop0', type: 'loop', rota: false, mountpoints: ['/snap/core'] },
  ] })
  const disks = parseLsblk(json) as Disk[]
  expect(disks.map(d => d.id)).toEqual(['disk-sda', 'disk-sdb'])
  expect(disks[0]).toMatchObject({ mounts: ['/boot/efi', '/'], media: 'SSD' })
  expect(disks[1]).toMatchObject({ mounts: ['/mnt/data'], media: 'HDD', label: '/mnt/data (HDD, sdb)' })
  expect(DETECT_LSBLK[0]).toBe('lsblk')
})

test('disks: unusable lsblk output is a failure; the fallback is one lock for every path', () => {
  expect(parseLsblk('lsblk: command not found')).toBeNull()
  expect(parseLsblk('{"blockdevices":[]}')).toBeNull()
  expect(diskOfPath('C:\\anything', [FALLBACK_DISK], true)).toBe('disk')
  expect(diskOfPath('/anything', [FALLBACK_DISK], false)).toBe('disk')
  expect(resolveDisks('rsync /a /b', '/x', [FALLBACK_DISK], false)).toEqual(['disk'])
})

test('disks: a path resolves to the disk of its drive letter, or of its longest mount point', () => {
  expect(diskOfPath('D:\\data\\x', WIN_DISKS, true)).toBe('disk-1')
  expect(diskOfPath('e:/y', WIN_DISKS, true)).toBe('disk-1')
  expect(diskOfPath('C:/Users/me', WIN_DISKS, true)).toBe('disk-0')
  expect(diskOfPath('/d/data', WIN_DISKS, true)).toBe('disk-1')
  expect(diskOfPath('Z:/none', WIN_DISKS, true)).toBe('disk-Z')
  expect(diskOfPath('/mnt/data/set/a', NIX_DISKS, false)).toBe('disk-sdb')
  expect(diskOfPath('/mnt/database', NIX_DISKS, false)).toBe('disk-sda')
  expect(diskOfPath('/home/me/x', NIX_DISKS, false)).toBe('disk-sda')
})

test('disks: the disks of a command come from the absolute paths in it, else from the working directory', () => {
  expect(extractPaths('robocopy "C:\\src" D:\\dst /E', true)).toEqual(['C:\\src', 'D:\\dst'])
  expect(resolveDisks('robocopy C:\\src D:\\dst /E', 'C:/Projects/app', WIN_DISKS, true)).toEqual(['disk-0', 'disk-1'])
  expect(resolveDisks('robocopy D:\\src D:\\dst /E', 'C:/Projects/app', WIN_DISKS, true)).toEqual(['disk-1'])
  expect(resolveDisks('xcopy /s src dst', 'D:/work', WIN_DISKS, true)).toEqual(['disk-1'])
  expect(resolveDisks('cp -r a b', '/mnt/data/work', NIX_DISKS, false)).toEqual(['disk-sdb'])
  expect(resolveDisks('rsync -a /mnt/data/a /home/me/b', '/', NIX_DISKS, false)).toEqual(['disk-sda', 'disk-sdb'])
  expect(resolveDisks('cp -r a b', 'Z:/nowhere', WIN_DISKS, true)).toEqual(['disk-Z'])
})

test('resources: ids and aliases resolve to lock ids, in canonical order, and unknown names are reported', () => {
  const r = (t: string[]) => resolveResources(t, WIN_DISKS, 'C:/Projects/app', true)
  expect(r(['gpu', 'cpu', 'GPU'])).toEqual({ ids: ['cpu', 'gpu'], unknown: [] })
  expect(r(['disk:D:', 'disk-0'])).toEqual({ ids: ['disk-0', 'disk-1'], unknown: [] })
  expect(r(['disk:e'])).toEqual({ ids: ['disk-1'], unknown: [] })
  expect(r(['disk'])).toEqual({ ids: ['disk-0'], unknown: [] })
  expect(r(['disks']).ids).toEqual(['disk-0', 'disk-1'])
  expect(r(['all']).ids).toEqual(['cpu', 'device', 'disk-0', 'disk-1', 'gpu', 'ram', 'vram'])
  expect(r(['tape', 'cpu'])).toEqual({ ids: ['cpu'], unknown: ['tape'] })
  expect(resolveResources(['disk:/mnt/data'], NIX_DISKS, '/', false).ids).toEqual(['disk-sdb'])
  expect(sortIds(['b', 'a', 'b'])).toEqual(['a', 'b'])
})

test('resources: the 0.1.x hardware label maps to resources', () => {
  expect(legacyResources('GPU').sort()).toEqual(['gpu', 'vram'])
  expect(legacyResources('Android emulator').sort()).toEqual(['cpu', 'device', 'ram'])
  expect(legacyResources('flashing the board')).toEqual(['device'])
  expect(legacyResources('benchmarks')).toEqual(['cpu'])
  expect(legacyResources('something else').sort()).toEqual(['cpu', 'device', 'gpu', 'ram', 'vram'])
})

// ---- readings and the advisory check -----------------------------------------------------------------------------

const TH = { minFreeRamPercent: 10, minFreeVramMiB: 1024, maxCpuPercent: 90 }

test('readings: Windows JSON, /proc files and nvidia-smi output parse; garbage gives nothing', () => {
  expect(parseWindowsReadings('{"ramFreeKb":4000000,"ramTotalKb":16000000,"cpu":37.5}')).toEqual({ ramFreePercent: 25, cpuPercent: 37.5 })
  expect(parseWindowsReadings('oops')).toEqual({})
  const r = parseProc('MemTotal:       16000000 kB\nMemAvailable:    1600000 kB\n', '4.00 3.00 2.00 1/100 999\n', 8)
  expect(Math.round(r.ramFreePercent ?? 0)).toBe(10)
  expect(Math.round(r.cpuPercent ?? 0)).toBe(50)
  expect(parseProc('', '', 0)).toEqual({})
  expect(parseNvidiaSmi('8192 MiB, 3 %\n512 MiB, 97 %\n')).toEqual({ vramFreeMiB: 512, gpuPercent: 97 })
  expect(parseNvidiaSmi('NVIDIA-SMI has failed')).toEqual({})
})

test('load check: notes appear only for the resources a job needs, and only past the thresholds', () => {
  const busy = { ramFreePercent: 6, cpuPercent: 97, vramFreeMiB: 300 }
  expect(loadWarnings(busy, ['cpu'], TH)).toEqual(['CPU is 97% busy (above 90%)'])
  expect(loadWarnings(busy, ['ram'], TH)).toEqual(['RAM is 6% free (below 10%)'])
  expect(loadWarnings(busy, ['gpu', 'vram', 'ram'], TH)).toEqual(['RAM is 6% free (below 10%)', 'GPU memory has 300 MiB free (below 1024 MiB)'])
  expect(loadWarnings(busy, ['device'], TH)).toEqual([])
  expect(loadWarnings({ ramFreePercent: 50, cpuPercent: 20, vramFreeMiB: 8000 }, ['cpu', 'ram', 'gpu', 'vram'], TH)).toEqual([])
  expect(loadWarnings({}, ['cpu', 'ram', 'gpu'], TH)).toEqual([])
})
