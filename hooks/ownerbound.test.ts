import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { HOME_WIN, bash, bashLater, lock, rig, runCommand, shell } from './harness'
import type { Options, World } from './harness'
import { LEASES, leaseAs, leasesOn, machineIs, v2Dir } from './leaserig'
import { boundCargo } from './adjust'
import { classify, compileRules } from './rules'
import { lowered } from './lowpriority'

// The owner's reserve against what a command really runs: a build is held to it where that only lowers its count, and
// every other command is booked with all it uses and runs alone. 24 cores, 64 GiB, fake input under the fake clock.

const ALLOW = () => 'allow' as const
const decides = (on: On, decision: (command: string) => 'allow' | 'ask'): void => {
  on('tool.check', (_$, e) => ({ decision: decision(String((e.input as { command?: string }).command)) }) as never)
}
const inputWas = (w: World, idleMs: number): void => {
  machineIs(w, 24, 65_536, 2_048)
  w.answers.readings = JSON.stringify({ ...JSON.parse(w.answers.readings ?? '{}'), idleMs })
}
const active = async ($: Engine, on: On, opts: Options = {}, decision: (command: string) => 'allow' | 'ask' = ALLOW) => {
  decides(on, decision)
  const seen = shell(on)
  const w = await rig($, on, opts)
  inputWas(w, 0)
  return { w, seen }
}
/** Runs a command in the background, whose lease stays, and gives what it was granted. */
const granted = async ($: Engine, w: World, command: string, tool = 'Bash'): Promise<Record<string, number>> => {
  await bash($, command, tool, { run_in_background: true })
  const lease = leasesOn(w).find(x => x.lease.sessionId === 'sess-me')?.lease
  return { cpu: lease?.amounts.cpu, ram: lease?.amounts.ram }
}
const JOBS_20 = '[ "${CARGO_BUILD_JOBS:-0}" -ge 1 ] 2>/dev/null && [ "$CARGO_BUILD_JOBS" -le 20 ] || export CARGO_BUILD_JOBS=20; '
const THREADS_20 = 'export RUST_TEST_THREADS="${RUST_TEST_THREADS:-20}"; '

for (const [command, ram] of [['dotnet build', 13_312], ['pytest -n auto', 1_024], ['cargo build -j 24', 19_456], ['make -j24', 12_800], ['cargo build && cargo test -j 24', 19_456]] as const) {
  test(`a command the reserve cannot hold is booked with all it runs: ${command}; no 4-core job is added when the owner leaves`, LEASES, async ($, on) => {
    const { w, seen } = await active($, on)
    expect(await granted($, w, command)).toEqual({ cpu: 24, ram })
    expect(seen.ran).toEqual([lowered(command, 'Bash')])
    inputWas(w, 60 * 60_000)
    await w.clock.advance(11_000)
    const p = lock($, { action: 'acquire', amounts: { cpu: 4 }, reason: 'x', agentId: 'a1' })
    await w.clock.advance(7_000)
    expect((await p).acquired).toBe(false)
  })
}

test('a command that uses every core waits for the others and then runs alone, whatever the owner\'s own programs use of the reserve', LEASES, async ($, on) => {
  const { w, seen } = await active($, on)
  const other = leaseAs(w, 'other', { cpu: 2 })
  expect((await bashLater($, w, 'dotnet build')).deny).toContain('owner active, 4 cores')
  for (const k of [...w.files.keys(), ...w.dirs.keys()]) if (k.includes(other)) { w.files.delete(k); w.dirs.delete(k) }
  // 4 of 24 cores busy outside.
  w.answers.readings = JSON.stringify({ ...JSON.parse(w.answers.readings ?? '{}'), cpu: 100 * 4 / 24 })
  await w.clock.advance(60_000)
  await bash($, 'dotnet build')
  expect(seen.ran).toEqual([lowered('dotnet build', 'Bash')])
})

test('a line of cargo builds is held to the reserve in every part, and booked so', LEASES, async ($, on) => {
  const { w, seen } = await active($, on)
  expect(await granted($, w, 'cargo build && cargo test')).toEqual({ cpu: 20, ram: 16_384 })
  expect(seen.ran).toEqual([lowered(`${THREADS_20}${JOBS_20}cargo build && cargo test`, 'Bash')])
})

test('a command that must run as written is booked with every core it uses', LEASES, async ($, on) => {
  const { w, seen } = await active($, on, {}, c => (c.startsWith('cargo') ? 'allow' : 'ask'))
  expect(await granted($, w, 'cargo build')).toEqual({ cpu: 24, ram: 19_456 })
  expect(seen.ran).toEqual(['cargo build'])
})

