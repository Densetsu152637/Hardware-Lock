import { expect, test } from 'claude-code/testing'

import { MIN, SID, lock, rig, shell, waiterFile } from './harness'
import type { World } from './harness'
import { LEASES, leaseAs, leasesOn, machineIs } from './leaserig'
import { pass } from './idlerig'
import { AGING_MS, CLAIM_LAPSE_MS } from './logic'
import { claimsOf } from './queueclaims'
import type { Lease, Waiter } from './records'
import { ledgerUsed } from './ledger'
import type { Capacity } from './capacity'

// 0.4.5: backfill. A waiter at the head that cannot be admitted (measured outside load refuses it, or it is not worth
// reserving for) no longer holds back the smaller requests behind it that fit now; an aged head still reserves its
// demand when the leases that drain can make room for it, so it is not starved; a lease holder's own waiter never
// claims. The policy is written at the top of queueclaims.ts and in the README.

/** Another session waiting for `amounts`, registered `waitedMs` ago, its heartbeat fresh. */
const waiterAs = (w: World, sessionId: string, amounts: Record<string, number>, waitedMs: number, agentId = ''): void => {
  const now = w.clock.now()
  w.dirs.set(w.waiters, now)
  w.files.set(`${w.waiters}/${agentId ? `${sessionId}_${agentId}` : sessionId}.json`, JSON.stringify({
    sessionId, agentId, resources: Object.keys(amounts), amounts, hardware: 'big build', reason: 'other', registeredAt: now - waitedMs, heartbeatAt: now,
  }))
}

/** Asks for `amounts` as agent `waiter`, after `advanceMs` so the reading is fresh. */
async function ask($: Parameters<typeof lock>[0], w: World, amounts: Record<string, number>, advanceMs = 11_000): Promise<Record<string, any>> {
  await w.clock.advance(advanceMs)
  const p = lock($, { action: 'acquire', amounts, reason: 'small', agentId: 'small' })
  await w.clock.advance(3_000)
  return p
}

// 24 cores; the owner's game keeps 18 busy (75 %): 6 free. A 8-core build does not fit, a 4-core one does.
const GAME = 75

test('backfill: a small request behind a head that outside load refuses is admitted now', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 8_192, GAME)
  waiterAs(w, 'big', { cpu: 8 }, 30_000)
  expect((await ask($, w, { cpu: 4 })).acquired).toBe(true)
  expect(leasesOn(w)).toHaveLength(1)
})

test('backfill: an aged head that outside load alone refuses reserves nothing either', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 8_192, GAME)
  waiterAs(w, 'big', { cpu: 8 }, AGING_MS + 2 * MIN)
  expect((await ask($, w, { cpu: 4 })).acquired).toBe(true)
})

test('starvation: an aged head that the leases hold back reserves its demand, so backfill stops at T', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 8_192, 2)
  const cargo = leaseAs(w, 'cargo', { cpu: 6 })
  const beat = () => { leaseAs(w, 'cargo', { cpu: 6 }, { name: cargo }) }
  // Younger than T: the 20-core head cannot run beside cargo, and a 6-core request is backfilled past it.
  waiterAs(w, SID, { cpu: 20 }, 60_000, 'big')
  expect((await ask($, w, { cpu: 6 })).acquired).toBe(true)
  await lock($, { action: 'release', agentId: 'small' })
  // Older than T: the head claims 20, and the same request now waits behind it.
  beat()
  waiterAs(w, SID, { cpu: 20 }, AGING_MS + MIN, 'big')
  const held = await ask($, w, { cpu: 6 })
  expect(held.acquired).toBe(false)
  expect(leasesOn(w)).toHaveLength(1)
  // The leases drain: the head is not overtaken and runs as soon as it asks.
  w.files.delete(`${w.root}/v2/leases/${cargo}/lease.json`)
  await w.clock.advance(11_000)
  const p = lock($, { action: 'acquire', amounts: { cpu: 20 }, reason: 'big', agentId: 'big' })
  await w.clock.advance(3_000)
  expect((await p).acquired).toBe(true)
})

