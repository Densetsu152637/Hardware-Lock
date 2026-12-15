import type { EngineInterface } from 'claude-code'

import { holderText, queueOf } from './logic'
import { sortIds } from './resources'
import { PANE, PANE_TITLE, showLocks } from './pane'
import type { LockView, PaneOwner } from '../types'
import { agentNameOf } from './agents'
import { messageOf } from './io'
import { layout, resLayout, snapshot } from './lockfs'
import { holderOf, legacyHolder, staleNow, tick } from './judge'
import { readWaiters } from './waiterfs'
import { labelOf, validIds } from './probes'
import { holdKey } from './state'
import type { Ctx } from './state'

// The status line and the live locks pane: what this session holds or waits for, and every lock on the machine.

const PANE_REFRESH_MS = 5_000

/** Shows what this session holds or waits for in the status line, and redraws the pane. */
export function setStatus(c: Ctx, $: EngineInterface) {
  try {
    const mine = [...c.s.holds.values()].filter(h => h.pinned || h.refs > 0).map(h => h.id)
    const waiting = [...c.s.waits.values()].flatMap(w => w.resources)
    $.ui.status(mine.length > 0 ? `🔒 Hardware lock held: ${sortIds(mine).join(', ')}` : waiting.length > 0 ? `⏳ Waiting for hardware lock: ${sortIds(waiting).join(', ')}` : undefined)
  } catch { /* no status line on this surface */ }
  void refreshPane(c, $)
}

/** Reads the locks again and redraws the pane; a call while one runs makes it run once more after. Nothing while the pane is closed. Never rejects. */
export async function refreshPane(c: Ctx, $: EngineInterface): Promise<void> {
  if (!c.pane.timer) return
  if (c.pane.busy) { c.pane.again = true; return }
  c.pane.busy = true
  try {
    do {
      c.pane.again = false
      let v: LockView
      try { v = await paneView(c, $) } catch (err) { v = { at: await $.clock.now(), rows: [], legacy: '', error: messageOf(err) } }
      await showLocks($, v)
    } while (c.pane.again)
  } catch { /* the next tick tries again */ } finally { c.pane.busy = false }
}

/** Starts redrawing the pane every PANE_REFRESH_MS, and redraws it now. */
export function startPane(c: Ctx, $: EngineInterface): void {
  if (!c.pane.timer) c.pane.timer = $.clock.every(PANE_REFRESH_MS, () => { void refreshPane(c, $) })
  void refreshPane(c, $)
}

/** Stops redrawing the pane. */
export function stopPane(c: Ctx): void { c.pane.timer?.cancel(); c.pane.timer = null }

/** Opens the locks pane and starts redrawing it. Returns the text /hwlock answers. Throws when the engine cannot open it */
export async function openPane(c: Ctx, $: EngineInterface): Promise<string> {
  const opened = await $.ui.open({ id: PANE, title: PANE_TITLE })
  startPane(c, $)
  return opened.isPlaced ? 'Hardware locks pane opened.' : `Hardware locks pane opened; it is not shown yet (${opened.reason ?? 'no room'}).`
}

/** What the locks pane shows: every resource, its holder (session and subagent) and its queue. No load readings. */
async function paneView(c: Ctx, $: EngineInterface): Promise<LockView> {
  const l = await layout(c, $)
  const me = await $.session.id()
  const now = await $.clock.now()
  tick(c, now)
  const all = await readWaiters($, l, now)
  const legacy = await legacyHolder(c, $, l)
  // Where this session's subagents stand; another session's are not ours to ask about.
  const statuses = new Map<string, string>()
  try { for (const a of await $.agent.list()) statuses.set(a.id, a.status) } catch { /* no agent list */ }
  const ownerOf = async (o: { sessionId: string; agentId: string; agentName?: string; unreadable?: boolean }): Promise<PaneOwner> => ({
    sessionId: o.sessionId, isThisSession: o.sessionId === me, agentId: o.agentId,
    agentName: o.agentName ?? (o.sessionId === me ? await agentNameOf(c, $, o.agentId) : undefined) ?? '',
    agentStatus: o.sessionId === me && o.agentId ? statuses.get(o.agentId) ?? '' : '',
    unreadable: o.unreadable,
  })
  const rows: LockView['rows'] = []
  for (const id of validIds(c)) {
    const snap = await snapshot($, resLayout(l, id))
    const holder = holderOf(c, snap, now)
    let mode = ''
    let canRelease = false
    if (holder && holder.sessionId === me) {
      const h = c.s.holds.get(holdKey({ sessionId: holder.sessionId, agentId: holder.agentId }, id))
      mode = !h ? '' : h.reservedUntil > 0 ? 'reserved, not used yet' : h.refs > 0 ? 'a command is running' : h.pinned ? 'taken with the tool or by a background job' : ''
      canRelease = Boolean(h && h.pinned && h.refs === 0 && h.token === holder.token)
    }
    rows.push({
      id, label: labelOf(c, id), isStale: staleNow(c, snap, now),
      holder: holder ? {
        ...(await ownerOf(holder)), hardware: holder.hardware, reason: holder.reason, shared: holder.shared, mode, canRelease,
        heldMinutes: Math.max(Math.round((now - holder.acquiredAt) / 60_000), 0), endsInMinutes: Math.round((holder.expectedEndAt - now) / 60_000),
      } : null,
      waiters: await Promise.all(queueOf(all.filter(w => w.resources.includes(id)), now).map(async w => ({
        ...(await ownerOf(w)), reason: w.reason, resources: w.resources, waitingMinutes: Math.max(Math.round((now - w.registeredAt) / 60_000), 0),
      }))),
    })
  }
  return { at: now, rows, legacy: legacy ? holderText(legacy, now) : '', error: '' }
}
