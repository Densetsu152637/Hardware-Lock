import type { EngineInterface, EventName, EventResult, Hook, PluginOptions } from 'claude-code'

import { parseWaiter } from './records'
import { POLL_MS, ownerKeyOf, waiterPath } from './logic'
import type { Who } from './logic'
import { compileRules, parseUserRules } from './resources'
import { parseShares } from './demand'
import { parseCapacityOption } from './capacity'
import { PANE, REFRESH_KEY, RELEASE_PREFIX } from './pane'
import { TOAST_BRIEF_MS, TOAST_ERROR_MS, TOAST_WARN_MS, exists, listDir, messageOf, numberOption, toast } from './io'
import { layout, readOwner, releaseLock, resLayout, snapshot } from './lockfs'
import { holderOf, sameOwner, tick } from './judge'
import { readWaitersSettled, writeWaiter } from './waiterfs'
import { detectDisks } from './probes'
import { refreshPane, setStatus, startPane, stopPane } from './panelive'
import { ensureHeartbeat, releaseHold } from './holds'
import { releaseAgent, startPoll, stopPoll } from './waiting'
import { endLeases, ensureLeaseBeat, giveUp } from './leasehold'
import { NOT_FREED } from './leasetool'
import { stopSampler } from './sampler'
import { scanLeases } from './leasefs'
import { v2Of } from './ledgerguard'
import { bridgeIdsFor } from './bridge'
import { TOOL_DESCRIPTION, TOOL_DESCRIPTION_LEASES, TOOL_SCHEMA } from './toolviews'
import { OWNER_ACTIVE_DEFAULTS } from './owneractive'
import { COMMAND, DEFAULT_MIN_FREE_DISK_GIB, DEFAULT_THRESHOLDS, LEASE_DEFAULTS, freshState, holdKey } from './state'
import type { Ctx, Look } from './state'

// The session's life: register (a reset and the options), session start and end, turns, and the pane's buttons.

type Args<E extends EventName> = Parameters<Hook<E>>

/**
 * Resets the Ctx in place for a register: a second register in the same module (a reload) stops the old timers, and
 * lock work still running gives back what it takes (the generation moves on). The pane's timer stops too.
 */
export const resetCtx = (c: Ctx) => {
  c.s.heartbeat?.cancel(); c.s.poll?.cancel(); c.s.ticker?.cancel(); c.s.leaseBeat?.cancel(); c.s.learnBeat?.cancel(); c.s.sampler?.cancel()
  c.generation++
  c.s = freshState()
  c.layoutCache = null
  c.agentNames.clear()
  stopPane(c)
  c.pane.busy = false
}

/** A percentage option from 1 to 100, else `fallback`. */
const percentOption = (v: unknown, fallback: number): number => {
  const n = numberOption(v, fallback)
  return n >= 1 && n <= 100 ? n : fallback
}

/**
 * Reads the mod's options into the Ctx: enforce, lockBuilds, resourcePatterns (invalid entries kept to report), lockRoot,
 * the load thresholds (enforced margins in lease mode), and the lease-mode options: lockModel, capacity, defaultShares,
 * adjustJobs, diskMaxUtil, gpuMaxUtil, cpuMaxUtil, cpuMarginCores and learn; the owner's reserve and the low priority.
 */
