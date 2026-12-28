import { expect, test } from 'claude-code/testing'

import { HOME_POSIX, bash, lock, rig, runCommand, shell } from './harness'
import type { World } from './harness'
import { LEASES, leaseAs, leasesOn, machineIs, v2Dir } from './leaserig'
import { parseExternalHolder, withoutExternal } from './external'

// External holders: a record in `v2/external/<id>.json` counts as a lease while its process runs, and goes with it.

const PID = 4242
const MIB = 12_400
const RECORD = { v: 1, id: 'imperium-4242', pid: PID, hardware: 'imperium runtime: qwen3-coder-30b resident', reason: 'model loaded', amounts: { vram: MIB }, acquiredAt: 0 }
const dirOf = (w: World): string => `${v2Dir(w)}/external`

/** Writes the record of an external holder; `over` replaces fields of RECORD. */
const holderAs = (w: World, over: Record<string, unknown> = {}, alive = true): string => {
  const rec = { ...RECORD, acquiredAt: w.clock.now(), ...over }
  const path = `${dirOf(w)}/${String(rec.id)}.json`
  for (const d of [w.root, v2Dir(w), dirOf(w)]) if (!w.dirs.has(d)) w.dirs.set(d, w.clock.now())
  w.files.set(path, JSON.stringify(rec))
  if (alive) w.pids.add(Number(rec.pid))
  return path
}

/** A 24 GiB GPU with the resident model's memory and 1.6 GiB of other use in use. */
const resident = async ($: Parameters<typeof rig>[0], on: Parameters<typeof rig>[1], opts = {}): Promise<World> => {
  shell(on)
  const w = await rig($, on, opts)
  machineIs(w, 16, 32_768, 2_048)
  w.answers.gpus = `0, 5 %, ${MIB + 1_600} MiB, 24576 MiB`
  return w
}

test('external: a resident model counts against vram, so an agent asking for vram again is refused and one asking for gpu compute only is admitted', LEASES, async ($, on) => {
  const w = await resident($, on)
  holderAs(w)
  const again = await lock($, { action: 'acquire', amounts: { gpu: 50, vram: 12_000 }, reason: 'agent on the resident model' })
  expect(again.acquired).toBe(false)
  expect(JSON.stringify(again)).toContain('imperium runtime: qwen3-coder-30b resident')
  const compute = await lock($, { action: 'acquire', amounts: { gpu: 50 }, reason: 'agent on the resident model' })
  expect(compute).toMatchObject({ acquired: true, granted: { gpu: 50 } })
})

test('external: the holder shows in the status with its label and amount, and the record is left alone', LEASES, async ($, on) => {
  const w = await resident($, on)
  const path = holderAs(w)
  const status = await lock($, { action: 'status' })
  const text = JSON.stringify(status)
  expect(text).toContain('imperium runtime: qwen3-coder-30b resident')
  expect(text).toContain(String(MIB))
  expect(w.files.has(path)).toBe(true)
})

test('external: a record whose process is gone is reclaimed by the next admission and no longer holds anything', LEASES, async ($, on) => {
  const w = await resident($, on)
  const path = holderAs(w, {}, false)
  expect(w.files.has(path)).toBe(true)
  expect((await lock($, { action: 'acquire', amounts: { gpu: 10 }, reason: 'after the crash' })).acquired).toBe(true)
  expect(w.files.has(path)).toBe(false)
  expect(JSON.stringify(await lock($, { action: 'status' }))).not.toContain('imperium runtime')
})

test('external: when the liveness check cannot run the holder stays, never reclaimed on doubt', LEASES, async ($, on) => {
  const w = await resident($, on)
  const path = holderAs(w, {}, false)
  w.pidCheckFails = true
  expect((await lock($, { action: 'acquire', amounts: { vram: 12_000 }, reason: 'x' })).acquired).toBe(false)
  expect(w.files.has(path)).toBe(true)
})

test('external: the liveness check on a posix machine is ps -p', LEASES, async ($, on) => {
  const w = await resident($, on, { home: HOME_POSIX })
  holderAs(w)
  await lock($, { action: 'status' })
  expect(w.ran.some(r => r === `ps -p ${PID} -o comm= -o etime=`)).toBe(true)
})