test('self-blocking: an aged waiter whose owner holds a lease claims nothing', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 8_192, 2)
  leaseAs(w, 'cargo', { cpu: 6 })
  // cargo queues a second, 20-core request of its own, long ago: it may be waiting for its own lease.
  waiterAs(w, 'cargo', { cpu: 20 }, AGING_MS + MIN)
  expect((await ask($, w, { cpu: 6 })).acquired).toBe(true)
})

test('self-blocking: an owner holding an unrelated lease still has its aged head reserved for', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 8_192, 2)
  leaseAs(w, 'cargo', { cpu: 6 })
  leaseAs(w, 'root', { cpu: 1 })
  // root holds 1 core and has waited long for 20: 1 + 20 fits once cargo drains, so a reservation helps it.
  waiterAs(w, 'root', { cpu: 20 }, AGING_MS + MIN)
  expect((await ask($, w, { cpu: 6 })).acquired).toBe(false)
})

test('backfill: a head refused on a resource the asker does not use claims nothing', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  // 40 of 64 GiB used outside: the head's 30 GiB of RAM is refused by the live clause, its 22 cores fit.
  machineIs(w, 24, 65_536, 40_000, 2)
  waiterAs(w, 'big', { cpu: 22, ram: 30_000 }, 30_000)
  expect((await ask($, w, { cpu: 4 })).acquired).toBe(true)
})

test('all or none: a request one of whose resources does not fit takes nothing', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 8_192, 2)
  waiterAs(w, 'big', { cpu: 20 }, 30_000)
  const got = await ask($, w, { cpu: 2, ram: 80_000 })
  expect(got.acquired).toBe(false)
  expect(leasesOn(w)).toHaveLength(0)
})

test('exclusive and device: another holder keeps them, backfill or not', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 8_192, 2)
  leaseAs(w, 'flash', { device: 1 })
  waiterAs(w, 'big', { cpu: 20 }, 30_000)
  expect((await ask($, w, { device: 1 })).acquired).toBe(false)
  expect((await ask($, w, { cpu: 2 })).acquired).toBe(true)
})

// ---- claimsOf, pure ----------------------------------------------------------------------------------------------

const CAPS: Record<string, Capacity> = { cpu: { cap: 24, unit: 'core', mutex: false } }
const NOW = 10_000_000
const head = (amounts: Record<string, number | 'all'>, waitedMs: number, sessionId = 'big'): Waiter =>
  ({ sessionId, agentId: '', resources: Object.keys(amounts), amounts, hardware: 'h', reason: 'r', registeredAt: NOW - waitedMs, heartbeatAt: NOW }) as Waiter
const input = (waiters: Waiter[], used: Record<string, number>, extra: Partial<Parameters<typeof claimsOf>[0]> = {}) =>
  ({ waiters, me: 'me', ids: ['cpu'], now: NOW, used, caps: CAPS, exempt: [], ...extra })
const live = (outside: number) => ({ cpu: { total: 24, used: outside, baseline: 0, margin: 0, load: true } })

test('claims: a head the ledger fits but the reading refuses claims nothing; with no readings it claims as before', () => {
  const w = [head({ cpu: 8 }, 1_000)]
  expect(claimsOf(input(w, {}, { live: live(18) })).claimed).toEqual({})
  expect(claimsOf(input(w, {})).claimed).toEqual({ cpu: 8 })
  expect(claimsOf(input(w, {}, { live: live(2) })).claimed).toEqual({ cpu: 8 })
})

