import { expect, test } from 'claude-code/testing'

import { HOOK_CAP_MS, hookBudget, within } from './io'

import { UNREADABLE_SESSION, unknownOwner } from './records'
import type { Owner, Waiter } from './records'
import { holderText, isLiveWaiter, isStale, layoutOf, queueOf, stripProse } from './logic'
import {
  BASE_RESOURCES, DETECT_WINDOWS, READ_WINDOWS, UNMAPPED_DISK_ID, classify, compileRules, diskOfPath, extractPaths, legacyResources, parseLsblk,
  parseUserRules, parseWindowsDisks, parseWindowsReadings, resolveDisks, resolveResources,
} from './resources'
import type { Disk } from './resources'

// Regressions from the audit of resources.ts, logic.ts and the types: each test states the behaviour that was wrong.

const rules = compileRules([])
const needs = (command: string, builds = false) => classify(command, rules, { builds })
const locks = (command: string, builds = false): boolean => {
  const c = needs(command, builds)
  return c.resources.length > 0 || c.wantsDisk
}

const NIX_DISKS: Disk[] = [
  { id: 'disk-sda', label: '/ /home (SSD, sda)', letters: [], mounts: ['/', '/home'], media: 'SSD' },
  { id: 'disk-sdb', label: '/mnt/data (HDD, sdb)', letters: [], mounts: ['/mnt/data'], media: 'HDD' },
]
const BOOT_ONLY: Disk[] = [{ id: 'disk-sda', label: '/boot (SSD, sda)', letters: [], mounts: ['/boot'], media: 'SSD' }]

const owner = (heartbeatAt: number): Owner => ({
  sessionId: 's', hardware: '', reason: '', acquiredAt: 0, expectedEndAt: 0, heartbeatAt, token: '', agentId: '', shared: false,
})
const waiter = (sessionId: string, registeredAt: number, heartbeatAt: number, agentId = ''): Waiter => ({
  sessionId, hardware: '', reason: '', registeredAt, heartbeatAt, agentId, resources: ['cpu'],
})

// ---- B1: the no-op and unless rules apply to the command after a separator ----------------------------------------

test('B1 classify: a listing or dry run after ; & && | needs nothing, the real command still does', () => {
  for (const command of ['cd b && make clean', 'x && rsync --help', 'a; make -n', 'a | make --help', 'cd b\nmake clean', 'x && tar -tf a.tar']) {
    expect(locks(command, true), command).toBe(false)
  }
  for (const command of ['cd b && make', 'make clean && make', 'echo hi; rsync a b', 'x && rsync --help && rsync a b']) {
    expect(locks(command, true), command).toBe(true)
  }
})

// ---- B2: /x/y after a switch is not a drive path --------------------------------------------------------------------

test('B2 paths: switches run together are not an MSYS drive path, a real /d/path is', () => {
  expect(extractPaths('xcopy a b /e/y', true)).toEqual([])
  expect(extractPaths('robocopy a b /e/zb', true)).toEqual([])
  expect(extractPaths('robocopy /d/src /e/data/dst', true)).toEqual(['/d/src', '/e/data/dst'])
  expect(extractPaths('ls /c/', true)).toEqual(['/c/'])
})

// ---- B3: POSIX disk: aliases need a leading slash -------------------------------------------------------------------

test('B3 resources: disk:D, disk: and disk:relative on POSIX are unknown, not the root disk', () => {
  const r = resolveResources(['disk:D', 'disk:', 'disk:relative', 'disk:/mnt/data/x'], NIX_DISKS, '/home/me', false)
  expect(r.ids).toEqual(['disk-sdb'])
  expect(r.unknown).toEqual(['disk:D', 'disk:', 'disk:relative'])
  expect(diskOfPath('relative/dir', NIX_DISKS, false)).toBeUndefined()
})

// ---- B4: a path on no listed mount still locks ----------------------------------------------------------------------

test('B4 disks: an absolute path under no listed mount maps to the unmapped lock, so a heavy copy is not free', () => {
  expect(diskOfPath('/zfs/pool/data', BOOT_ONLY, false)).toBe(UNMAPPED_DISK_ID)
  expect(diskOfPath('/boot/x', BOOT_ONLY, false)).toBe('disk-sda')
  expect(resolveDisks('cp -r /zfs/a /zfs/b', '/zfs', BOOT_ONLY, false)).toEqual([UNMAPPED_DISK_ID])
  expect(resolveDisks('rsync a b', '/nfs/work', BOOT_ONLY, false)).toEqual([UNMAPPED_DISK_ID])
})

