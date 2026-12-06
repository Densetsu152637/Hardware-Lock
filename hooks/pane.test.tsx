import { expect, test } from 'claude-code/testing'

import { addWaiter, holdAs, lock, rig, runCommand, shell, start } from './harness'

const PANE = {
  plugin: 'hardware-lock',
  component: 'Pane',
  requestId: 'hardware-locks',
  props: { title: 'Hardware locks', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const

const texts = async (ui: { findAll: (q: { type: string }) => Promise<readonly { text?: string }[]> }): Promise<string> =>
  (await ui.findAll({ type: 'Text' })).map(t => t.text ?? '').join('\n')

test('pane: names the holder of each lock by session and subagent, and the waiters', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await start($)
  w.agents.push({ id: 'ag-1', status: 'running', description: 'Run the benchmarks', type: 'Explore' })
  await lock($, { action: 'acquire', resources: ['gpu'], reason: 'bench sweep', agentId: 'ag-1' })
  holdAs(w, 'other-session-123', 0, { agentId: 'ag-9', agentName: 'Train the model (general-purpose)', reason: 'training' }, 'cpu')
  addWaiter(w, 'waiting-session', w.clock.now() - 3 * 60_000, w.clock.now(), ['cpu'])

  expect(await runCommand($, 'hwlock', 'pane')).toContain('opened')
  await w.clock.advance(6_000)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const all = await texts(ui)
    expect(all).toContain('🔒 gpu')
    expect(all).toContain('this session · subagent "Run the benchmarks (Explore)"')
    expect(all).toContain('bench sweep')
    expect(all).toContain('🔒 cpu')
    expect(all).toContain('session other-se · subagent "Train the model (general-purpose)"')
    expect(all).toContain('waiting 3m: session waiting- · main loop')
    expect(all).toContain('Free: ')
    await ui.unmount()
  }
  // The record on disk carries the subagent's name, so other sessions' panes can show it too.
  expect(JSON.parse(w.files.get(`${w.locks}/gpu/owner.json`) ?? '{}').agentName).toBe('Run the benchmarks (Explore)')
})

test('pane: says so when nothing is held', async ($, on) => {
  shell(on)
  const w = await rig($, on)
  await start($)
  await runCommand($, 'hwlock', 'pane')
  await w.clock.advance(6_000)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await texts(ui)).toContain('No locks held.')
  await ui.unmount()
})
