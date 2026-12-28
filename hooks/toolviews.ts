import type { EngineInterface } from 'claude-code'

import type { Owner, Waiter } from './records'
import { DEFAULT_EXPECTED_MIN, ownerKeyOf, queueOf } from './logic'
import type { HeldView, Who } from './logic'
import { readingsLine } from './resources'
import { fieldsOf } from './io'
import { layout, resLayout, snapshot } from './lockfs'
import { holderOf, legacyHolder, sameOwner, staleNow, tick } from './judge'
import { readWaiters } from './waiterfs'
import { labelOf, readNow, sessionCwd, validIds } from './probes'
import { volumeView, volumesOf } from './freespace'
import { NET_DISK_ID } from './disks'
import { leaseRows } from './leasestatus'
import type { LeaseRow } from './leasestatus'
import { ownerOfLease } from './leaseviews'
import { isBridge } from './bridge'
import { holdKey, minutesOf } from './state'
import { ownerActiveText } from './owneractive'
import type { Ctx, Look } from './state'

// What the hardware_lock tool reads and answers: its input, its schema and description, and the views of holders,
// queues and status it answers with. tool.ts runs the actions.

/** The fields of a hardware_lock call, as the model sent them: each is checked where it is read. */
export type ToolInput = {
  action?: unknown; resources?: unknown; hardware?: unknown; reason?: unknown; expectedMinutes?: unknown; shareWithSubagents?: unknown
  /** Lease mode: exact amounts per resource id (a number in its unit, or "all"). */
  amounts?: unknown
  /** Lease mode: take every named resource whole (as 0.3 did). */
  exclusive?: unknown
  /** wait: how long this one call may wait. */
  maxWaitMinutes?: unknown
}

/** The fields of a hardware_lock call, read by name with no assumption about their types. */
export const toolInputOf = (e: object): ToolInput => {
  const f = fieldsOf(e)
  return {
    action: f.get('action'), resources: f.get('resources'), hardware: f.get('hardware'), reason: f.get('reason'), expectedMinutes: f.get('expectedMinutes'),
    shareWithSubagents: f.get('shareWithSubagents'), amounts: f.get('amounts'), exclusive: f.get('exclusive'), maxWaitMinutes: f.get('maxWaitMinutes'),
  }
}

/** The tool's answer to the model: `value` as JSON. */
export const answer = (value: Record<string, unknown>) => ({ result: JSON.stringify(value) })

/** What a release did: the ids freed, why others were not, whether the owner left the queue, what it still waits for in line after it made room, or an error for an unknown name. */
export type ReleaseReport = { released: string[]; problems: string[]; leftQueue: boolean; stillQueued?: string[]; error?: string }

/** What every action of the tool answers. */
export type ToolAnswer = ReturnType<typeof answer>

/**
 * The owner a call comes from: this session, and the subagent that made it ('' for the main loop).
 * @param agentId the event's `agentId`; anything but a string counts as the main loop
 * @throws when the engine cannot tell the session id
 */
export async function whoOf($: EngineInterface, agentId: unknown): Promise<Who> {
  return ({ sessionId: await $.session.id(), agentId: typeof agentId === 'string' ? agentId : '' })
}

/** A lock holder as the tool's answers show it. */
export const holderView = (resource: string, o: Owner, now: number) => ({
  resource, sessionId: o.sessionId, agentId: o.agentId || undefined, hardware: o.hardware, reason: o.reason,
  expectedEndAt: new Date(o.expectedEndAt).toISOString(), expectedMinutesLeft: Math.max(minutesOf(o.expectedEndAt - now), 0),
})

/** The rows of a refusal: each resource not had, with its holder, who is next in line for it, or why. */
export const heldRows = (held: readonly HeldView[], now: number): Record<string, unknown>[] =>
  held.map(h => h.holder ? { ...holderView(h.resource, h.holder, now), ...(h.note ? { note: h.note } : {}) } : h.note ? { resource: h.resource, note: h.note } : { resource: h.resource, queuedFor: { sessionId: h.queuedFor?.sessionId, agentId: h.queuedFor?.agentId || undefined, reason: h.queuedFor?.reason } })

/** What a refused owner may do, in one sentence: said by the tool. */
export const GO_ON_OR_WAIT = 'Go on with other ready work and be told, or, when nothing else is left, call action "wait": it needs no resources then and returns with the lease held.'
/** What a peek's answer is worth. */
export const SNAPSHOT = 'A snapshot, not a promise: nothing was taken or queued, and it can change at once. Expected ends are the holders\' own estimates. Use "acquire" to take it or queue, "wait" to stay until it is held.'