test('external: a live pid running another image is not the holder: its record is reclaimed', LEASES, async ($, on) => {
  const w = await resident($, on)
  const path = holderAs(w, { image: 'llama-server.exe' })
  w.pidImages.set(PID, 'chrome.exe')
  expect((await lock($, { action: 'acquire', amounts: { gpu: 10 }, reason: 'x' })).acquired).toBe(true)
  expect(w.files.has(path)).toBe(false)
})

test('external: an image given as a full Windows path is the process that tasklist names without one', LEASES, async ($, on) => {
  const w = await resident($, on)
  const path = holderAs(w, { image: 'C:\\models\\bin\\llama-server.exe' })
  w.pidImages.set(PID, 'llama-server.exe')
  expect((await lock($, { action: 'acquire', amounts: { gpu: 10 }, reason: 'x' })).acquired).toBe(true)
  expect(w.files.has(path)).toBe(true)
})

for (const [name, opts] of [['Windows', {}], ['posix', { home: HOME_POSIX }]] as const) {
  test(`external: the same image with another start time is a reused pid and is reclaimed (${name})`, LEASES, async ($, on) => {
    const w = await resident($, on, opts)
    const path = holderAs(w, { image: 'llama-server', procStartedAt: w.clock.now() - 3_600_000 })
    w.pidStarts.set(PID, w.clock.now() - 60_000)
    expect((await lock($, { action: 'acquire', amounts: { gpu: 10 }, reason: 'x' })).acquired).toBe(true)
    expect(w.files.has(path)).toBe(false)
  })

  test(`external: the same image and start time keeps the holder (${name})`, LEASES, async ($, on) => {
    const w = await resident($, on, opts)
    const path = holderAs(w, { image: 'llama-server', procStartedAt: w.clock.now() - 3_600_000 })
    w.pidStarts.set(PID, w.clock.now() - 3_600_000)
    expect(JSON.stringify(await lock($, { action: 'status' }))).toContain('imperium runtime')
    expect(w.files.has(path)).toBe(true)
  })
}

const startReads = (w: World): number => w.ran.filter(r => r.includes('StartTime')).length

test('external: a verified start time is not read again for ten minutes, and is read again after', LEASES, async ($, on) => {
  const w = await resident($, on)
  holderAs(w, { image: 'llama-server', procStartedAt: w.clock.now() - 3_600_000 })
  w.pidStarts.set(PID, w.clock.now() - 3_600_000)
  await lock($, { action: 'status' })
  await lock($, { action: 'status' })
  expect(startReads(w)).toBe(1)
  await w.clock.advance(11 * 60_000)
  await lock($, { action: 'status' })
  expect(startReads(w)).toBe(2)
})

test('external: a start time that cannot be read is not retried at every scan, and the image alone keeps the holder', LEASES, async ($, on) => {
  const w = await resident($, on)
  const path = holderAs(w, { image: 'llama-server', procStartedAt: w.clock.now() - 3_600_000 })
  await lock($, { action: 'status' })
  await lock($, { action: 'status' })
  await lock($, { action: 'status' })
  expect(startReads(w)).toBe(1)
  expect(w.files.has(path)).toBe(true)
})

test('external: a start time off by more than ten seconds is a reused pid; one within ten seconds is not', LEASES, async ($, on) => {
  const w = await resident($, on)
  const started = w.clock.now() - 3_600_000
  w.pidStarts.set(PID, started)
  const path = holderAs(w, { image: 'llama-server', procStartedAt: started + 9_000 })
  await lock($, { action: 'status' })
  expect(w.files.has(path)).toBe(true)
  holderAs(w, { image: 'llama-server', procStartedAt: started + 11_000 })
  expect((await lock($, { action: 'acquire', amounts: { gpu: 10 }, reason: 'x' })).acquired).toBe(true)
  expect(w.files.has(path)).toBe(false)
})

/** One npm build with a link-like spike, measured with a resident model's memory (`resident` MiB) under it. */
async function spikyRun($: Parameters<typeof lock>[0], w: World, resident: number): Promise<number> {
  const used = (extra: number): void => machineIs(w, 16, 32_768, 2_048 + resident + extra)
  const started = bash($, 'npm run build', 'Bash', { run_in_background: true })
  await w.clock.advance(3_000)
  await started
  const granted = Number(leasesOn(w).find(l => l.lease.kind !== 'external')?.lease.amounts.ram)
  used(512)
  await w.clock.advance(150_000)
  used(4_096)
  await w.clock.advance(17_000)
  used(512)
  await w.clock.advance(133_000)
  used(0)
  await lock($, { action: 'release' })
  await w.clock.advance(20_000)
  return granted
}

