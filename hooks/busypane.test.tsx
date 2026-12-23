import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { rig, runCommand, shell } from './harness'
import type { World } from './harness'
import { LEASES } from './leaserig'

// The switch's own pane: a widget on the desktop app that shows the state at a glance and toggles it, and one button
// when it is expanded. It is not the locks pane, and it opens unasked only where a surface has the widget seat.

const ID = 'hardware-lock-busy'
const WIDGET = {
  plugin: 'hardware-lock',
  component: 'Pane',
  requestId: ID,
  props: { title: 'PC use', isFocused: false, bodyColumns: 28, placement: 'widget', anchoredEdges: ['bottom', 'right'], scroll: { offset: 0, bodyRows: 4 }, view: {} },
} as const

type Mounted = { findAll: (q: { type: string }) => Promise<readonly { text?: string }[]> }
const texts = async (ui: Mounted): Promise<string> => (await ui.findAll({ type: 'Text' })).map(t => t.text ?? '').join('\n')
const labels = async (ui: Mounted): Promise<string[]> => (await ui.findAll({ type: 'Button' })).map(b => b.text ?? '')
const stateOf = (w: World): Record<string, unknown> | null => JSON.parse(w.files.get(`${w.root}/owner-busy.json`) ?? 'null')
const startOn = ($: Engine, surface: string) => $.session.start({ source: 'startup', cwd: '/repo', surface, isInteractive: true } as never)

const opened = (w: World) => w.opened ?? []

test('widget: shows the state at a glance and its button toggles the switch for the machine', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  const ui = await $.ui.mount({ ...WIDGET, surface: 'desktop' })
  expect(await texts(ui)).toContain('PC free')
  expect(await labels(ui)).toEqual(["I'm using the PC"])
  await ui.press({ key: 'busy:on' })
  await w.clock.settle()
  expect(stateOf(w)).toMatchObject({ on: true, cores: 4, gpuBlocked: true })
  expect(await texts(ui)).toContain('PC in use')
  expect(await texts(ui)).toContain('1 job · 4 cores · no GPU')
  expect(await labels(ui)).toEqual(["I'm done"])
  expect(w.statuses.at(-1)).toContain('Owner is using the PC')
  await ui.press({ key: 'busy:off' })
  await w.clock.settle()
  expect(stateOf(w)).toMatchObject({ on: false })
  expect(await texts(ui)).toContain('PC free')
  await ui.unmount()
})

test('widget: expanded, the pane is the state and one button', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await runCommand($, 'hwlock', 'busy on cores=2 gpu=allow')
  for (const placement of ['dock', 'inline', 'full'] as const) {
    const ui = await $.ui.mount({ ...WIDGET, surface: 'desktop', props: { ...WIDGET.props, bodyColumns: 60, placement } })
    expect(await labels(ui)).toEqual(["I'm done"])
    expect(await texts(ui)).toContain('2 cores')
    expect(await texts(ui)).toContain('graphics card allowed')
    await ui.unmount()
  }
  expect(stateOf(w)).toMatchObject({ on: true })
})

test('widget: follows a switch another session turned', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  const ui = await $.ui.mount({ ...WIDGET, surface: 'desktop' })
  expect(await texts(ui)).toContain('PC free')
  w.files.set(`${w.root}/owner-busy.json`, JSON.stringify({ v: 1, on: true, since: w.clock.now(), cores: 4, gpuBlocked: true }))
  await w.clock.advance(16_000)
  expect(await texts(ui)).toContain('PC in use')
  await ui.unmount()
})

test('widget: opens by itself as a widget on the desktop app, without the keyboard, and never the locks pane', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on, { start: false })
  await startOn($, 'desktop')
  await w.clock.settle()
  expect(opened(w)).toEqual([{ id: ID, placement: 'widget', focus: undefined }])
})

test('widget: does not open by itself on a surface without the widget seat', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on, { start: false })
  await startOn($, 'terminal')
  await w.clock.settle()
  expect(opened(w)).toEqual([])
})

// The test engine raises no `ui.close` for a person's close, so the record is written here as that close leaves it.
test('widget: closed by the person it stays closed in later sessions, until /hwlock busy widget', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on, { start: false })
  w.dirs.set(w.root, w.clock.now())
  w.files.set(`${w.root}/owner-busy.json`, JSON.stringify({ v: 1, on: false, since: 0, cores: 4, gpuBlocked: true, widgetClosed: true }))
  await startOn($, 'desktop')
  await w.clock.settle()
  expect(opened(w)).toEqual([])
  // Turning the switch does not bring it back, and keeps the choice.
  await runCommand($, 'hwlock', 'busy on')
  expect(opened(w)).toEqual([])
  expect(stateOf(w)).toMatchObject({ on: true, widgetClosed: true })
  expect(await runCommand($, 'hwlock', 'busy widget')).toContain('opened')
  expect(opened(w)).toEqual([{ id: ID, placement: 'widget', focus: undefined }])
  expect(stateOf(w)).toMatchObject({ on: true, widgetClosed: false })
})

test('widget: only the person turns the switch or brings the widget back by command', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  for (const args of ['busy on', 'busy off', 'busy widget']) expect(await runCommand($, 'hwlock', args, { kind: 'model' })).toContain('person at the keyboard')
  expect(stateOf(w)).toBeNull()
  expect(opened(w)).toEqual([])
  expect(await runCommand($, 'hwlock', 'busy status', { kind: 'model' })).toContain('off')
})

test('widget: a press does what its label says, whatever another window did meanwhile', LEASES, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  const ui = await $.ui.mount({ ...WIDGET, surface: 'desktop' })
  expect(await labels(ui)).toEqual(["I'm using the PC"])
  // Another window turns it on before this one's label is redrawn; the press here still means "on".
  const since = w.clock.now() - 60_000
  w.dirs.set(w.root, w.clock.now())
  w.files.set(`${w.root}/owner-busy.json`, JSON.stringify({ v: 1, on: true, since, cores: 4, gpuBlocked: true }))
  await ui.press({ key: 'busy:on' })
  await w.clock.settle()
  expect(stateOf(w)).toMatchObject({ on: true, since })
  await ui.unmount()
})