test('claims: an aged head claims only while leases are what hold it back', () => {
  const aged = [head({ cpu: 20 }, AGING_MS + 1)]
  const young = [head({ cpu: 20 }, AGING_MS - 1)]
  expect(claimsOf(input(aged, { cpu: 6 }, { live: live(0), sampled: { cpu: 6 } })).claimed).toEqual({ cpu: 20 })
  expect(claimsOf(input(young, { cpu: 6 }, { live: live(0), sampled: { cpu: 6 } })).claimed).toEqual({})
  // 4 cores outside plus 20 asked fits an empty ledger exactly; 5 outside does not.
  expect(claimsOf(input(aged, { cpu: 6 }, { live: live(10), sampled: { cpu: 6 } })).claimed).toEqual({ cpu: 20 })
  expect(claimsOf(input(aged, { cpu: 6 }, { live: live(11), sampled: { cpu: 6 } })).claimed).toEqual({})
})

test('claims: an exclusive head still claims the whole resource once aged, and a lease holder\'s aged waiter does not', () => {
  const excl = [head({ cpu: 'all' }, AGING_MS + 1)]
  expect(claimsOf(input(excl, { cpu: 2 })).claimed).toEqual({ cpu: 24 })
  const lease = (sessionId: string, cpu: number, extra: Record<string, unknown> = {}) => ({ sessionId, agentId: '', amounts: { cpu }, exclusive: [], shared: false, ...extra }) as never
  // The owner's own 2 cores do not stop a reservation that fits beside them; they are kept in the check.
  expect(claimsOf(input([head({ cpu: 22 }, AGING_MS + 1)], { cpu: 3 }, { leases: [lease('big', 2), lease('other', 1)] })).claimed).toEqual({ cpu: 22 })
  expect(claimsOf(input([head({ cpu: 22 }, AGING_MS + 1)], { cpu: 3 }, { leases: [lease('big', 3)] })).claimed).toEqual({})
  // A subagent is held back by its main loop's shared lease too.
  const sub = { ...head({ cpu: 22 }, AGING_MS + 1), sessionId: 'big', agentId: 'a1' }
  expect(claimsOf(input([sub], { cpu: 3 }, { leases: [lease('big', 3, { shared: true })] })).claimed).toEqual({})
  expect(claimsOf(input([sub], { cpu: 3 }, { leases: [lease('big', 3)] })).claimed).toEqual({ cpu: 22 })
})

test('claims: a main loop that cannot be served while its own subagent holds the hardware claims nothing', () => {
  const lease = (sessionId: string, agentId: string, cpu: number) => ({ sessionId, agentId, amounts: { cpu }, exclusive: [], shared: false }) as never
  const waits = (cpu: number) => claimsOf(input([head({ cpu }, 141 * MIN)], { cpu: 15 }, { leases: [lease('big', 'a1', 10), lease('other', '', 5)] })).claimed
  expect(waits(23)).toEqual({})
  // Beside its subagent's 10 cores it can be served once the others drain: it still claims, as it does once the subagent is done.
  expect(waits(14)).toEqual({ cpu: 14 })
  expect(claimsOf(input([head({ cpu: 23 }, 141 * MIN)], { cpu: 5 }, { leases: [lease('other', '', 5)] })).claimed).toEqual({ cpu: 23 })
})

test('claims: a subagent that cannot be served while its main loop keeps a tool lease claims nothing', () => {
  const lease = (kind: string, agentId = '', sessionId = 'big') => ({ sessionId, agentId, kind, amounts: { cpu: 10 }, exclusive: [], shared: false }) as never
  const sub = (cpu: number): Waiter => ({ ...head({ cpu }, 141 * MIN), agentId: 'a1' })
  const waits = (cpu: number, l: never) => claimsOf(input([sub(cpu)], { cpu: 15 }, { leases: [l] })).claimed
  expect(waits(23, lease('tool'))).toEqual({})
  // Beside those 10 cores it can be served once the others drain, so it claims.
  expect(waits(14, lease('tool'))).toEqual({ cpu: 14 })
  // These end without it: its main loop's command, a sibling's lease, another session's.
  expect(waits(23, lease('command'))).toEqual({ cpu: 23 })
  expect(waits(23, lease('tool', 'a2'))).toEqual({ cpu: 23 })
  expect(waits(23, lease('tool', '', 'other'))).toEqual({ cpu: 23 })
})