/** This owner's place in the queue of `ids` (0 first), or -1 when it is not in it or the list cannot be read. */
export async function placeInLine($: EngineInterface, look: Look, ids: readonly string[], who: Who): Promise<number> {
  try {
    const key = ownerKeyOf(who)
    return queueOf((await readWaiters($, look.l, look.now)).filter(w => w.resources.some(r => ids.includes(r))), look.now).findIndex(w => ownerKeyOf(w) === key)
  } catch { return -1 }
}

/** How many wait for any of `ids` before `who`: those ahead of its place, or all when it is not in line. A read: no entry is cleaned up. */
export async function waitersAhead($: EngineInterface, look: Look, ids: readonly string[], who: Who): Promise<number> {
  const line = queueOf((await readWaiters($, look.l, look.now, false)).filter(w => w.resources.some(r => ids.includes(r))), look.now)
  const at = line.findIndex(w => ownerKeyOf(w) === ownerKeyOf(who))
  return at < 0 ? line.length : at
}

/** The answer to a wait refused because its owner keeps something meanwhile (hold-and-wait): nobody could break the circle. */
export const keepsAnswer = (c: Ctx, who: Who, kept: readonly string[], ids: readonly string[]): ToolAnswer => {
  const full = [...new Set([...kept, ...ids])].sort().join(', ')
  const queued = c.s.waits.has(ownerKeyOf(who))
  const how = queued ? ` (action "release", resources ${JSON.stringify(kept)}: naming them keeps your place in line)` : ''
  return answer({
    acquired: false, queued, error: 'wait refused: this owner already holds hardware', holding: kept,
    note: `Waiting while holding could block for good: another owner may wait for what you hold. Release it first${how}, then wait for the full set in one call (${full}); or use "acquire" and go on working. A set shared by the main loop is the main loop's to release.`,
  })
}

/** The answer to a wait whose time is up: still in line at place `at` (0 first; -1: not known). */
export const timeoutAnswer = (who: Who, at: number, holders: readonly unknown[], waitedMs: number): ToolAnswer => {
  const place = at < 0 ? undefined : at + 1
  return answer({
    acquired: false, queued: true, place, waitersAhead: at < 0 ? undefined : at, waitedMinutes: minutesOf(waitedMs), holders,
    note: `Still queued${place === undefined ? '' : `, place ${place}`}. Call "wait" again: the place is kept (no resources needed). ${who.agentId ? 'If you end your turn you leave the queue.' : 'Or go on with other work: you are told when it is reserved for you.'}`,
  })
}

/** The answer to an acquire refused because others hold or are first in line for part of the set: the owner is queued. */
export async function heldAnswer($: EngineInterface, look: Look, who: Who, ids: readonly string[], held: readonly HeldView[]): Promise<ToolAnswer> {
  const ahead = await placeInLine($, look, ids, who)
  return answer({
    acquired: false,
    holders: heldRows(held, look.now),
    queued: true,
    waitersAhead: Math.max(ahead, 0),
    note: `Nothing was taken (all of the resources or none). This session is queued and will be told when all of them are free; do not poll and do not run the heavy command. ${GO_ON_OR_WAIT}`,
  })
}

/** One resource as status shows it: its holder (null when free), whether a stale holder is present, and its queue. */
export type ResourceRow = { id: string; label: string; holder: Owner | null; isStale: boolean; waiters: Waiter[]; /** Lease mode: holders, ledger use and measurements. */ lease?: LeaseRow }

/**
 * Reads every resource lock, the queue, the 0.1.x lock and the load, for `who`.
 * @throws when the lock folder or the waiting list cannot be read
 */
export async function statusOf(c: Ctx, $: EngineInterface, who: Who) {
  const l = await layout(c, $)
  const now = await $.clock.now()
  tick(c, now)
  const all = await readWaiters($, l, now)
  const legacy = await legacyHolder(c, $, l)
  const rows: ResourceRow[] = []
  const ids = validIds(c)
  const leases = c.cfg.lockModel === 'leases' ? await leaseRows(c, $, l, ids, all) : new Map<string, LeaseRow>()
  for (const id of ids) {
    const snap = await snapshot($, resLayout(l, id))
    const lease = leases.get(id)
    const old = holderOf(c, snap, now)
    // In lease mode a bridge stands for the leases: the largest lease holder is named instead.
    const top = lease?.holders[0]
    const holder = isBridge(old) ? (top ? ownerOfLease(top.lease) : null) : old ?? (top ? ownerOfLease(top.lease) : null)
    rows.push({ id, label: labelOf(c, id), holder, isStale: staleNow(c, snap, now), waiters: queueOf(all.filter(w => w.resources.includes(id)), now), ...(lease ? { lease } : {}) })
  }
  const readings = await readNow(c, $, l, ['cpu', 'ram', 'gpu', 'vram'])
  const mounted = c.s.disks.filter(d => d.id !== NET_DISK_ID).flatMap(d => (l.isWindows ? d.letters.map(x => `${x}:/`) : d.mounts))
  const volumes = await volumesOf($, l.isWindows, mounted.length > 0 ? mounted : [await sessionCwd(c, $)])
  return { l, now, rows, legacy, readings, volumes, who }
}

