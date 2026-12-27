import { expect, test } from 'claude-code/testing'

import { SID, lock, rig, rowOf, runCommand, shell } from './harness'
import { LEASES, leaseAs, machineIs } from './leaserig'
import { TOOL_SCHEMA } from './toolviews'

const PANE = {
  plugin: 'hardware-lock', component: 'Pane', requestId: 'hardware-locks',
  props: { title: 'Hardware locks', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

// Lease mode (S9): status, /hwlock and the tool's answers show capacities, grants, measured use and every holder with
// its amount; the deprecated status holder stays; the input schema changes only additively; overruns are told.

test('contract 3: status carries the largest holder and every holder with its amount, capacity, use and unit', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  leaseAs(w, 'big', { cpu: 6 })
  await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'mine' })
  const cpu = rowOf(await lock($, { action: 'status' }), 'cpu')
  expect(cpu).toMatchObject({ held: true, heldByYou: true, capacity: 16, used: 8, unit: 'core', holder: { sessionId: 'big' } })
  expect(cpu?.holders.map((h: { sessionId: string; amount: number }) => [h.sessionId, h.amount])).toEqual([['big', 6], [SID, 2]])
})

test('contract 7: the tool input schema changes only additively', () => {
  const props = Object.keys(TOOL_SCHEMA.properties)
  expect(props.slice(0, 6)).toEqual(['action', 'resources', 'hardware', 'reason', 'expectedMinutes', 'shareWithSubagents'])
  expect(props.slice(6)).toEqual(['amounts', 'maxWaitMinutes', 'exclusive'])
  expect(TOOL_SCHEMA.required).toEqual(['action'])
  expect(TOOL_SCHEMA.properties.action.enum).toEqual(['acquire', 'peek', 'wait', 'release', 'status'])
})

test('/hwlock status shows granted of capacity, holders with amounts, and resources judged on the ledger alone', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  leaseAs(w, 'other', { cpu: 4, 'disk-1': 30 })
  const text = await runCommand($, 'hwlock', 'status')
  expect(text).toContain('4/16 core granted')
  expect(text).toContain('4 core: session other')
  expect(text).toContain('ledger only (no probe)')
  expect(text).toContain('lockModel=leases')
})

test('S9 overrun: measured use beyond a tool lease\'s share is told in the holder\'s next tool answer', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  expect((await lock($, { action: 'acquire', resources: ['ram'], reason: 'share' })).granted).toEqual({ ram: 7_373 })
  // The job grows to 10 000 MiB beyond the use measured at its admission.
  machineIs(w, 16, 32_768, 12_048)
  for (let i = 0; i < 4; i++) await w.clock.advance(30_000)
  const st = await lock($, { action: 'status' })
  expect(String(st.overrun)).toContain('exceeds your share 7373 of ram')
})

test('the pane shows each lease holder with its amount and the use of the capacity', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  leaseAs(w, 'other', { cpu: 4 })
  await lock($, { action: 'acquire', amounts: { cpu: 2 }, reason: 'mine' })
  await runCommand($, 'hwlock', 'pane')
  await w.clock.advance(6_000)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' } as never) as { findAll: (q: { type: string }) => Promise<readonly { text?: string }[]> }
  const all = (await ui.findAll({ type: 'Text' })).map(t => t.text ?? '').join(' | ')
  expect(all).toContain('6/16 core')
  expect(all).toContain('4 core · ')
  expect(all).toContain('2 core · mine')
})

test('S11: lease mode is the default: a names-only acquire with no options takes the default share', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  expect(await lock($, { action: 'acquire', resources: ['cpu'], reason: 'x' })).toMatchObject({ acquired: true, granted: { cpu: 1 } })
})