test('claims: an aged head nobody has asked for again stops claiming, unless it can run now', () => {
  const asked = (ago: number, cpu = 20): Waiter => ({ ...head({ cpu }, 141 * MIN), askedAt: NOW - ago })
  expect(claimsOf(input([asked(CLAIM_LAPSE_MS)], { cpu: 6 })).claimed).toEqual({ cpu: 20 })
  expect(claimsOf(input([asked(CLAIM_LAPSE_MS + 1)], { cpu: 6 })).claimed).toEqual({})
  // It fits now: its own session reserves it at the next poll, and nobody may slip in before that.
  expect(claimsOf(input([asked(CLAIM_LAPSE_MS + 1, 18)], { cpu: 6 })).claimed).toEqual({ cpu: 18 })
  // An older session does not say when it was asked: it claims as before.
  expect(claimsOf(input([head({ cpu: 20 }, 141 * MIN)], { cpu: 6 })).claimed).toEqual({ cpu: 20 })
})

// ---- a claim against the owner it waits for --------------------------------------------------------------------------

const MANY: Record<string, Capacity> = { ...CAPS, ...Object.fromEntries(['disk-0', 'disk-1', 'gpu'].map(id => [id, { cap: 100, unit: 'load', mutex: false }])) }
const tool = (sessionId: string, amounts: Record<string, number>, extra: Record<string, unknown> = {}) =>
  ({ leaseId: `${sessionId}-${Object.keys(amounts).join()}`, sessionId, agentId: '', kind: 'tool', amounts, exclusive: [], shared: false, ...extra }) as never as Lease
/** The cores claimed against `me`, who asks for cores and holds none. */
const against = (me: string, waiters: Waiter[], leases: Lease[]): number =>
  claimsOf(input(waiters, ledgerUsed(leases, MANY, []), { me, caps: MANY, leases })).claimed.cpu ?? 0
const big = head({ cpu: 'all', 'disk-0': 60 }, 141 * MIN)

test('claims: an aged head claims nothing against the owner of a tool lease it waits for, and all of it against others', () => {
  expect(against('me', [big], [tool('me', { 'disk-0': 60 })])).toBe(0)
  expect(against('other', [big], [tool('me', { 'disk-0': 60 })])).toBe(24)
  // A lease that is not in its way waives nothing: another resource, or a share it fits beside.
  expect(against('me', [big], [tool('me', { gpu: 100 }), tool('other', { 'disk-0': 60 })])).toBe(24)
  expect(against('me', [big], [tool('me', { 'disk-0': 40 }), tool('other', { cpu: 2 })])).toBe(24)
  // A command's lease ends without another grant.
  expect(against('me', [big], [tool('me', { 'disk-0': 60 }, { kind: 'command' })])).toBe(24)
})

test('claims: a background lease from before a head could claim waives its claim like a tool lease; a later one does not', () => {
  // The owner of a background job keeps its lease until it calls release: a test it must run before it ends the job needs its core.
  const { registeredAt } = big
  const job = (acquiredAt: number, extra: Record<string, unknown> = {}): Lease => tool('me', { 'disk-0': 60 }, { kind: 'background', acquiredAt, ...extra })
  expect(against('me', [big], [job(registeredAt - MIN)])).toBe(0)
  expect(against('me.a1', [big], [job(registeredAt - MIN)])).toBe(0)
  expect(against('other', [big], [job(registeredAt - MIN)])).toBe(24)
  // The head holds nobody back in its first minutes in line, so a lease taken then can stand in its way as well.
  expect(against('me', [big], [job(registeredAt + AGING_MS)])).toBe(0)
  // A session that streams background jobs gets no pass by them (A12).
  expect(against('me', [big], [job(registeredAt + AGING_MS + 1)])).toBe(24)
  expect(against('me', [big], [job(registeredAt - MIN, { amounts: { 'disk-0': 20 } }), job(registeredAt + 6 * MIN, { amounts: { 'disk-0': 60 } })])).toBe(24)
})