/** One resource row of the status answer. */
const rowView = (c: Ctx, r: ResourceRow, who: Who, now: number) => ({
  resource: r.id, label: r.label !== r.id ? r.label : undefined,
  held: Boolean(r.holder),
  heldByYou: Boolean(r.holder && sameOwner(r.holder, who) && c.s.holds.has(holdKey(who, r.id))) || [...c.s.leases.values()].some(h => sameOwner(h.who, who) && r.id in h.lease.amounts),
  holder: r.holder ? holderView(r.id, r.holder, now) : undefined,
  ...(r.lease ? {
    capacity: r.lease.capacity, used: r.lease.used, counted: r.lease.counted, unit: r.lease.unit, measured: r.lease.measured !== undefined ? Math.round(r.lease.measured) : undefined,
    countedInFullFor: r.lease.olderWaits ? 'a waiter of a session before 0.4.10' : undefined,
    busiestLast3Min: r.lease.busiest !== undefined ? Math.round(r.lease.busiest) : undefined,
    ledgerOnly: r.lease.ledgerOnly || undefined, overuse: r.lease.overuse || undefined,
    holders: r.lease.holders.map(h => ({ ...holderView(r.id, ownerOfLease(h.lease), now), amount: h.amount, counted: h.counted < h.amount ? h.counted : undefined, exclusive: h.lease.exclusive.includes(r.id) || undefined })),
  } : {}),
  waiters: r.waiters.map(w => ({ sessionId: w.sessionId, agentId: w.agentId || undefined, resources: w.resources, reason: w.reason, waitingMinutes: minutesOf(now - w.registeredAt) })),
})

/** The tool's description, as the model reads it. */
export const TOOL_DESCRIPTION =
  'Machine-wide leases for the hardware heavy local jobs compete for, shared by every Claude Code session on this computer. Resources: cpu, ram, gpu, vram, device (attached boards, phones, emulator USB) and one lock per physical disk (disk-<id>; aliases "disk:D:", "disk:/mnt/x", "disk" for the disk of the working directory, "disks", "all"). ' +
  'Benchmarks, GPU and training jobs, stress tests, emulators, flashing, disk-heavy copies and archives, and builds and full test suites are locked automatically by a hook around Bash and PowerShell: a foreground command takes what it needs and releases it when it ends, a background command keeps it until you release it, and a command whose resources are held by another owner waits a few seconds, then is refused with the holders named and its owner queued: the hardware is reserved for the owner when it frees, so retry the command later (a subagent should do other ready work meanwhile). ' +
  'Call this tool with action "acquire" (resources, reason, expectedMinutes) for a long run that spans several commands, or to queue for resources that are held: all of the resources are taken or none, and when none are taken the session is queued and told when all are free (do other ready work, do not poll). ' +
  'Action "peek" (same inputs) says whether that would be granted now, who holds it and how much would fit, and takes nothing. Action "wait" (same inputs; none needed when already queued) is for when no other work is left: the call stays open until the set is held, at most 9 minutes, then answers with the place in line, which is kept for the next "wait"; it is refused while you hold something. ' +
  'Action "release" (optional resources) frees what you took; locks are also released when the session ends and taken over if the holder stops responding. Action "status" shows every resource, its holder and waiters, the disks found and live load readings. ' +
  'Each agent owns its own locks; acquire with shareWithSubagents: true for a main-loop run that subagents carry out. The old "hardware" label still works and maps to resources.'

