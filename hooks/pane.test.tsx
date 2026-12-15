import { expect, test } from 'claude-code/testing'

import { addWaiter, holdAs, lock, lockDir, rig, runCommand, shell, start, MUTEX } from './harness'

const PANE = {
  plugin: 'hardware-lock',
  component: 'Pane',
  requestId: 'hardware-locks',
  props: { title: 'Hardware locks', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

type Mounted = { findAll: (q: { type: string }) => Promise<readonly { text?: string; label?: string }[]> }
const texts = async (ui: Mounted): Promise<string> => (await ui.findAll({ type: 'Text' })).map(t => t.text ?? '').join('\n')

test('pane: names the holder of each lock by session and subagent, and the waiters', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await start($)
  w.agents.push({ id: 'ag-1', status: 'running', description: 'Run the benchmarks', type: 'Explore' })
  await lock($, { action: 'acquire', resources: ['gpu'], reason: 'bench sweep', agentId: 'ag-1' })
  holdAs(w, 'other-session-123', 0, { agentId: 'ag-9', agentName: 'Train the model (general-purpose)', reason: 'training' }, 'cpu')
  addWaiter(w, 'waiting-session', w.clock.now() - 3 * 60_000, w.clock.now(), ['cpu'])

  expect(await runCommand($, 'hwlock', 'pane')).toContain('opened')
  await w.clock.advance(6_000)

  for (const surface of ['terminal', 'desktop', 'mobile', 'vscode'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const all = await texts(ui)
    expect(all).toContain('🔒 2 held')
    expect(all).toContain(' (1 yours)')
    expect(all).toContain('⏳ 1 waiting')
    expect(all).toContain('This session')
    expect(all).toContain('Run the benchmarks (Explore)')
    expect(all).toContain(' ● running')
    expect(all).toContain('bench sweep')
    expect(all).toContain('Session other-se')
    expect(all).toContain('Train the model (general-purpose)')
    expect(all).toContain('Session waiting- › main loop')
    // Only this session's own deliberate lock can be released from the pane.
    expect(await ui.find({ type: 'Button', key: 'release|ag-1|gpu' } as never)).toBeDefined()
    expect(await ui.find({ type: 'Button', key: 'release|ag-9|cpu' } as never)).toBeUndefined()
    await ui.unmount()
  }
  expect(JSON.parse(w.files.get(`${w.locks}/gpu/owner.json`) ?? '{}').agentName).toBe('Run the benchmarks (Explore)')
})

test('pane: Release frees the lock and the pane follows', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await start($)
  await lock($, { action: 'acquire', resources: ['gpu'], reason: 'long run' })
  await runCommand($, 'hwlock', 'pane')
  await w.clock.advance(6_000)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await texts(ui)).toContain('long run')
  await ui.press({ key: 'release||gpu' })
  await w.clock.advance(6_000)
  expect(w.dirs.has(`${w.locks}/gpu`)).toBe(false)
  expect(w.toasts.some(t => t.startsWith('Released gpu'))).toBe(true)
  expect(await texts(ui)).toContain('✓ All free')
  await ui.unmount()
})

test('pane: groups by resource on request, and draws a glance as a widget', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await start($)
  holdAs(w, 'other-session-123', 0, { reason: 'training' }, 'cpu')
  await runCommand($, 'hwlock', 'pane')
  await w.clock.advance(6_000)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'mode:resource' })
  const all = await texts(ui)
  expect(all).toContain('🔒 cpu')
  expect(all).toContain('Session other-se')
  await ui.unmount()

  const widget = await $.ui.mount({ ...PANE, surface: 'desktop', props: { ...PANE.props, placement: 'widget' } })
  const glance = await texts(widget)
  expect(glance).toContain('🔒 1 held')
  expect(glance).toContain('cpu · main loop')
  expect(await widget.find({ type: 'Button' } as never)).toBeUndefined()
  await widget.unmount()
})

test('pane: says so when nothing is held', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await start($)
  await runCommand($, 'hwlock', 'pane')
  await w.clock.advance(6_000)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const all = await texts(ui)
  expect(all).toContain('✓ All free')
  expect(all).toContain('No session holds any hardware')
  await ui.unmount()
})

test('pane: a lock whose owner record cannot be read is held by an unknown session, not a session named "(unreadab"', MUTEX, async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await start($)
  w.dirs.set(w.root, w.clock.now())
  w.dirs.set(lockDir(w, 'cpu'), w.clock.now() - 10_000)
  w.files.set(`${lockDir(w, 'cpu')}/owner.json`, '{ not json')
  await runCommand($, 'hwlock', 'pane')
  await w.clock.advance(6_000)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  const all = await texts(ui)
  expect(all).toContain('Unknown session')
  expect(all).not.toContain('(unreadab')
  await ui.unmount()
})