test('claims: two tool leases that hold a head back only together both waive its claim', () => {
  const both = [tool('me', { 'disk-0': 30 }), tool('other', { 'disk-0': 30 })]
  expect([against('me', [big], both), against('other', [big], both), against('third', [big], both)]).toEqual([0, 0, 24])
})

test('claims: a main loop\'s tool lease that a head waits for waives the claim for its subagents, not a sibling\'s', () => {
  expect(against('me.a1', [big], [tool('me', { 'disk-0': 60 })])).toBe(0)
  expect(against('me.a1', [big], [tool('me', { 'disk-0': 60 }, { agentId: 'a2' })])).toBe(24)
})

test('claims: a head that waits for the asker through others in line waives its claim too', () => {
  // big waits for a's disk, a for the graphics card of me: me must get its core, or nobody goes on.
  const disk = tool('a', { 'disk-0': 60 }), card = tool('me', { gpu: 100 })
  const a = head({ cpu: 1, gpu: 50 }, MIN, 'a')
  expect(against('me', [big, a], [disk, card])).toBe(0)
  expect(against('me', [big], [disk, card])).toBe(24)
  // second is behind first's claim, and first waits for the disk of me.
  const first = head({ cpu: 12, 'disk-1': 60 }, 141 * MIN, 'first')
  expect(against('me', [first, head({ cpu: 14 }, 140 * MIN, 'second')], [tool('me', { 'disk-1': 60 })])).toBe(0)
  expect(against('other', [first, head({ cpu: 14 }, 140 * MIN, 'second')], [tool('me', { 'disk-1': 60 })])).toBe(12)
  // big waits for a's disk, a is refused by the claim of third, and third waits for the second disk of me.
  const third = head({ cpu: 24, 'disk-1': 60 }, 130 * MIN, 'third')
  const chain = [disk, tool('me', { 'disk-1': 60 })]
  const half = head({ cpu: 12, 'disk-0': 60 }, 141 * MIN), rest = head({ cpu: 12, 'disk-1': 60 }, 130 * MIN, 'third')
  expect(against('a', [half, rest, head({ cpu: 13 }, MIN, 'a')], chain)).toBe(12)
  expect(against('me', [half, rest, head({ cpu: 13 }, MIN, 'a')], chain)).toBe(0)
  // Behind a claim on every core third claims nothing, so nothing refuses a its core: it does not wait for me. It can run
  // now, because the claim of big is waived for it, so its core is claimed beside those of big.
  expect(against('a', [big, third, head({ cpu: 1 }, MIN, 'a')], chain)).toBe(0)
  expect(against('me', [big, third, head({ cpu: 1 }, MIN, 'a')], chain)).toBe(25)
})

test('claims: a waiter behind one that claims nothing, or nothing against it, does not wait for what that one waits for', () => {
  // 3 cores of outside use refuse x its 23 whatever ends, so x claims nothing; w lacks only the cores of a command.
  const outside = { cpu: { total: 24, used: 15, baseline: 0, margin: 1, load: true } }
  const x = head({ cpu: 23, 'disk-0': 60 }, 141 * MIN, 'x'), w = head({ cpu: 12 }, 140 * MIN, 'w')
  const leases = [tool('me', { 'disk-0': 60 }), tool('other', { cpu: 12 }, { kind: 'command' })]
  const claimed = (waiters: Waiter[]) =>
    claimsOf(input(waiters, ledgerUsed(leases, MANY, []), { caps: MANY, leases, live: outside, sampled: { cpu: 12 } })).claimed
  expect(claimed([w])).toEqual({ cpu: 12 })
  expect(claimed([x, w])).toEqual({ cpu: 12 })
  // y waits for the graphics card of w, so its claim does not hold w back; it waits for the disk of me too, w does not.
  const y = head({ cpu: 14, 'disk-0': 60, gpu: 60 }, 141 * MIN, 'y'), v = head({ cpu: 10 }, 140 * MIN, 'w')
  const held = [tool('me', { 'disk-0': 60 }), tool('w', { gpu: 60 }), tool('other', { cpu: 16 }, { kind: 'command' })]
  expect(against('w', [y, v], held)).toBe(0)
  expect(against('me', [y, v], held)).toBe(10)
})