const CONFIG = `${HOME_WIN.replace(/\\/g, '/')}/.cargo/config.toml`
for (const tool of ['Bash', 'PowerShell'] as const) {
  test(`${tool}: a job count at or below the cores left stays, from the environment`, LEASES, async ($, on) => {
    const { w, seen } = await active($, on, { env: { CARGO_BUILD_JOBS: '4' } })
    expect((await granted($, w, 'cargo build', tool)).cpu).toBe(4)
    expect(seen.ran).toEqual([lowered('cargo build', tool)])
  })
  test(`${tool}: a job count at or below the cores left stays, from Cargo's configuration`, LEASES, async ($, on) => {
    const { w, seen } = await active($, on)
    w.files.set(CONFIG, '[net]\nretry = 2\n\n[build]\n# jobs = 30\njobs = 4\n')
    expect((await granted($, w, 'cargo build', tool)).cpu).toBe(4)
    expect(seen.ran).toEqual([lowered('cargo build', tool)])
  })
  test(`${tool}: a configured count above the cores left is lowered`, LEASES, async ($, on) => {
    const { w, seen } = await active($, on)
    w.files.set(CONFIG, 'build.jobs = 22\n')
    expect((await granted($, w, 'cargo build', tool)).cpu).toBe(20)
    expect(seen.ran[0]).toContain('CARGO_BUILD_JOBS')
  })
}

for (const [name, text, cpu] of [
  ['[build] on the first line', '[build]\njobs = 4\n', 4],
  ['[build] on the first line, CRLF', '[build]\r\njobs = 4 # few\r\n', 4],
  ['an apostrophe in a comment after the value', '[build]\njobs = 4 # don\'t raise\n', 4],
  ['an inline table', 'build = { jobs = 4 }\n', 4],
  ['all cores by name', '[build]\njobs = "default"\n', 20],
  // Not read: left as written, and booked with every core.
  ['a line of an array before it', '[build]\nrustflags = [\n["-C"],\n]\njobs = 4\n', 24],
  ['a number form it does not know', '[build]\njobs = 1_0\n', 24],
  ['a quoted key', '[build]\n"jobs" = 4\n', 24],
  ['an included file', 'include = ["other.toml"]\n', 24],
] as const) {
  test(`Cargo's configuration never has its count raised: ${name}`, LEASES, async ($, on) => {
    const { w, seen } = await active($, on)
    w.files.set(CONFIG, text)
    expect((await granted($, w, 'cargo build')).cpu).toBe(cpu)
    expect(seen.ran[0]?.includes('CARGO_BUILD_JOBS')).toBe(cpu === 20)
  })
}

test('a tool lease for more cores than are left holds them all, so nothing is added beside the job in it when the owner leaves', LEASES, async ($, on) => {
  const { w } = await active($, on)
  const got = await lock($, { action: 'acquire', amounts: { cpu: 24 }, resources: ['cpu', 'ram', 'disk'], reason: 'x' })
  expect((got.granted as Record<string, number>).cpu).toBe(24)
  expect(got.note).toContain('-j 20')
  expect((await bash($, 'dotnet build')).context?.join() ?? '').not.toContain('its lease holds')
  inputWas(w, 60 * 60_000)
  await w.clock.advance(11_000)
  const p = lock($, { action: 'acquire', amounts: { cpu: 4 }, reason: 'x', agentId: 'a1' })
  await w.clock.advance(7_000)
  expect((await p).acquired).toBe(false)
})

test('a command that uses more cores than the tool lease it runs in says so', LEASES, async ($, on) => {
  await active($, on)
  await lock($, { action: 'acquire', amounts: { cpu: 20 }, resources: ['cpu', 'ram', 'disk'], reason: 'x' })
  expect((await bash($, 'dotnet build')).context?.join()).toContain('can use 24 cores and its lease holds 20')
  expect((await bash($, 'cargo build')).context?.join() ?? '').not.toContain('its lease holds')
})

test('what the limit would not reach is left as written; the variables in front never raise a count the shell has', () => {
  const bound = (command: string, known = {}) => boundCargo(command, classify(command, compileRules([]), { builds: true, shell: 'Bash' }).demands, 20, 'Bash', known)
  for (const c of ['cargo build && cargo build -j 24', 'cargo --config build.jobs=24 build', 'cargo build && cargo test -- --test-threads 24', 'cargo build && make', "cargo build 'x"]) expect(bound(c)).toBeNull()
  expect(bound('cargo build')?.text).toBe(`${JOBS_20}cargo build`)
  expect(bound('cargo test', { jobs: 4, threads: 2 })).toMatchObject({ text: null, demands: [{ jobs: { ask: { kind: 'given', j: 4 }, testThreads: 2 } }] })
})