export const applyOptions = (c: Ctx, options: PluginOptions) => {
  const enforce = String(options.enforce ?? 'deny')
  c.cfg.enforce = enforce === 'warn' || enforce === 'off' ? enforce : 'deny'
  c.cfg.builds = String(options.lockBuilds ?? 'on') !== 'off'
  const user = parseUserRules(String(options.resourcePatterns ?? ''))
  c.cfg.rules = compileRules(user.rules)
  const caps = parseCapacityOption(String(options.capacity ?? ''))
  const shares = parseShares(String(options.defaultShares ?? ''))
  c.cfg.invalid = [...user.invalid, ...caps.invalid, ...shares.invalid]
  c.cfg.capacity = caps.overrides
  c.cfg.shares = shares.shares
  c.cfg.lockModel = String(options.lockModel ?? LEASE_DEFAULTS.lockModel) === 'leases' ? 'leases' : 'mutex'
  c.cfg.adjustJobs = String(options.adjustJobs ?? 'off') === 'on'
  c.cfg.learn = String(options.learn ?? 'on') !== 'off'
  c.cfg.diskMaxUtil = percentOption(options.diskMaxUtil, LEASE_DEFAULTS.diskMaxUtil)
  c.cfg.gpuMaxUtil = percentOption(options.gpuMaxUtil, LEASE_DEFAULTS.gpuMaxUtil)
  c.cfg.cpuMaxUtil = percentOption(options.cpuMaxUtil, LEASE_DEFAULTS.cpuMaxUtil)
  c.cfg.cpuMarginCores = numberOption(options.cpuMarginCores, LEASE_DEFAULTS.cpuMarginCores)
  c.cfg.minFreeDiskGiB = numberOption(options.minFreeDiskGiB, DEFAULT_MIN_FREE_DISK_GIB)
  const reserve = String(options.ownerReserveCores ?? '').trim() === '' ? -1 : numberOption(options.ownerReserveCores, -1)
  c.cfg.ownerActive = {
    on: String(options.ownerActive ?? 'on') !== 'off', minutes: numberOption(options.ownerActiveMinutes, OWNER_ACTIVE_DEFAULTS.minutes),
    ...(reserve >= 0 ? { cores: Math.floor(reserve) } : {}),
  }
  const low = String(options.lowPriority ?? 'always')
  c.cfg.lowPriority = low === 'off' || low === 'on' ? low : 'always'
  c.cfg.lockRoot = String(options.lockRoot ?? '').trim()
  c.cfg.th = {
    minFreeRamPercent: numberOption(options.minFreeRamPercent, DEFAULT_THRESHOLDS.minFreeRamPercent),
    minFreeVramMiB: numberOption(options.minFreeVramMiB, DEFAULT_THRESHOLDS.minFreeVramMiB),
    maxCpuPercent: numberOption(options.maxCpuPercent, DEFAULT_THRESHOLDS.maxCpuPercent),
  }
}

/** Runs one start-up step; a failure is shown and the other steps still run. */
async function step($: EngineInterface, what: string, work: () => Promise<void>) {
  try { await work() } catch (err) { toast($, `Hardware Lock could not ${what} (${messageOf(err)}).`, TOAST_ERROR_MS) }
}

/** After a reload or resume: takes back the live locks whose records name this session's main loop. */
async function restoreHolds(c: Ctx, $: EngineInterface, look: Look, who: Who) {
  const names = (await listDir($, look.l.locks))?.filter(x => x.kind === 'dir').map(x => x.name) ?? []
  for (const id of names) {
    const snap = await snapshot($, resLayout(look.l, id))
    if (snap.owner && sameOwner(snap.owner, who) && holderOf(c, snap, look.now)) {
      c.s.holds.set(holdKey(who, id), { id, who, token: snap.owner.token, refs: 0, pinned: true, shared: snap.owner.shared, reservedUntil: 0 })
    }
  }
  if (c.s.holds.size > 0) ensureHeartbeat(c, $)
  await restoreLeases(c, $, look, who)
}

/** After a reload or resume: takes back the live leases whose records name this session's main loop, kept until released. */
async function restoreLeases(c: Ctx, $: EngineInterface, look: Look, who: Who) {
  const scan = await scanLeases(c, $, v2Of(look.l), look.now, false)
  if (scan.kind === 'failed') return
  for (const e of scan.active.filter(x => sameOwner(x.lease, who))) {
    c.s.leases.set(e.lease.leaseId, { name: e.name, who, lease: e.lease, refs: 0, pinned: true, bridges: bridgeIdsFor(Object.keys(e.lease.amounts)) })
  }
  if (c.s.leases.size > 0) ensureLeaseBeat(c, $)
}

/** After a reload or resume: puts this session's main loop back in line where its waiter file says it waited, not yet woken, for what it asked (a waiter without amounts waits for each resource whole). */
async function restoreWaits(c: Ctx, $: EngineInterface, look: Look, who: Who) {
  const list = await readWaitersSettled($, look.l, look.now)
  const mine = (list.kind === 'read' ? list.waiters : []).filter(w => sameOwner(w, who) && !w.notifiedAt && w.resources.length > 0)
  for (const w of mine) {
    c.s.waits.set(ownerKeyOf(w), { who, resources: w.resources, hardware: w.hardware, reason: w.reason, registeredAt: w.registeredAt, askedAt: w.askedAt ?? look.now, lapseTold: w.lapseTold === true, agentName: w.agentName, ...(w.amounts ? { amounts: w.amounts } : {}), ...(w.jobs !== undefined ? { jobs: w.jobs } : {}) })
    startPoll(c, $)
  }
}