test('claims: a waiter is judged with every claim that holds it back, also one on a resource the asker does not ask for', () => {
  // x fits beside the leases but not beside the claim of y, and y waits for the graphics card of me.
  const y = head({ 'disk-0': 60, gpu: 60 }, 141 * MIN, 'y'), card = [tool('me', { gpu: 60 })]
  const x = (waited: number): Waiter => head({ cpu: 24, 'disk-0': 60 }, waited, 'x')
  expect(against('me', [y, x(140 * MIN)], card)).toBe(0)
  expect(against('other', [y, x(140 * MIN)], card)).toBe(0)
  expect(against('other', [x(140 * MIN)], card)).toBe(24)
})

test('claims: a waiter is judged without the claims waived for it, so it reserves what only commands hold back', () => {
  // y waits for the graphics card of x, so its claim is waived for x, who lacks only the cores of commands: x must reserve
  // them, or small jobs pass it for ever and y waits for x as long.
  const jobs = tool('other', { cpu: 16 }, { kind: 'command' })
  for (const kind of ['tool', 'background']) {
    const leases = [tool('x', { gpu: 60 }, { kind, acquiredAt: 0 }), jobs]
    const disk = [head({ gpu: 60, 'disk-0': 60 }, 141 * MIN, 'y'), head({ cpu: 20, 'disk-0': 60 }, 140 * MIN, 'x')]
    expect(against('small', disk, leases)).toBe(20)
    const cores = [head({ gpu: 60, cpu: 8 }, 141 * MIN, 'y'), head({ cpu: 20 }, 140 * MIN, 'x')]
    expect(against('small', cores, leases)).toBe(28)
  }
})

test('claims: a waiter is judged without the claims on what it keeps itself, as its own request is', () => {
  // y waits for the disk of z, not for x. Its claim on the cores is waived for x, who keeps two of them (F7).
  const line = [head({ cpu: 8, 'disk-0': 60 }, 141 * MIN, 'y'), head({ cpu: 20 }, 140 * MIN, 'x')]
  const leases = [tool('z', { 'disk-0': 60 }), tool('x', { cpu: 2 }), tool('other', { cpu: 12 }, { kind: 'command' })]
  expect(against('small', line, leases)).toBe(28)
})

test('claims: a claim waived through a waiter further back in line does not keep a waiter from reserving either', () => {
  // big waits for the disk of a, and a, last in line, for the graphics card of x.
  const line = [big, head({ cpu: 20 }, 140 * MIN, 'x'), head({ gpu: 50 }, 130 * MIN, 'a')]
  const leases = [tool('a', { 'disk-0': 60 }), tool('x', { gpu: 100 }), tool('other', { cpu: 16 }, { kind: 'command' })]
  expect(against('x', line, leases)).toBe(0)
  expect(against('small', line, leases)).toBe(44)
})

test('claims: a long line of owners that each keep something is judged in reasonable time', () => {
  const many = Array.from({ length: 24 }, (_, i) => `s${String(i).padStart(2, '0')}`)
  const line = many.map((id, i) => head({ cpu: 2, 'disk-0': 2 }, 141 * MIN - i, id))
  const leases = [...many, 'me'].map(id => tool(id, { gpu: 1 })).concat(tool('other', { cpu: 24, 'disk-0': 90 }, { kind: 'command' }))
  const from = Date.now()
  expect(against('me', line, leases)).toBe(16)
  expect(Date.now() - from < 2_000).toBe(true)
})

const LONG = { ...LEASES, timeoutMs: 60_000 }