// ---- R1: an empty pattern ------------------------------------------------------------------------------------------

test('R1 user rules: a pattern that matches the empty string (so every command) is invalid', () => {
  for (const pattern of ['', 'x*', '^$', '(?:)']) {
    const r = parseUserRules(JSON.stringify([{ pattern, resources: [] }]))
    expect(r.rules, pattern).toEqual([])
    expect(r.invalid, pattern).toHaveLength(1)
  }
  expect(parseUserRules('[{"pattern":"\\\\bjob\\\\b","resources":["cpu"]}]').rules).toHaveLength(1)
})

// ---- R3: a heartbeat in the future ---------------------------------------------------------------------------------

test('R3 stale: a heartbeat far in the future is stale, a waiter with one is not in the queue', () => {
  const now = 10_000_000
  expect(isStale(owner(now - 10_000), undefined, now)).toBe(false)
  expect(isStale(owner(now + 10_000), undefined, now)).toBe(false)
  expect(isStale(owner(now + 3 * 60_000), undefined, now)).toBe(true)
  expect(isLiveWaiter(waiter('w', now, now + 3 * 60_000), now)).toBe(false)
  expect(queueOf([waiter('future', 0, now + 3 * 60_000), waiter('ok', 5, now)], now).map(w => w.sessionId)).toEqual(['ok'])
})

// ---- R4 and R6: detection and readings ------------------------------------------------------------------------------

test('R4 disks: a detection that failed part way is a failed detection', () => {
  const disks = [{ number: 0, name: 'A', media: 'SSD', letters: ['C'] }]
  expect(parseWindowsDisks(JSON.stringify({ disks, network: [], complete: false }))).toBeNull()
  expect((parseWindowsDisks(JSON.stringify({ disks, network: [], complete: true })) as Disk[]).map(d => d.id)).toEqual(['disk-0'])
  expect(parseWindowsDisks(JSON.stringify({ disks, network: [] }))).not.toBeNull()
  expect(DETECT_WINDOWS).not.toContain('SilentlyContinue')
})

test('R6 readings: no CPU reading is none, not 0% busy', () => {
  expect(parseWindowsReadings('{"ramFreeKb":1,"ramTotalKb":2,"cpu":null}').cpuPercent).toBeUndefined()
  expect(parseWindowsReadings('{"ramFreeKb":1,"ramTotalKb":2,"cpu":0}').cpuPercent).toBe(0)
  expect(READ_WINDOWS).toContain('$null -ne $c')
})

// ---- R7: queue tie-break --------------------------------------------------------------------------------------------

test('R7 queue: equal registration times order by code unit, then by subagent, whatever the locale', () => {
  const now = 1_000
  const q = queueOf([waiter('a', 1, now, 'x'), waiter('B', 1, now, 'y'), waiter('a', 1, now, 'b')], now)
  expect(q.map(w => `${w.sessionId}.${w.agentId}`)).toEqual(['B.y', 'a.b', 'a.x'])
})

// ---- R8 and R9: prose stripping ----------------------------------------------------------------------------------

test('R8 prose: a Windows path ending in a backslash does not swallow the quote that closes it', () => {
  expect(stripProse('echo "D:\\x\\" && echo "cargo build"')).not.toContain('cargo')
  expect(locks('echo "D:\\x\\" && echo "cargo build"', true)).toBe(false)
  expect(locks('echo "D:\\x\\" && cargo build', true)).toBe(true)
  expect(stripProse('echo "say \\"hi\\" now"')).toBe('echo ')
})

test('R9 prose: a quoted script name of a package manager is run, not prose', () => {
  expect(locks('npm run "build"', true)).toBe(true)
  expect(locks('pnpm exec "vitest" bench', false)).toBe(true)
  expect(locks('echo "npm run build"', true)).toBe(false)
})

// ---- R10: lsblk parsing -------------------------------------------------------------------------------------------

test('R10 lsblk: a null device is skipped, and a missing ROTA is not called an SSD', () => {
  const json = JSON.stringify({ blockdevices: [
    null,
    { name: 'sda', type: 'disk', rota: false, mountpoints: ['/'] },
    { name: 'sdb', type: 'disk', mountpoints: ['/mnt/b'] },
    { name: 'sdc', type: 'disk', rota: null, mountpoints: ['/mnt/c'] },
    { name: 'sdd', type: 'disk', rota: '0', mountpoints: ['/mnt/d'] },
  ] })
  const disks = parseLsblk(json) as Disk[]
  expect(disks.map(d => `${d.id}:${d.media}`)).toEqual(['disk-sda:SSD', 'disk-sdb:unknown media', 'disk-sdc:unknown media', 'disk-sdd:SSD'])
})

