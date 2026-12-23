import type { EngineInterface, EventName, EventResult, Hook, On } from 'claude-code'

import { POLL_MS } from './logic'
import { TOAST_BRIEF_MS, TOAST_WARN_MS, messageOf, toast } from './io'
import { layout } from './lockfs'
import { setStatus } from './panelive'
import { BUSY_PANE, BUSY_TITLE, OFF_KEY, ON_KEY, registerBusyPane, showBusy } from './busypane'
import { busyNote, changeBusy, readBusy } from './ownerbusy'
import type { BusyEdit, BusyRead, BusySwitch } from './ownerbusy'
import type { BusyRule } from './busygate'
import { PLUGIN, minutesOf } from './state'
import type { Ctx } from './state'

// The owner's switch in this session: reading it (at every admission, and on a timer so a switch another session
// turned shows here), turning it, and its widget's life. The record is the machine's; this session keeps only its last
// reading, for the text under the prompt and the pane.

type Args<E extends EventName> = Parameters<Hook<E>>

/** What a press or `/hwlock busy` changes of the switch; what is left out stays as stored. */
export type BusyChange = { on: boolean; cores?: number; gpuBlocked?: boolean }

/** Whether two readings put the same text under the prompt. */
const sameStatus = (a: BusySwitch, b: BusySwitch): boolean => a.on === b.on && a.cores === b.cores && a.gpuBlocked === b.gpuBlocked

/**
 * Reads the switch and brings this session up to it: its last reading, the text under the prompt when that changed,
 * the pane, and one toast per session about a damaged record. Never throws: an unreadable lock folder reads as off.
 */
export async function syncBusy(c: Ctx, $: EngineInterface): Promise<BusyRead> {
  try {
    const got = await readBusy($, await layout(c, $))
    const before = c.busy.sw
    c.busy.sw = got.sw
    c.busy.damaged = got.damaged
    if (got.damaged && !c.busy.warned) {
      c.busy.warned = true
      toast($, 'Hardware Lock: the saved "I\'m using the PC" switch is damaged and counts as off. /hwlock busy on or off writes it anew.', TOAST_WARN_MS)
    }
    if (!sameStatus(before, got.sw)) setStatus(c, $)
    const now = await $.clock.now()
    await showBusy($, { on: got.sw.on, minutes: got.sw.on ? Math.max(minutesOf(now - got.sw.since), 0) : 0, cores: got.sw.cores, gpuBlocked: got.sw.gpuBlocked, damaged: got.damaged, enforced: c.cfg.lockModel === 'leases' }).catch(() => undefined)
    return got
  } catch { return { sw: c.busy.sw, damaged: c.busy.damaged } }
}

/** The timer's read: skipped while the one before it has not answered (a stalled machine would pile them up). Never rejects. */
async function follow(c: Ctx, $: EngineInterface): Promise<void> {
  if (c.busy.following) return
  c.busy.following = true
  try { await syncBusy(c, $) } finally { c.busy.following = false }
}

/** The switch as an admission meets it, read now: null while it is off (or its record is damaged). Never throws. */
export async function busyRule(c: Ctx, $: EngineInterface): Promise<BusyRule | null> {
  const { sw } = await syncBusy(c, $)
  return sw.on ? { sw, note: busyNote(sw, await $.clock.now()) } : null
}

/** Stores a change of the record (made again on a newer record when another window wrote meanwhile) and brings this session up to it. Throws when the record could not be saved. */
async function store(c: Ctx, $: EngineInterface, edit: BusyEdit): Promise<BusySwitch> {
  const next = await changeBusy($, await layout(c, $), edit)
  await syncBusy(c, $)
  return next
}

/**
 * Turns the switch for the whole machine to what `change` says, whatever it was: turned on, it counts from now unless
 * it was on already (then nothing changes); a limit left out stays as it was last set. Jobs that run go on: the switch
 * only decides admissions. Turned off, waiters it barred are ordinary waiters again and are served at their sessions'
 * next look at the queue (within POLL_MS). Throws when it could not be saved.
 */