test('lapse: a wait nobody asks for again lets others pass, tells its owner once, and still gets its notice', LONG, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 8_192, 2)
  const rival = leaseAs(w, 'rival', { cpu: 6 })
  const small = async () => {
    const got = await ask($, w, { cpu: 4 }, 4_000)
    await lock($, { action: 'release', agentId: 'small' })
    return got.acquired
  }
  const told = () => w.submitted.filter(t => t.includes('nothing was asked for it for 30 minutes')).length
  expect((await lock($, { action: 'acquire', amounts: { cpu: 20 }, reason: 'big' })).queued).toBe(true)
  const { registeredAt } = waiterFile(w, SID) ?? {}
  await pass(w, 6 * MIN)
  expect(await small()).toBe(false)
  expect(told()).toBe(0)
  await pass(w, 25 * MIN)
  expect(await small()).toBe(true)
  await pass(w, 2 * MIN)
  expect(told()).toBe(1)
  // Asked again: it claims at once, from its old place.
  expect((await lock($, { action: 'acquire', amounts: { cpu: 20 }, reason: 'big' })).queued).toBe(true)
  expect(waiterFile(w, SID)).toMatchObject({ registeredAt })
  expect(await small()).toBe(false)
  await pass(w, 31 * MIN)
  expect(told()).toBe(2)
  expect(await small()).toBe(true)
  // Lapsed, but still in line: when its demand fits, it is reserved and the owner is told.
  w.dirs.delete(`${w.root}/v2/leases/${rival}`)
  w.files.delete(`${w.root}/v2/leases/${rival}/lease.json`)
  await pass(w, 20_000)
  expect(leasesOn(w).map(l => [l.lease.kind, l.lease.amounts.cpu])).toEqual([['reservation', 20]])
  expect(w.submitted.some(t => t.includes('reserved for you'))).toBe(true)
})

test('lapse: a session that is reloaded keeps the time it last asked and is not told again', LONG, async ($, on) => {
  shell(on)
  const w = await rig($, on, { start: false })
  machineIs(w, 24, 65_536, 8_192, 2)
  leaseAs(w, 'rival', { cpu: 6 })
  waiterAs(w, SID, { cpu: 20 }, 141 * MIN)
  const file = `${w.waiters}/${SID}.json`
  const askedAt = w.clock.now() - 40 * MIN
  w.files.set(file, JSON.stringify({ ...JSON.parse(w.files.get(file) ?? '{}'), askedAt, lapseTold: true }))
  await $.session.start({ source: 'resume', cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  await pass(w, 40_000)
  expect(waiterFile(w, SID)).toMatchObject({ askedAt, idleShares: true, lapseTold: true })
  expect(w.submitted).toEqual([])
  expect((await ask($, w, { cpu: 4 }, 4_000)).acquired).toBe(true)
})

test('lapse: a notice the owner\'s switch held back is still given after a reload, once the switch is off', LONG, async ($, on) => {
  shell(on)
  const w = await rig($, on, { start: false })
  machineIs(w, 24, 65_536, 8_192, 2)
  leaseAs(w, 'rival', { cpu: 6 })
  waiterAs(w, SID, { cpu: 20 }, 141 * MIN)
  const file = `${w.waiters}/${SID}.json`
  w.files.set(file, JSON.stringify({ ...JSON.parse(w.files.get(file) ?? '{}'), jobs: 20, askedAt: w.clock.now() - 40 * MIN }))
  const busy = (isOn: boolean) => w.files.set(`${w.root}/owner-busy.json`, JSON.stringify({ v: 1, on: isOn, since: w.clock.now(), cores: 4, gpuBlocked: true }))
  busy(true)
  await $.session.start({ source: 'resume', cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
  await pass(w, 40_000)
  expect(w.submitted).toEqual([])
  expect(waiterFile(w, SID)?.lapseTold).toBeUndefined()
  busy(false)
  await pass(w, 60_000)
  expect(w.submitted.filter(t => t.includes('nothing was asked for it for 30 minutes'))).toHaveLength(1)
  expect(waiterFile(w, SID)).toMatchObject({ lapseTold: true })
})