/**
 * `session.start`: registers the tool and /hwlock, starts the ticker and the first disk detection, picks up what this
 * session's main loop held or waited for before a reload, and keeps an open pane drawing. A failed step is toasted;
 * the rest still run.
 */
export async function onSessionStart(c: Ctx, $: EngineInterface, e: Args<'session.start'>[1], next: Args<'session.start'>[2]): Promise<EventResult<'session.start'>> {
  const r = await next(e)
  c.s.ended = false
  c.s.cwd = e.cwd
  await step($, 'register its tool', async () => {
    const description = c.cfg.lockModel === 'leases' ? TOOL_DESCRIPTION_LEASES : TOOL_DESCRIPTION
    const registered = await $.tool.register({ name: 'hardware_lock', description, inputSchema: TOOL_SCHEMA, isDeferred: false })
    if (registered && typeof registered.tool === 'string' && registered.tool) c.s.toolName = registered.tool
  })
  await step($, 'register /hwlock', async () => {
    await $.command.register({
      name: COMMAND,
      description: 'Hardware Lock: status shows every resource lock, its holder and waiters, the disks and the load; pane opens a live pane of who holds and waits for each lock, subagents included; release [resources] frees this session\'s locks; break [resources] force-clears locks held by OTHER sessions (user-only escape hatch); profiles [reset [class|baseline]] shows or clears the learned profiles (lease mode); busy [on|off|status|widget] is the owner\'s switch "I\'m using the PC": one heavy job at a time on limited cores and no graphics card lease, for every session',
      argumentHint: '[status | pane | release [resources] | break [resources] | profiles [reset [class|baseline]] | busy [on [cores=N] [gpu=block|allow] | off | status | widget]]',
      immediate: true,
    })
  })
  await step($, 'start', async () => {
    const now = await $.clock.now()
    c.s.ticker?.cancel()
    tick(c, now)
    c.s.ticker = $.clock.every(POLL_MS, () => { void (async () => { await $.session.id(); tick(c, await $.clock.now()) })().catch(() => {}) })
  })
  await step($, 'start', async () => {
    const l = await layout(c, $)
    const me = await $.session.id()
    const now = await $.clock.now()
    // The first disk detection runs in the background: until it is done a drive letter locks as its own disk.
    void detectDisks(c, $, l, 'cached')
    // A reload or resume of the same session: pick up what its main loop held or waited for.
    const who: Who = { sessionId: me, agentId: '' }
    await restoreHolds(c, $, { l, now }, who)
    await restoreWaits(c, $, { l, now }, who)
    if (l.rejected) toast($, `Hardware Lock ignored the lockRoot option "${l.rejected}": it must be an absolute local path. Using ${l.root}.`, TOAST_ERROR_MS)
  })
  setStatus(c, $)
  // A reload while the pane stayed open: keep it up to date.
  try { if ((await $.ui.panes()).some(p => p.id === PANE)) startPane(c, $) } catch { /* no surface */ }
  if (c.cfg.invalid.length) toast($, `Hardware Lock ignored ${c.cfg.invalid.length} invalid resourcePatterns, capacity or defaultShares entr${c.cfg.invalid.length === 1 ? 'y' : 'ies'}.`, TOAST_WARN_MS)
  return r
}

/**
 * `session.end`: frees this session's locks and marks its waiter entries dead. The end gets little time, so it does one
 * rename per lock this session holds (each only if the record is its own, all at once) and one file write per waiter
 * entry; tombstones are swept by whoever comes next. Lock work still running when it comes gives back what it takes
 * (the generation moves on), and no timer starts again. Never throws.
 */