export function setBusy(c: Ctx, $: EngineInterface, change: BusyChange): Promise<BusySwitch> {
  return store(c, $, (cur, at) => ({
    ...cur, on: change.on, since: change.on ? (cur.on ? cur.since : at) : 0,
    cores: change.cores ?? cur.cores, gpuBlocked: change.gpuBlocked ?? cur.gpuBlocked,
  }))
}

/**
 * Opens the switch's pane, asking for the widget seat (a surface without one opens it as an ordinary pane), without
 * the keyboard. Returns the text /hwlock answers. Throws when the engine cannot open it.
 */
export async function openWidget($: EngineInterface): Promise<string> {
  const opened = await $.ui.open({ id: BUSY_PANE, title: BUSY_TITLE, placement: 'widget' })
  return opened.isPlaced ? 'The "I\'m using the PC" widget is opened.' : `The "I'm using the PC" widget is opened; it is not shown yet (${opened.reason ?? 'no room'}).`
}

/** `/hwlock busy widget`: the person wants the widget back, here and in later sessions. Throws when it cannot be saved or opened. */
export async function reopenWidget(c: Ctx, $: EngineInterface): Promise<string> {
  await store(c, $, cur => ({ ...cur, widgetClosed: false }))
  return openWidget($)
}

/**
 * At `session.start`, after the session's own start: reads the switch, starts following it, and on the desktop app (the
 * surface with the widget seat) opens its widget unless the person closed it. Elsewhere nothing opens unasked: a pane
 * there would take room from other panes. Never throws.
 */
export async function startBusy(c: Ctx, $: EngineInterface, surface: string | null): Promise<void> {
  try {
    c.busy.timer?.cancel()
    c.busy.timer = $.clock.every(POLL_MS, () => { void follow(c, $) })
    const got = await syncBusy(c, $)
    if (surface === 'desktop' && !got.sw.widgetClosed) await openWidget($)
  } catch { /* no surface, or no pane on it: the command still opens it */ }
}

/** At `session.end`: stops following the switch, unless the conversation was only cleared (the process goes on). */
export function stopBusy(c: Ctx, reason: string): void {
  if (reason === 'clear') return
  c.busy.timer?.cancel()
  c.busy.timer = null
}

/**
 * `ui.press` on the switch's pane: its one button turns the switch to what its label said (its key names that: on or
 * off), not to the opposite of whatever the record holds by then; a toast says what it is now.
 */
async function onToggle(c: Ctx, $: EngineInterface, e: Args<'ui.press'>[1], next: Args<'ui.press'>[2]): Promise<EventResult<'ui.press'>> {
  if (e.element !== ON_KEY && e.element !== OFF_KEY) return next(e)
  try {
    const sw = await setBusy(c, $, { on: e.element === ON_KEY })
    toast($, sw.on ? 'Hardware Lock: you are using the PC. One heavy job at a time until you switch it off.' : 'Hardware Lock: the PC is free for heavy jobs again.', TOAST_BRIEF_MS)
  } catch (err) { toast($, `Hardware Lock could not turn the switch (${messageOf(err)}).`, TOAST_WARN_MS) }
  return { element: e.element }
}

/** At `ui.close`: when the person closed the widget, it stays closed in later sessions until they ask for it again. Never throws. */
export async function noteClose(c: Ctx, $: EngineInterface, e: Args<'ui.close'>[1]): Promise<void> {
  if (e.id === BUSY_PANE && e.origin.kind === 'person') await store(c, $, cur => ({ ...cur, widgetClosed: true })).catch(() => undefined)
}

/**
 * Wires the switch's pane: its drawing and its button. A second call (a reload) stops the old timer first. The engine
 * takes one hook per event without a matcher, so register.ts calls startBusy, stopBusy and noteClose from the hooks the
 * session already has.
 */
export function registerBusy(on: On, c: Ctx): void {
  c.busy.timer?.cancel()
  c.busy.timer = null
  registerBusyPane(on)
  on('ui.press', { plugin: PLUGIN, requestId: BUSY_PANE }, ($, e, next) => onToggle(c, $, e, next))
}