for (const lowPriority of ['off', 'on'] as const) {
  test(`lowPriority ${lowPriority}: where the engine would ask, the build is held to the reserve all the same and the question shows only that`, { options: { lockModel: 'leases', lowPriority } }, async ($, on) => {
    const put: string[] = []
    // The lock's own questions carry no call id; the call's own check is the one a person would see.
    on('tool.check', (_$, e) => {
      if (e.tool_use_id === undefined) return { decision: 'ask' } as never
      put.push(String((e.input as { command?: string }).command))
      return { decision: 'allow' } as never
    })
    shell(on)
    const w = await rig($, on)
    inputWas(w, 0)
    expect((await granted($, w, 'cargo build')).cpu).toBe(20)
    await lock($, { action: 'release' })
    const said = (await bash($, 'dotnet build')).context?.join() ?? ''
    expect(said.includes('ran at normal priority: you are asked')).toBe(lowPriority === 'on')
    expect(put).toEqual([`${JOBS_20}cargo build`, 'dotnet build'])
  })
}

test('rules that allow the job limit but not the priority statement: the build is held to the reserve', LEASES, async ($, on) => {
  const { w, seen } = await active($, on, {}, c => (c.startsWith('cargo') || c.startsWith('[ ') ? 'allow' : 'ask'))
  expect((await granted($, w, 'cargo build')).cpu).toBe(20)
  expect(seen.ran).toEqual([`${JOBS_20}cargo build`])
})

for (const [name, text] of [['an alias', '[alias]\nb = "build --jobs 4"\n'], ['an included file', 'include = ["other.toml"]\n']] as const) {
  test(`a build whose configuration is not understood says that it ran without the limit, and names the file: ${name}`, LEASES, async ($, on) => {
    const { w } = await active($, on)
    w.files.set(CONFIG, text)
    const said = (await bash($, 'cargo build')).context?.join() ?? ''
    expect(said).toContain('without the job limit for the active owner')
    expect(said).toContain('.cargo/config.toml')
  })
}

test('a tool lease smaller than its command: the note says to release and acquire the larger one, which then ends the note', LEASES, async ($, on) => {
  const { w } = await active($, on)
  await lock($, { action: 'acquire', amounts: { cpu: 20 }, resources: ['cpu', 'ram', 'disk'], reason: 'x' })
  expect((await bash($, 'dotnet build')).context?.join()).toContain('release the lease and acquire it again with cpu 24')
  const larger = { action: 'acquire', amounts: { cpu: 24 }, resources: ['cpu', 'ram', 'disk'], reason: 'x' }
  const refused = await lock($, larger)
  expect(refused).toMatchObject({ acquired: false, queued: false, granted: { cpu: 20 }, error: 'you already hold a smaller lease, and a held lease cannot grow' })
  expect(refused.note).toContain('first release what you hold')
  expect(leasesOn(w).map(x => x.lease.amounts.cpu)).toEqual([20])
  await lock($, { action: 'release' })
  expect((await lock($, larger)).granted).toMatchObject({ cpu: 24 })
  expect((await bash($, 'dotnet build')).context?.join() ?? '').not.toContain('its lease holds')
  // A smaller amount, or names only, is answered with the lease as it is.
  expect((await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'x' })).granted).toMatchObject({ cpu: 24 })
  expect((await lock($, { action: 'acquire', resources: ['cpu', 'ram'], reason: 'x' })).granted).toMatchObject({ cpu: 24 })
  await lock($, { action: 'release' })
  expect(leasesOn(w)).toEqual([])
})

test('a lease too small to build in is not offered as a job count', LEASES, async ($, on) => {
  await active($, on)
  await lock($, { action: 'acquire', resources: ['cpu', 'ram', 'disk'], reason: 'x' })
  expect((await bash($, 'cargo build')).context?.join() ?? '').toContain('its lease holds 1: release the lease and acquire it again with cpu 20')
})

test('by default, where the engine would ask, it asks about the lowered and bounded text; a denied text is never put to it', LEASES, async ($, on) => {
  const put: string[] = []
  let changed = 'ask'
  on('tool.check', (_$, e) => {
    const command = String((e.input as { command?: string }).command)
    if (e.tool_use_id === undefined) return { decision: command === 'cargo build' ? 'ask' : changed } as never
    put.push(command)
    return { decision: 'allow' } as never
  })
  shell(on)
  const w = await rig($, on)
  inputWas(w, 0)
  expect(await granted($, w, 'cargo build')).toEqual({ cpu: 20, ram: 16_384 })
  await lock($, { action: 'release' })
  changed = 'deny'
  expect((await bash($, 'cargo build')).context?.join()).toContain('ran at normal priority and without the job limit')
  expect(put).toEqual([lowered(`${JOBS_20}cargo build`, 'Bash'), 'cargo build'])
})