export async function onSessionEnd(c: Ctx, $: EngineInterface, e: Args<'session.end'>[1], next: Args<'session.end'>[2]): Promise<EventResult<'session.end'>> {
  const mine = [...c.s.holds.values()].filter(h => h.who.sessionId === e.sessionId)
  const leases = [...c.s.leases.values()].filter(h => h.who.sessionId === e.sessionId)
  const waits = [...c.s.waits.values()]
  c.generation++
  c.s.ended = true
  c.s.heartbeat?.cancel(); c.s.heartbeat = null
  c.s.leaseBeat?.cancel(); c.s.leaseBeat = null
  c.s.learnBeat?.cancel(); c.s.learnBeat = null
  stopSampler(c)
  stopPoll(c)
  c.s.holds.clear()
  c.s.leases.clear()
  c.s.waits.clear()
  // A clear ends the conversation but not the process: its ticker goes on.
  if (e.reason !== 'clear') { c.s.ticker?.cancel(); c.s.ticker = null; stopPane(c) }
  try {
    const l = await layout(c, $)
    await endLeases($, l, leases)
    await Promise.all(mine.map(async h => {
      const rl = resLayout(l, h.id)
      const owner = await readOwner($, rl.owner)
      if (owner && owner.token === h.token) await releaseLock($, rl, 'quick')
    }))
    await Promise.all(waits.map(async w => {
      const path = waiterPath(l, ownerKeyOf(w.who))
      const file = (await exists($, path)) ? parseWaiter(String(await $.fs.read(path))) : null
      if (file) await writeWaiter($, l, { ...file, heartbeatAt: 0 })
    }))
  } catch { /* ending anyway; a lock left behind goes stale and is taken over */ }
  return next(e)
}

/**
 * `ui.press` on the pane: its Refresh and Release buttons. Release frees one lock this session took on purpose (with
 * the tool, for a background job, or reserved for it) and toasts the outcome; a lock a running command uses is freed
 * when that command ends. Any other press goes on.
 */
export async function onPress(c: Ctx, $: EngineInterface, e: Args<'ui.press'>[1], next: Args<'ui.press'>[2]): Promise<EventResult<'ui.press'>> {
  if (e.element === REFRESH_KEY) { void refreshPane(c, $); return { element: e.element } }
  if (!e.element.startsWith(RELEASE_PREFIX)) return next(e)
  const [agentId = '', id = ''] = e.element.slice(RELEASE_PREFIX.length).split('|')
  const who = { sessionId: await $.session.id(), agentId }
  const lease = [...c.s.leases.values()].find(x => x.pinned && x.refs === 0 && x.who.agentId === agentId && id in x.lease.amounts)
  if (lease) {
    const outcome = await giveUp(c, $, lease, [id])
    toast($, outcome === 'released' ? `Released ${id} (Hardware Lock).` : `${id}: ${NOT_FREED[outcome]} (Hardware Lock).`, TOAST_BRIEF_MS)
    setStatus(c, $)
    return { element: e.element }
  }
  const h = c.s.holds.get(holdKey(who, id))
  if (h && h.pinned) {
    const outcome = await releaseHold(c, $, h, { kind: 'on-purpose' })
    const text = outcome === 'released' ? `Released ${id} (Hardware Lock).` : outcome === 'deferred' ? `${id} is in use by a running command: it is released when that command ends (Hardware Lock).` : `Could not release ${id} (Hardware Lock).`
    toast($, text, TOAST_BRIEF_MS)
  } else {
    toast($, `${id} is not held by this session on purpose any more (Hardware Lock).`, TOAST_BRIEF_MS)
  }
  setStatus(c, $)
  return { element: e.element }
}

/** `ui.close`: closing the locks pane stops its redraws. */
export const onClose = (c: Ctx, e: Args<'ui.close'>[1], next: Args<'ui.close'>[2]) => {
  if (e.id === PANE) stopPane(c)
  return next(e)
}

/** `turn.start`: notes the main loop's running turn, so a wake-up becomes a note rather than a prompt. */
export const onTurnStart = (c: Ctx, e: Args<'turn.start'>[1], next: Args<'turn.start'>[2]) => {
  if (e.agentId === undefined) c.s.mainTurn = e.turnId
  return next(e)
}

/**
 * `turn.complete`: the main loop's turn ended; or a subagent's, which is one run of its loop: the subagent then holds
 * nothing and waits for nothing, whatever it left running or queued (freed detached). turn.complete, not agent.report:
 * engines before 2.1.335 have no agent.report and refuse to load a module that hooks it.
 */
export function onTurnComplete(c: Ctx, $: EngineInterface, e: Args<'turn.complete'>[1], next: Args<'turn.complete'>[2]) {
  if (e.agentId === undefined) c.s.mainTurn = ''
  // Detached: the end is not held up by this session's chain of lock work, and the hook's budget is not spent on it.
  else void releaseAgent(c, $, e.agentId).catch(() => { /* its locks go stale and are taken over */ })
  return next(e)
}