/** The tool's description in lease mode (lockModel leases), as the model reads it. */
export const TOOL_DESCRIPTION_LEASES =
  'Machine-wide weighted leases for the hardware heavy local jobs compete for, shared by every Claude Code session on this computer. Resources: cpu (cores), ram (MiB), gpu and vram (GPU 0 compute in load units of 100, and memory in MiB; gpu-<i>/vram-<i> for others), device, and one per physical disk (disk-<id>, load units of 100; aliases "disk:D:", "disk:/mnt/x", "disk", "disks", "all"). Jobs share a resource while their amounts fit its capacity and the measured use. ' +
  'Benchmarks, GPU jobs, stress tests, emulators, flashing, disk-heavy copies, builds and full test suites take a lease sized for them automatically around Bash and PowerShell: a foreground command releases it when it ends, a background command keeps it until you release it, and a command that does not fit waits a few seconds, then is refused with the holders named (and, for a build, a -j that fits) and its owner queued; retry later. ' +
  'Call this tool with action "acquire" for a run that spans several commands, or to queue: with resource names only it takes the default share (cpu 1 core, ram and vram 25 %, gpu compute 50 %, disk 25 %, a device whole), with "amounts" exact figures, with "exclusive": true every named resource whole (as 0.3 did). All or none; when it does not fit the session is queued and told when it is reserved (do other ready work, do not poll). ' +
  'Only the granted amounts are yours: other jobs may be admitted beside them, so a job that grows beyond its share after that can run short; acquire with amounts or exclusive when it needs more (an answer notes measured use beyond your share). A held lease cannot grow: release it, then acquire the larger one. ' +
  'Action "peek" (same inputs) says whether that would be granted now, who holds it and how much would fit, and takes nothing. Action "wait" (same inputs; none needed when already queued) is for when no other work is left: the call stays open until the set is held, at most 9 minutes, then answers with the place in line, which is kept for the next "wait"; it is refused while you hold something. ' +
  'Action "release" (optional resources) frees what you took; leases are also released when the session ends and reclaimed if the holder stops responding. Action "status" shows each resource\'s capacity, what is granted (used), what of it counts for admission (counted: the idle part of an older SSD share does not) and measured, its holders with their amounts, and its waiters. ' +
  'Each agent owns its own leases; acquire with shareWithSubagents: true for a main-loop run that subagents carry out.'

/** The tool's input schema. */
export const TOOL_SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['acquire', 'peek', 'wait', 'release', 'status'], description: 'acquire before a long run or to queue, peek to ask whether that would be granted now (takes nothing), wait to stay in line within the call until it is held, release when it is done, status to look.' },
    resources: { type: 'array', items: { type: 'string' }, description: 'acquire/release: resource ids or aliases: cpu, ram, gpu, vram, device, disk-<id>, "disk:D:", "disk" (disk of the working directory), "disks", "all". Release defaults to everything this agent took.' },
    hardware: { type: 'string', description: 'acquire: a short label of the run (shown to others); an old-style label without resources and amounts maps to resources.' },
    reason: { type: 'string', description: 'acquire: what the run is, a short sentence (shown to waiting sessions).' },
    expectedMinutes: { type: 'number', minimum: 1, description: `acquire: how long you expect to hold it, in minutes (default ${DEFAULT_EXPECTED_MIN}).` },
    shareWithSubagents: { type: 'boolean', description: 'acquire, main loop only: its subagents are covered by these locks too (default: each agent owns its own).' },
    amounts: { type: 'object', additionalProperties: { anyOf: [{ type: 'number', exclusiveMinimum: 0 }, { type: 'string', enum: ['all'] }] }, description: 'acquire, lease mode: exact amounts per resource id in its unit (cpu cores, ram/vram MiB, gpu/disk load units of 100), or "all" (as is the full capacity of cpu, gpu or a disk); resources not listed take the default share.' },
    exclusive: { type: 'boolean', description: 'acquire, lease mode: take every named resource whole, as 0.3 did (default: a share).' },
    maxWaitMinutes: { type: 'number', exclusiveMinimum: 0, description: 'wait: how long this one call may wait, in minutes (default and most: 9); then it answers with the place in line, which is kept for the next wait.' },
  },
  required: ['action'],
}


/** The tool's `status` answer for `who`: every resource, the 0.1.x lock, the disks and the load. */
export async function statusAnswer(c: Ctx, $: EngineInterface, who: Who): Promise<ToolAnswer> {
  const st = await statusOf(c, $, who)
  return answer({
    resources: st.rows.map(r => rowView(c, r, who, st.now)),
    legacyLock: st.legacy ? holderView('all', st.legacy, st.now) : undefined,
    disks: c.s.disks.map(d => ({ id: d.id, label: d.label })), disksDetected: !c.s.disksFailed,
    owner: ownerActiveText(c, st.now), load: readingsLine(st.readings),
    freeSpace: st.volumes.map(v => volumeView(v, c.cfg.minFreeDiskGiB)),
  })
}
