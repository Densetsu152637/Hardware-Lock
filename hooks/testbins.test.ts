import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { amountsAt } from './demand'
import { MUTEX, bashLater, holdAs, rig, shell, waiterFile, SID } from './harness'
import { classify, compileRules } from './resources'

const rules = compileRules([])
const needs = (command: string) => classify(command, rules, { builds: true })
const BIN = 'target/debug/deps/render_test-0123456789abcdef'
const GPU = 'target/release/deps/gpu_render-0123456789abcdef.exe'

test('test binaries: a program Cargo built is a test run, however it is started', () => {
  const rows = [
    `${BIN} --ignored --test-threads=1 --nocapture`,
    `./${BIN}.exe`,
    `timeout 600 ${BIN}`,
    `timeout -k 5 600s ${BIN}`,
    `RUST_LOG=debug ${BIN}`,
    `for i in 1 2 3; do timeout 60 ${BIN} --ignored; done`,
    'D:\\t\\x86_64-pc-windows-msvc\\debug\\deps\\render_test-0123456789abcdef.exe --ignored',
    '& "D:\\my build\\debug\\deps\\render_test-0123456789abcdef.exe"',
    'cd target/debug/deps && ./render_test-0123456789abcdef',
    'for t in target/debug/deps/render_test-*; do "$t" --ignored; done',
    'B=$(ls target/debug/deps/render_test-* | head -1); timeout 90 "$B"',
    '$t = "target\\debug\\deps\\render_test-0123456789abcdef.exe"; & $t --ignored',
    `bash -c "${BIN} --ignored"`,
  ]
  for (const command of rows) {
    const c = needs(command)
    expect({ command, labels: c.labels, resources: c.resources, disk: c.wantsDisk }).toEqual({ command, labels: ['cargo test binary'], resources: ['cpu', 'ram'], disk: false })
  }
})

test('test binaries: listing, copying and deleting in that folder needs no lease', () => {
  const rows = [
    `ls target/debug/deps`,
    `ls -la ${BIN}`,
    `cp ${BIN} /tmp/x`,
    `rm -f target/debug/deps/render_test-*`,
    `${BIN} --list`,
    `echo ${BIN}`,
    `strings ${BIN} | grep panic`,
    'target/debug/myapp --serve',
  ]
  for (const command of rows) expect(needs(command).labels, command).toEqual([])
})

test('test binaries: --test-threads sets the cores', () => {
  const cpu = (command: string) => {
    const d = needs(command).demands[0]
    const j = d?.jobs?.ask.kind === 'given' ? d.jobs.ask.j : 16
    return d ? amountsAt(d, j, 16).cpu : undefined
  }
  expect(cpu(`${BIN} --test-threads=1`)).toBe(1)
  expect(cpu(`${BIN} --test-threads 4`)).toBe(4)
  expect(cpu(BIN)).toBe(16)
})

test('test binaries: the graphics card, by the test name, the arguments or HWLOCK_GPU, also for cargo test', () => {
  const card = (command: string) => needs(command).resources.includes('gpu') && needs(command).resources.includes('vram')
  for (const command of [GPU, `${BIN} cuda_kernels`, `HWLOCK_GPU=1 ${BIN}`, 'cargo test -p gpu-kernels', 'cargo test --features wgpu', '$env:HWLOCK_GPU="1"; cargo test']) expect(card(command), command).toBe(true)
  for (const command of [BIN, `HWLOCK_GPU=0 ${GPU}`, 'D:/gpu/target/debug/deps/parse-0123456789abcdef', 'cargo test', 'cargo build --features gpu', 'HWLOCK_GPU=0 cargo test gpu_math']) expect(card(command), command).toBe(false)
})

test('test runs: what is skipped, a folder, a redirect or --no-run names no card; quoted words and HWLOCK_GPU do', () => {
  const card = (command: string) => needs(command).resources.includes('gpu')
  const without = [
    'cargo test -- --skip gpu',
    'cargo test --workspace --exclude gpu-tests',
    'cargo test --manifest-path F:/gpu/Cargo.toml',
    'cargo test --target-dir D:/cuda/t',
    'cargo test > gpu.log',
    'cargo test --no-run --features cuda',
  ]
  for (const command of without) expect(card(command), command).toBe(false)
  const withCard = [
    'cargo test --features "cuda"',
    'cargo test "gpu_render"',
    'bash -c "HWLOCK_GPU=1 cargo test"',
    'HWLOCK_GPU=0 cargo test parse; cargo test gpu_math',
    'export HWLOCK_GPU=1; cargo test',
    'export A=1 HWLOCK_GPU=1; cargo test',
  ]
  for (const command of withCard) expect(card(command), command).toBe(true)
  expect(card('HWLOCK_GPU=1 pytest'), 'only cargo test and built test programs').toBe(false)
})

test('test binaries: refused and queued while another session holds the card', MUTEX, async ($, on: On) => {
  const ran = shell(on)
  const w = await rig($, on)
  holdAs(w, 'other', 1_000, {}, 'gpu')
  expect((await bashLater($, w, `${GPU} --ignored`)).deny).toContain('gpu')
  expect(ran.ran).toEqual([])
  expect(waiterFile(w, SID)).toBeDefined()
})
