import { expect, test } from 'claude-code/testing'

import { clock } from './logic'
import { MIN, NOW, bash, freeLock, holdAs, lock, rig, shell } from './harness'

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
  'docker build -t app .',
  'vitest run',
  'CUDA_VISIBLE_DEVICES=0 pip install vllm',
  'FOO=1 cat vllm.md',
  'echo vllm serve',
  'python -m pip install esptool',
]

test('enforce: heavy commands are denied with instructions while the session does not hold the lock', async ($, on) => {
  const seen = shell(on)
  await rig($, on)
  for (const command of HEAVY) {
    const done = await bash($, command)
    expect(done.deny, command).toContain('hardware_lock')
    expect(done.deny, command).toContain('acquire')
  }
  expect(seen.ran).toEqual([])
})

test('enforce: PowerShell is checked as Bash is', async ($, on) => {
  const seen = shell(on)
  await rig($, on)
  expect((await bash($, 'cargo bench', 'PowerShell')).deny).toContain('hardware_lock')
  expect(seen.ran).toEqual([])
})

test('enforce: ordinary commands pass untouched', async ($, on) => {
  const seen = shell(on)
  await rig($, on)
  for (const command of ORDINARY) expect((await bash($, command)).deny, command).toBeUndefined()
  expect(seen.ran).toEqual(ORDINARY)
})

test('enforce: with the lock this session may run a heavy command', async ($, on) => {
  const seen = shell(on)
  await rig($, on)
  await lock($, { action: 'acquire', hardware: 'GPU', reason: 'train' })
  const done = await bash($, 'python train.py')
  expect(done.deny).toBeUndefined()
  expect(seen.ran).toEqual(['python train.py'])
})

test('enforce: a lock held by another session does not let this one through', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 1_000)
  const deny = (await bash($, 'cargo bench')).deny as string
  expect(deny).toContain('hardware_lock')
  expect(deny).toContain(`held by session other for GPU until about ${clock(NOW + 20 * MIN)}`)
  freeLock(w)
  expect(((await bash($, 'cargo bench')).deny as string)).not.toContain('held by')
})

test('enforce: after release the next heavy command is denied again', async ($, on) => {
  shell(on)
  await rig($, on)
  await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })
  await lock($, { action: 'release' })
  expect((await bash($, 'cargo bench')).deny).toContain('hardware_lock')
})

test('enforce: a subagent of the session counts as the session', async ($, on) => {
  shell(on)
  await rig($, on)
  await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })
  const done = (await $.tool.call({ tool: 'Bash', command: 'cargo bench', agentId: 'a1' } as never)) as { deny?: string }
  expect(done.deny).toBeUndefined()
})

test('enforce off: nothing is checked, the tool still works', { options: { enforce: 'off' } }, async ($, on) => {
  const seen = shell(on)
  await rig($, on)
  expect((await bash($, 'cargo bench')).deny).toBeUndefined()
  expect(seen.ran).toEqual(['cargo bench'])
  expect((await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })).acquired).toBe(true)
})

test('enforce warn: the heavy command runs, with a reminder attached', { options: { enforce: 'warn' } }, async ($, on) => {
  const seen = shell(on)
  await rig($, on)
  const done = await bash($, 'cargo bench')
  expect(done.deny).toBeUndefined()
  expect(seen.ran).toEqual(['cargo bench'])
  expect(JSON.stringify(done.context)).toContain('hardware lock')
})

test('enforce warn: no reminder with the lock, none for an ordinary command', { options: { enforce: 'warn' } }, async ($, on) => {
  shell(on)
  await rig($, on)
  expect((await bash($, 'npm test')).context).toBeUndefined()
  await lock($, { action: 'acquire', hardware: 'GPU', reason: 'x' })
  expect((await bash($, 'cargo bench')).context).toBeUndefined()
})

test('heavyPatterns: a value replaces the built-in set; lines and semicolons both separate', { options: { heavyPatterns: 'make\\s+perf\n\\bmy-rig\\b; render-farm' } }, async ($, on) => {
  shell(on)
  await rig($, on)
  for (const command of ['make perf', 'my-rig --go', 'render-farm submit']) expect((await bash($, command)).deny, command).toContain('hardware_lock')
  expect((await bash($, 'cargo bench')).deny).toBeUndefined()
})

test('heavyPatterns: an invalid regex is ignored, the rest still apply', { options: { heavyPatterns: '(unclosed; hot-loop' } }, async ($, on) => {
  const w = (shell(on), await rig($, on))
  expect((await bash($, 'hot-loop now')).deny).toContain('hardware_lock')
  expect(w.toasts.some(t => t.includes('invalid'))).toBe(true)
})

test('enforce: a holder past its expected end is named as such, not with a past until-about time', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 1_000, { expectedEndAt: NOW - 5 * MIN })
  const deny = (await bash($, 'cargo bench')).deny as string
  expect(deny).toContain('held by session other for GPU, past its expected end (')
  expect(deny).toContain('and still alive')
  expect(deny).not.toContain('until about')
})
