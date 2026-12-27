import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { MUTEX, bash, rig, shell } from './harness'
import { LEASES, machineIs } from './leaserig'
import { lowered } from './lowpriority'

// Admitted commands start below normal priority: the statement in front, and when the command runs as written instead.

const BUILD = 'cargo build --message-format "json render" 2>&1 | tail -5; exit 3'

/** The engine's permission decision for a command, by its text. */
const decides = (on: On, decision: (command: string) => 'allow' | 'ask' | 'deny'): void => {
  on('tool.check', (_$, e) => ({ decision: decision(String((e.input as { command?: string }).command)) }) as never)
}

test('the command follows unchanged; PowerShell text that must stay first is not touched', () => {
  for (const s of ['Bash', 'PowerShell'] as const) expect(lowered(BUILD, s)?.endsWith(`; ${BUILD}`)).toBe(true)
  for (const c of ['param([int]$n) cargo build', '# note\nusing namespace System\ncargo build', '<# a #> [CmdletBinding()] param()', 'process { cargo build }']) expect(lowered(c, 'PowerShell')).toBeNull()
  expect(lowered('[Console]::Beep(); cargo build', 'PowerShell')).not.toBeNull()
})

test('leases: both shells and background runs are lowered; a command that takes no lease is not', LEASES, async ($, on) => {
  decides(on, () => 'allow')
  const seen = shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 2_048)
  await bash($, BUILD)
  await bash($, BUILD, 'PowerShell')
  await bash($, BUILD, 'Bash', { run_in_background: true })
  await bash($, 'git status')
  expect(seen.ran).toEqual([lowered(BUILD, 'Bash'), lowered(BUILD, 'PowerShell'), lowered(BUILD, 'Bash'), 'git status'])
})

test('mutex: admitted commands are lowered too', MUTEX, async ($, on) => {
  decides(on, () => 'allow')
  const seen = shell(on)
  machineIs(await rig($, on), 24, 65_536, 2_048)
  await bash($, BUILD)
  expect(seen.ran).toEqual([lowered(BUILD, 'Bash')])
})

test('a permission rule that covers only the command itself goes on working: it runs as written', LEASES, async ($, on) => {
  decides(on, c => (c.startsWith('cargo') ? 'allow' : 'ask'))
  const seen = shell(on)
  machineIs(await rig($, on), 24, 65_536, 2_048)
  expect((await bash($, BUILD)).context?.join()).toContain('ran at normal priority: your permission rules')
  expect(seen.ran).toEqual([BUILD])
})

for (const [written, changed] of [['ask', 'allow'], ['allow', 'ask'], ['deny', 'allow'], ['ask', 'deny']] as const) {
  test(`always: where the engine answers ${written} for the command and ${changed} for the longer text, no question is lost or added`, LEASES, async ($, on) => {
    const put: string[] = []
    on('tool.check', (_$, e) => {
      const command = String((e.input as { command?: string }).command)
      if (e.tool_use_id !== undefined) { put.push(command); return { decision: 'allow' } as never }
      return { decision: command === 'cargo build' ? written : changed } as never
    })
    shell(on)
    machineIs(await rig($, on), 24, 65_536, 2_048)
    const said = (await bash($, 'cargo build')).context?.join() ?? ''
    expect(put).toEqual(['cargo build'])
    expect(said.includes('your permission rules')).toBe(written === 'allow')
  })
}

test('no permission answer, or lowPriority off: the command runs as written', { options: { lockModel: 'leases', lowPriority: 'off' } }, async ($, on) => {
  decides(on, () => 'allow')
  const seen = shell(on)
  machineIs(await rig($, on), 24, 65_536, 2_048)
  await bash($, BUILD)
  expect(seen.ran).toEqual([BUILD])
})

test('an engine that cannot be asked: the command runs as written', LEASES, async ($, on) => {
  on('tool.check', () => { throw new Error('no such event') })
  const seen = shell(on)
  machineIs(await rig($, on), 24, 65_536, 2_048)
  await bash($, BUILD)
  expect(seen.ran).toEqual([BUILD])
})

test('owner active: a build that would use every core is bounded to the cores left, one that says its count is not', LEASES, async ($, on) => {
  decides(on, () => 'allow')
  const seen = shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 2_048)
  await bash($, 'cargo build')
  w.answers.readings = JSON.stringify({ ...JSON.parse(w.answers.readings ?? '{}'), idleMs: 0 })
  await w.clock.advance(11_000)
  await bash($, 'cargo build')
  await bash($, 'cargo build -j 3')
  expect(seen.ran).toEqual(['cargo build', '[ "${CARGO_BUILD_JOBS:-0}" -ge 1 ] 2>/dev/null && [ "$CARGO_BUILD_JOBS" -le 20 ] || export CARGO_BUILD_JOBS=20; cargo build', 'cargo build -j 3'].map(x => lowered(x, 'Bash')))
})

test('owner active: where a rule allows only the command itself, neither change is made', LEASES, async ($, on) => {
  decides(on, c => (c.startsWith('cargo') ? 'allow' : 'ask'))
  const seen = shell(on)
  const w = await rig($, on)
  machineIs(w, 24, 65_536, 2_048)
  w.answers.readings = JSON.stringify({ ...JSON.parse(w.answers.readings ?? '{}'), idleMs: 0 })
  await bash($, 'cargo build')
  expect(seen.ran).toEqual(['cargo build'])
})