test('external: a resident model that declares ram does not stop RAM peak learning', { ...LEASES, timeoutMs: 40_000 }, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048 + 3_000)
  holderAs(w, { amounts: { ram: 3_000 } })
  const grants = []
  for (let i = 0; i < 4; i++) grants.push(await spikyRun($, w, 3_000))
  expect(grants.slice(0, 3)).toEqual([2_048, 2_048, 2_048])
  expect(grants[3]).toBe(Math.ceil(2_048 * 2 * 1.2))
})

test('external: records that are not valid are ignored and never deleted', LEASES, async ($, on) => {
  const w = await resident($, on)
  const bad = [
    holderAs(w, { id: 'imperium-1', pid: 1, amounts: { vram: -5 } }),
    holderAs(w, { id: 'imperium-2', pid: 2, amounts: { 'Bad Id': 5 } }),
    holderAs(w, { id: 'imperium-3', pid: 0 }),
    holderAs(w, { id: 'imperium-4', pid: 4, v: 2 }),
  ]
  w.files.set(`${dirOf(w)}/mismatch.json`, JSON.stringify({ ...RECORD, id: 'someone-else' }))
  w.files.set(`${dirOf(w)}/garbage.json`, 'not json')
  w.answers.gpus = '0, 5 %, 1000 MiB, 24576 MiB'
  expect((await lock($, { action: 'acquire', amounts: { vram: 20_000 }, reason: 'whole card' })).acquired).toBe(true)
  for (const p of bad) expect(w.files.has(p)).toBe(true)
})

test('external: /hwlock break clears an external holder\'s record', LEASES, async ($, on) => {
  const w = await resident($, on)
  const path = holderAs(w)
  leaseAs(w, 'other', { cpu: 1 })
  const out = await runCommand($, 'hwlock', 'break vram')
  expect(out).toContain('vram')
  expect(w.files.has(path)).toBe(false)
})

test('external: a builds guard still admits cpu work beside the holder', LEASES, async ($, on) => {
  const w = await resident($, on)
  holderAs(w)
  expect((await bash($, 'cargo build -j 4')).deny).toBeUndefined()
})

test('parseExternalHolder: reads a valid record and refuses what could forge more than a holding', () => {
  const ok = JSON.stringify(RECORD)
  expect(parseExternalHolder(ok, 'imperium-4242')).toMatchObject({ pid: PID, amounts: { vram: MIB } })
  expect(parseExternalHolder(ok, 'imperium-9')).toBeNull()
  expect(parseExternalHolder(JSON.stringify({ ...RECORD, image: 'llama-server.exe', procStartedAt: 5 }), 'imperium-4242')).toMatchObject({ image: 'llama-server.exe', procStartedAt: 5 })
  expect(parseExternalHolder(JSON.stringify({ ...RECORD, amounts: {} }), 'imperium-4242')).toBeNull()
  expect(parseExternalHolder(JSON.stringify({ ...RECORD, amounts: { vram: 1e12 } }), 'imperium-4242')).toBeNull()
  expect(parseExternalHolder(JSON.stringify({ ...RECORD, pid: 1.5 }), 'imperium-4242')).toBeNull()
  expect(parseExternalHolder(JSON.stringify({ ...RECORD, exclusive: ['vram'] }), 'imperium-4242')).not.toHaveProperty('exclusive')
  expect(parseExternalHolder(`${ok}${' '.repeat(5_000)}`, 'imperium-4242')).toBeNull()
  expect(parseExternalHolder('[]', 'imperium-4242')).toBeNull()
})

test('withoutExternal: takes the external grants out of the readings, never below 0', () => {
  const d = { mem: { vram: { used: 14_000, total: 24_576 }, ram: { used: 500, total: 32_768 } }, load: { gpu: 10 } }
  expect(withoutExternal(d, { vram: MIB, ram: 900 })).toEqual({ mem: { vram: { used: 1_600, total: 24_576 }, ram: { used: 0, total: 32_768 } }, load: { gpu: 10 } })
})