// ---- R11: unreadable owner ---------------------------------------------------------------------------------------

test('R11 owner: the unreadable stand-in is flagged; a real session id that starts with ( is not mistaken for it', () => {
  const stand = unknownOwner(1_000, 2_000)
  expect(stand.sessionId).toBe(UNREADABLE_SESSION)
  expect(stand.unreadable).toBe(true)
  expect(holderText(stand, 2_000)).toContain('a session whose record is not readable yet')
  expect(holderText({ ...owner(0), sessionId: '(odd-but-real)' }, 2_000)).toContain('session (odd-but-real)')
})

// ---- R5: lockRoot ------------------------------------------------------------------------------------------------

test('R5 layout: a Windows lockRoot with a cmd metacharacter is refused, the default folder used', () => {
  for (const asked of ['C:\\a&calc', 'C:\\a%PATH%', 'C:\\a^b', 'C:\\a|b', 'C:\\a!b']) {
    const l = layoutOf('C:\\Users\\me', asked)
    expect(l.rejected, asked).toBe(asked)
    expect(l.root, asked).toBe('C:/Users/me/.claude/hardware-lock')
  }
  const ok = layoutOf('C:\\Users\\me', 'D:\\locks (x86)\\hw')
  expect(ok.rejected).toBeUndefined()
  expect(ok.root).toBe('D:/locks (x86)/hw')
})

// ---- S2: legacy label matching by word -------------------------------------------------------------------------------

test('S2 legacy: words match as words, not as parts of other words', () => {
  expect(legacyResources('respond to requests')).toEqual([...BASE_RESOURCES])
  expect(legacyResources('download the files')).toEqual([...BASE_RESOURCES])
  expect(legacyResources('GPU training')).toEqual(['gpu', 'vram'])
  expect(legacyResources('esp32 flashing')).toEqual(['device'])
  expect(legacyResources('benchmarks')).toEqual(['cpu'])
  expect(legacyResources('the disk')).toEqual(['disk'])
  expect(legacyResources('gpu_job')).toEqual(['gpu', 'vram'])
})

// ---- S3: compiled once -------------------------------------------------------------------------------------------

test('S3 classify: the compiled rules give the same answer on every call', () => {
  const first = needs('x && cargo bench && rsync a b')
  for (let i = 0; i < 3; i++) expect(needs('x && cargo bench && rsync a b')).toEqual(first)
  expect(first.resources).toEqual(['cpu'])
  expect(first.wantsDisk).toBe(true)
})

// ---- the plugin's own cap on a hook's waits ------------------------------------------------------------------------------

/** A clock that moves only when told to, and a `next` reporting `remainingMs`, as `hookBudget` reads them. */
const budgetOf = async (remainingMs: number) => {
  let now = 1_000
  const $ = { clock: { now: async () => now } } as never
  const budget = await hookBudget($, { budget: { remainingMs } })
  return { budget, pass: (ms: number) => { now += ms } }
}

test('budget: the host reports a very large budget, and the plugin still waits no longer than its cap', async ($, on) => {
  // What this host really reports to a tool.call hook: far more than the cap, so the cap is what bounds the waits.
  let reported = 0
  on('tool.call', { tool: 'Bash' }, (_$, _e, next) => { reported = next.budget.remainingMs; return { result: 'ok' } as never })
  await $.tool.call({ tool: 'Bash', command: 'ls' } as never)
  expect(reported > HOOK_CAP_MS).toBe(true)

  const { budget, pass } = await budgetOf(20 * 60_000)
  expect(await budget.left()).toBe(HOOK_CAP_MS)
  pass(4_000)
  expect(await budget.left()).toBe(HOOK_CAP_MS - 4_000)
  // The command running beneath is not the hook's own waiting.
  await budget.beneath(async () => pass(60 * 60_000))
  expect(await budget.left()).toBe(HOOK_CAP_MS - 4_000)
  pass(7_000)
  expect((await budget.left()) <= 0).toBe(true)
})

test('budget: the host reports a very small budget, and it wins: no lock work is started, so nothing is granted', async () => {
  const { budget } = await budgetOf(100)
  expect(await budget.left()).toBe(100)
  let started = false
  const answer = await within({} as never, await budget.left(), async () => { started = true; return { ok: true } }, {
    busy: () => ({ ok: false }), error: () => ({ ok: false }), late: () => undefined,
  })
  expect(answer).toEqual({ ok: false })
  expect(started).toBe(false)
})
