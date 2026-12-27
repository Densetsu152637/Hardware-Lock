import type { EngineInterface } from 'claude-code'

import type { Owner } from './records'
import { holderText, queueOf } from './logic'
import { sortIds } from './resources'
import { PANE, PANE_TITLE, showLocks } from './pane'
import type { LockView, PaneHolder, PaneOwner } from '../types'
import { leaseRows } from './leasestatus'
import type { LeaseRow } from './leasestatus'
import { ownerOfLease } from './leaseviews'
import { BRIDGE_SESSION } from './bridge'
import { agentNameOf } from './agents'
import { messageOf } from './io'
import { layout, resLayout, snapshot } from './lockfs'
import { holderOf, legacyHolder, staleNow, tick } from './judge'
import { readWaiters } from './waiterfs'
import { labelOf, validIds } from './probes'
import { busyStatus } from './ownerbusy'
import { holdKey, minutesOf } from './state'
import type { Ctx } from './state'

// The status line and the live locks pane: what this session holds or waits for, and every lock on the machine.

const PANE_REFRESH_MS = 5_000

/** Shows what this session holds or waits for in the status line, and beside it the owner's switch while it is on; redraws the pane. */
export function setStatus(c: Ctx, $: EngineInterface) {
  try {
    const mine = [...[...c.s.holds.values()].filter(h => h.pinned || h.refs > 0).map(h => h.id), ...[...c.s.leases.values()].flatMap(h => Object.keys(h.lease.amounts))]
    const waiting = [...c.s.waits.values()].flatMap(w => w.resources)
    const locks = mine.length > 0 ? `🔒 Hardware lock held: ${sortIds(mine).join(', ')}` : waiting.length > 0 ? `⏳ Waiting for hardware lock: ${sortIds(waiting).join(', ')}` : ''
    const owner = c.busy.sw.on ? `${busyStatus(c.busy.sw)}${c.cfg.lockModel === 'leases' ? '' : ' (not enforced here: lockModel mutex)'}` : ''
    $.ui.status([locks, owner].filter(Boolean).join(' · ') || undefined)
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
      await showLocks($, await readView(c, $))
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

/** How this session holds a lock of its own, for the pane, and whether the pane may release it (taken on purpose, unused). */
const holdMode = (c: Ctx, holder: Owner, id: string): { mode: string; canRelease: boolean } => {
  const h = c.s.holds.get(holdKey({ sessionId: holder.sessionId, agentId: holder.agentId }, id))
  return {
    mode: !h ? '' : h.reservedUntil > 0 ? 'reserved, not used yet' : h.refs > 0 ? 'a command is running' : h.pinned ? 'taken with the tool or by a background job' : '',
    canRelease: Boolean(h && h.pinned && h.refs === 0 && h.token === holder.token),
  }
}

/** How this session holds a lease, for the pane, and whether the pane may release it (pinned and unused). */
const leaseMode = (c: Ctx, leaseId: string): { mode: string; canRelease: boolean } => {
  const h = [...c.s.leases.values()].find(x => x.lease.leaseId === leaseId)
  if (!h) return { mode: '', canRelease: false }
  const mode = h.lease.kind === 'reservation' ? 'reserved, not used yet' : h.refs > 0 ? 'a command is running' : h.pinned ? 'taken with the tool or by a background job' : ''
  return { mode, canRelease: h.pinned && h.refs === 0 }
}

/** Where this session's subagents stand, by id; none when the engine cannot list them. */
async function agentStatuses($: EngineInterface): Promise<Map<string, string>> {
  try { return new Map((await $.agent.list()).map(a => [a.id, a.status])) } catch { return new Map() }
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
  const statuses = await agentStatuses($)
  const ownerOf = async (o: { sessionId: string; agentId: string; agentName?: string; unreadable?: boolean }): Promise<PaneOwner> => ({
    sessionId: o.sessionId, isThisSession: o.sessionId === me, agentId: o.agentId,
    agentName: o.agentName ?? (o.sessionId === me ? await agentNameOf(c, $, o.agentId) : undefined) ?? '',
    agentStatus: o.sessionId === me && o.agentId ? statuses.get(o.agentId) ?? '' : '',
    unreadable: o.unreadable,
  })
  const rows: LockView['rows'] = []
  const ids = validIds(c)
  const leases = c.cfg.lockModel === 'leases' ? await leaseRows(c, $, l, ids, all) : new Map<string, LeaseRow>()
  const paneHolder = async (o: Owner, how: { mode: string; canRelease: boolean }, amount?: number): Promise<PaneHolder> => ({
    ...(await ownerOf(o)), hardware: o.hardware, reason: o.reason, shared: o.shared, mode: how.mode, canRelease: how.canRelease,
    heldMinutes: Math.max(minutesOf(now - o.acquiredAt), 0), endsInMinutes: minutesOf(o.expectedEndAt - now), ...(amount !== undefined ? { amount } : {}),
  })
  for (const id of ids) {
    const snap = await snapshot($, resLayout(l, id))
    const old = holderOf(c, snap, now)
    const lease = leases.get(id)
    const holders = await Promise.all([
      ...(old && old.sessionId !== BRIDGE_SESSION ? [paneHolder(old, old.sessionId === me ? holdMode(c, old, id) : { mode: '', canRelease: false })] : []),
      ...(lease?.holders ?? []).map(h => paneHolder(ownerOfLease(h.lease), h.lease.sessionId === me ? leaseMode(c, h.lease.leaseId) : { mode: '', canRelease: false }, h.amount)),
    ])
    rows.push({
      id, label: labelOf(c, id), isStale: staleNow(c, snap, now), holders,
      ...(lease ? { used: lease.used, counted: lease.counted, capacity: lease.capacity, unit: lease.unit, ...(lease.measured !== undefined ? { live: lease.measured } : {}) } : {}),
      waiters: await Promise.all(queueOf(all.filter(w => w.resources.includes(id)), now).map(async w => ({
        ...(await ownerOf(w)), reason: w.reason, resources: w.resources, waitingMinutes: Math.max(minutesOf(now - w.registeredAt), 0),
      }))),
    })
  }
  return { at: now, rows, legacy: legacy ? holderText(legacy, now) : '', error: '' }
}

/** The pane's reading of the locks, or an empty one that says why they could not be read. */
async function readView(c: Ctx, $: EngineInterface): Promise<LockView> {
  try { return await paneView(c, $) } catch (err) { return { at: await $.clock.now(), rows: [], legacy: '', error: messageOf(err) } }
}