test('three permission checks per command at most, and a slow engine holds it for 20 ms at most, after which its last answer counts', LEASES, async ($, on) => {
  let asked = 0
  let slow = 0
  const waiting: (() => void)[] = []
  on('tool.check', async () => { asked++; if (slow-- > 0) await new Promise<void>(resolve => { waiting.push(resolve) }); return { decision: 'allow' } as never })
  const seen = shell(on)
  const w = await rig($, on)
  inputWas(w, 0)
  await bash($, 'cargo build')
  // The engine's own check of the call that runs is the fourth.
  expect(asked).toBe(4)
  slow = 2
  const p = bash($, 'dotnet build')
  await w.clock.advance(20)
  expect((await p).context?.join()).toContain('ran at normal priority: the permission check of its longer text took over 20 ms')
  for (const done of waiting) done()
  expect(seen.ran.at(-1)).toBe('dotnet build')
  slow = 3
  const again = bash($, 'cargo build')
  await w.clock.advance(20)
  expect((await again).context?.join() ?? '').not.toContain('permission check')
  expect(seen.ran.at(-1)).toBe(lowered(`${JOBS_20}cargo build`, 'Bash'))
  for (const done of waiting) done()
})

test('an answer kept for a slow permission check counts for 5 minutes: a question added since is not skipped for longer', LEASES, async ($, on) => {
  let written = 'allow'
  let slow = 0
  const waiting: (() => void)[] = []
  on('tool.check', async (_$, e) => {
    // The engine's own check of the call that runs, answered yes.
    if (e.tool_use_id !== undefined) return { decision: 'allow' } as never
    if (slow-- > 0) await new Promise<void>(resolve => { waiting.push(resolve) })
    return { decision: (e.input as { command?: string }).command === 'cargo build' ? written : 'allow' } as never
  })
  const seen = shell(on)
  const w = await rig($, on)
  inputWas(w, 0)
  await bash($, 'cargo build')
  expect(seen.ran.at(-1)).toBe(lowered(`${JOBS_20}cargo build`, 'Bash'))
  await w.clock.advance(5 * 60_000 + 1)
  inputWas(w, 0)
  written = 'ask'
  slow = 3
  const p = bash($, 'cargo build')
  for (let i = 0; i < 10; i++) await w.clock.advance(20)
  const { context } = await p
  expect(seen.ran.at(-1)).toBe('cargo build')
  expect(context?.join()).toContain('took over 20 ms')
  for (const done of waiting) done()
})

test('an older session\'s reading stays in use when the question for the input fails, which is asked once a minute', LEASES, async ($, on) => {
  const { w } = await active($, on)
  expect((await lock($, { action: 'acquire', amounts: { cpu: 1 }, reason: 'x' })).acquired).toBe(true)
  await lock($, { action: 'release' })
  await w.clock.advance(61_000)
  const path = `${v2Dir(w)}/samples.json`
  const { inputAt: _gone, ...older } = JSON.parse(w.files.get(path) ?? '{}')
  const text = JSON.stringify({ ...older, at: w.clock.now() })
  w.files.set(path, text)
  w.answers.readings = null
  const samples = () => w.ran.filter(r => r.includes('PerfDisk')).length
  const first = samples()
  for (const _ of [1, 2]) {
    expect((await lock($, { action: 'acquire', amounts: { cpu: 1 }, reason: 'x' })).acquired).toBe(true)
    await lock($, { action: 'release' })
  }
  expect(samples()).toBe(first + 1)
  expect(w.files.get(path)).toBe(text)
})

test('status after a long gap without jobs reads the input anew, and says when it could not', LEASES, async ($, on) => {
  const { w } = await active($, on)
  inputWas(w, 60 * 60_000)
  await lock($, { action: 'acquire', amounts: { cpu: 1 }, reason: 'x' })
  await lock($, { action: 'release' })
  await w.clock.advance(30 * 60_000)
  expect((await lock($, { action: 'status' })).owner).toContain('last read 30 min ago')
  const answers = w.answers.readings
  w.answers.readings = null
  expect(await runCommand($, 'hwlock', 'status')).toContain('last read 30 min ago, read again at the next job')
  w.answers.readings = answers
  inputWas(w, 0)
  expect(await runCommand($, 'hwlock', 'status')).toContain('owner active, 4 cores')
})
