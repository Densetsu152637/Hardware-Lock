import { atom, read, update } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import type { BusyView } from '../types'

// The pane of the owner's switch "I'm using the PC". It is not the locks pane: it has its own id, so it can sit as a
// widget on the desktop app while the locks pane stays closed. The small form shows the state at a glance with the
// button; expanded it is the same state in full sentences and the one button. busylive.ts reads the switch and hands
// it to showBusy, and answers the button (`ui.press`).

/** The pane's id, as the engine and the `ui.*` hooks know it. */
export const BUSY_PANE = 'hardware-lock-busy'
/** The pane's title. */
export const BUSY_TITLE = 'PC use'
/** The keys of the pane's one button, which the `ui.press` hook answers: the key says what the press asks for, as the label does. */
export const ON_KEY = 'busy:on'
export const OFF_KEY = 'busy:off'

const EMPTY: BusyView = { on: false, minutes: 0, cores: 0, gpuBlocked: true, damaged: false, enforced: true }
// Change the tag when the value's fields change: it declines what an earlier version stored.
const view = atom({ plugin: 'hardware-lock', key: 'busy' } as const, EMPTY, { shape: 'busy-1' })

const same = (a: BusyView, b: BusyView): boolean =>
  a.on === b.on && a.minutes === b.minutes && a.cores === b.cores && a.gpuBlocked === b.gpuBlocked && a.damaged === b.damaged && a.enforced === b.enforced

/** Shows a new reading of the switch in the pane; nothing is stored when it reads the same. Rejects when the store's update does. */
export async function showBusy($: EngineInterface, next: BusyView): Promise<void> {
  if (same(await read($, view), next)) return
  await update($, view, () => next)
}

const MINUTES_PER_HOUR = 60
const since = (m: number): string => (m < 1 ? 'just now' : m < MINUTES_PER_HOUR ? `${m} min` : `${Math.floor(m / MINUTES_PER_HOUR)} h ${String(m % MINUTES_PER_HOUR).padStart(2, '0')} min`)
const coresText = (n: number): string => `${n} core${n === 1 ? '' : 's'}`

/** The button's label: what a press does, in the owner's words. */
export const toggleLabel = (isOn: boolean): string => (isOn ? "I'm done" : "I'm using the PC")

/**
 * Hooks the pane's drawing (`ui.render` of the Pane component with this pane's id): the state in one line, its limits,
 * and the one button; a widget gets the short words, every other seat the full sentences.
 */
export function registerBusyPane(on: On): void {
  on('ui.render', { component: 'Pane', requestId: BUSY_PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const v = await read($, view)
    const isWidget = e.props.placement === 'widget'
    const head = v.on
      ? <Text bold color="yellow" wrap="truncate-end">{`🧑 PC in use · ${since(v.minutes)}`}</Text>
      : <Text bold color="green" wrap="truncate-end">✓ PC free</Text>
    const limits = isWidget
      ? `1 job · ${coresText(v.cores)} · ${v.gpuBlocked ? 'no GPU' : 'GPU allowed'}`
      : `One heavy job at a time, sized to at most ${coresText(v.cores)}; graphics card ${v.gpuBlocked ? 'refused' : 'allowed'}.`
    const idle = isWidget ? 'no limits' : 'Heavy jobs share the machine as usual.'
    return (
      <Box flexDirection="column">
        {head}
        <Text dimColor wrap={isWidget ? 'truncate-end' : 'wrap'}>{v.on ? limits : idle}</Text>
        {v.damaged ? <Text color="red" wrap={isWidget ? 'truncate-end' : 'wrap'}>{isWidget ? '⚠ record damaged: off' : '⚠ The saved switch is damaged and counts as off; a press writes it anew.'}</Text> : null}
        {v.enforced ? null : <Text color="red" wrap={isWidget ? 'truncate-end' : 'wrap'}>{isWidget ? '⚠ not enforced here' : '⚠ Not enforced in this session: its lockModel is mutex.'}</Text>}
        <Button key={v.on ? OFF_KEY : ON_KEY} {...(v.on ? { variant: 'primary' as const } : {})} label={toggleLabel(v.on)} onPress={() => undefined} />
        {isWidget ? null : <Text dimColor wrap="wrap">Limits: /hwlock busy on cores=N gpu=allow|block</Text>}
      </Box>
    )
  })
}
