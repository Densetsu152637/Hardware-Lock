import type { EngineInterface, EventResult, Hook } from 'claude-code'

import { DEFAULT_EXPECTED_MIN, MAX_EXPECTED_MIN, ownerKeyOf, queueOf } from './logic'
import type { HeldView, Owner, Waiter, Who } from './logic'
import { legacyResources, readingsLine, resolveResources } from './resources'
import { fieldsOf, messageOf, strings, within } from './io'
import { layout, resLayout, snapshot } from './lockfs'
import { holderOf, legacyHolder, sameOwner, staleNow, tick } from './judge'
import { readWaiters } from './waiterfs'
import { labelOf, loadCheck, readNow, sessionCwd, validIds } from './probes'
import { setStatus } from './panelive'
import { releaseHold } from './holds'
import type { ReleaseOutcome } from './holds'
import { acquirePinned, busy } from './acquire-set'
import type { SetResult } from './acquire-set'
import type { TakeInfo } from './take'
import { leaveQueueFor, leaveQueueOnRelease, queueWithin, stopPoll } from './waiting'
import type { QueueAsk } from './waiting'
import { holdKey, minutesOf } from './state'
import type { Ctx, Hold, Look } from './state'

// The hardware_lock tool the model calls: acquire (all or none, else queued), release, and status.

/** How long the tool waits for its queue entry to be written before it answers (a refused command does not wait); the poll writes it again if it is not. */
const QUEUE_WRITE_WAIT_MS = 1_000
/** How long an acquire waits for the lock chain when the hook's budget is not known. */
const ACQUIRE_WAIT_MS = 6_000
/** The hook's budget when the engine does not say, the part of it an acquire leaves for answering, and the least it gets. */
const DEFAULT_BUDGET_MS = 8_500
const ANSWER_MARGIN_MS = 1_000
const MIN_ACQUIRE_MS = 500
const IN_USE = 'in use by a running command; it is released when that command ends'

/** The fields of a hardware_lock call, as the model sent them: each is checked where it is read. */
export type ToolInput = {
  action?: unknown; resources?: unknown; hardware?: unknown; reason?: unknown; expectedMinutes?: unknown; shareWithSubagents?: unknown
}

const toolInputOf = (e: object): ToolInput => {
  const f = fieldsOf(e)
  return { action: f.get('action'), resources: f.get('resources'), hardware: f.get('hardware'), reason: f.get('reason'), expectedMinutes: f.get('expectedMinutes'), shareWithSubagents: f.get('shareWithSubagents') }
}

/** The tool's answer to the model: `value` as JSON. */
const answer = (value: Record<string, unknown>) => ({ result: JSON.stringify(value) })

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

const holderView = (resource: string, o: Owner, now: number) => ({
  resource, sessionId: o.sessionId, agentId: o.agentId || undefined, hardware: o.hardware, reason: o.reason,
  expectedEndAt: new Date(o.expectedEndAt).toISOString(), expectedMinutesLeft: Math.max(minutesOf(o.expectedEndAt - now), 0),
})

/** The resource ids a call names: `resources` (ids and aliases), else the 0.1.x `hardware` label. */
async function wanted(c: Ctx, $: EngineInterface, input: ToolInput): Promise<{ ids: string[]; unknown: string[] }> {
  const l = await layout(c, $)
  const cwd = await sessionCwd(c, $)
  const named = strings(input.resources)
  const tokens = named.length > 0 ? named : typeof input.hardware === 'string' && input.hardware.trim() ? legacyResources(input.hardware) : []
  return resolveResources(tokens, c.s.disks, cwd, l.isWindows)
}

/** What an acquire writes in the records: the reason, the minutes asked (capped), the label, and sharing (main loop only). */
const takeInfoOf = (who: Who, input: ToolInput, ids: readonly string[]): TakeInfo => {
  const asked = Number(input.expectedMinutes)
  return {
    hardware: (typeof input.hardware === 'string' && input.hardware.trim()) || ids.join(', '),
    reason: typeof input.reason === 'string' ? input.reason.trim() : '',
    minutes: Number.isFinite(asked) && asked > 0 ? Math.min(asked, MAX_EXPECTED_MIN) : DEFAULT_EXPECTED_MIN,
    shared: input.shareWithSubagents === true && who.agentId === '',
  }
}

/** A take that came too late for its caller: what it took is given back. */
function releaseLate(c: Ctx, $: EngineInterface, who: Who, late: SetResult) {
  if (!late.ok) return
  for (const id of late.taken) {
    const h = c.s.holds.get(holdKey(who, id))
    if (h) void releaseHold(c, $, h, { kind: 'on-purpose' }).catch(() => undefined)
  }
}

/** The answer to an acquire that took its set: the lock is held, so the bookkeeping and advice here cannot fail it. */
async function acquiredAnswer(c: Ctx, $: EngineInterface, look: Look, who: Who, ask: { ids: string[]; info: TakeInfo }): Promise<ToolAnswer> {
  const queueProblem = await leaveQueueFor(c, $, look, who, ask.ids).then(() => undefined, (err: unknown) => `the queue entry could not be updated (${messageOf(err)})`)
  if (c.s.waits.size === 0) stopPoll(c)
  setStatus(c, $)
  const warnings = await loadCheck(c, $, ask.ids)
  return answer({
    acquired: true, resources: ask.ids, expectedMinutes: ask.info.minutes,
    sharedWithSubagents: ask.info.shared || undefined,
    loadWarnings: warnings.length > 0 ? warnings : undefined,
    problems: queueProblem === undefined ? undefined : [queueProblem],
    note: 'Release it with action "release" as soon as the run is done; it is also released when this session ends.',
  })
}

/** This owner's place in the queue of `ids` (0 first), or -1 when the list cannot be read. */
async function placeInLine($: EngineInterface, look: Look, ids: readonly string[], who: Who): Promise<number> {
  try {
    const key = ownerKeyOf(who)
    return queueOf((await readWaiters($, look.l, look.now)).filter(w => w.resources.some(r => ids.includes(r))), look.now).findIndex(w => ownerKeyOf(w) === key)
  } catch { return -1 }
}

/** The answer to an acquire refused because others hold or are first in line for part of the set: the owner is queued. */
async function heldAnswer($: EngineInterface, look: Look, who: Who, ids: readonly string[], held: readonly HeldView[]): Promise<ToolAnswer> {
  const ahead = await placeInLine($, look, ids, who)
  return answer({
    acquired: false,
    holders: held.map(h => h.holder ? holderView(h.resource, h.holder, look.now) : { resource: h.resource, queuedFor: { sessionId: h.queuedFor?.sessionId, agentId: h.queuedFor?.agentId || undefined, reason: h.queuedFor?.reason } }),
    queued: true,
    waitersAhead: Math.max(ahead, 0),
    note: 'Nothing was taken (all of the resources or none). Do other ready work meanwhile. This session is queued and will be told when all of them are free; do not poll and do not run the heavy command.',
  })
}

/** The tool's `acquire`: takes the named set for `who` within `ms`, all or none; queues the owner when it is held. */
async function acquire(c: Ctx, $: EngineInterface, who: Who, input: ToolInput, ms = ACQUIRE_WAIT_MS): Promise<ToolAnswer> {
  const want = await wanted(c, $, input)
  if (want.unknown.length > 0) return answer({ acquired: false, error: `unknown resource(s): ${want.unknown.join(', ')}`, resources: validIds(c), note: 'Use resource ids (cpu, ram, gpu, vram, device, disk-<id>), or aliases such as "disk:D:" or "disk" (the disk of the working directory).' })
  if (want.ids.length === 0) return answer({ acquired: false, error: 'name the resources to acquire', resources: validIds(c) })
  const l = await layout(c, $)
  const info = takeInfoOf(who, input, want.ids)
  const res = await within<SetResult>($, ms, abandoned => acquirePinned(c, $, who, want.ids, { ...info, abandoned }), {
    busy, error: message => ({ ok: false, held: [], error: message }), late: late => releaseLate(c, $, who, late),
  })
  const now = await $.clock.now()
  tick(c, now)
  const look: Look = { l, now }
  if (res.ok) return acquiredAnswer(c, $, look, who, { ids: want.ids, info })
  const queue: QueueAsk = { who, ids: want.ids, hardware: info.hardware, reason: info.reason }
  if (res.error === 'busy') {
    // Other lock work of this session held it up: queue the owner as a refused command would be, so it is told when it is reserved.
    await queueWithin(c, $, look, queue, QUEUE_WRITE_WAIT_MS)
    return answer({ acquired: false, queued: true, error: 'busy', note: 'The lock could not be checked in time (other locks are being taken). Nothing was taken and this owner is queued: it will be told when all of the resources are reserved for it; do other ready work meanwhile.' })
  }
  if (res.error) return answer({ acquired: false, error: res.error, note: 'The lock could not be taken: do not wait for it; tell the user.' })
  await queueWithin(c, $, look, queue, QUEUE_WRITE_WAIT_MS)
  return heldAnswer($, look, who, want.ids, res.held)
}

/** What a release did: the ids freed, why others were not, whether the owner left the queue, or an error for an unknown name. */
export type ReleaseReport = { released: string[]; problems: string[]; leftQueue: boolean; error?: string }

/** The holds a release is to free and the named ids it cannot, or an error for an unknown name. */
type Picked = { targets: Hold[]; problems: string[]; ids: string[] } | { error: string }

/** The holds of `mine` that `named` (ids or aliases) names; one not held, or in use by a command, is a problem instead. */
async function pickNamed(c: Ctx, $: EngineInterface, mine: readonly Hold[], named: string[]): Promise<Picked> {
  const r = resolveResources(named, c.s.disks, await sessionCwd(c, $), (await layout(c, $)).isWindows)
  if (r.unknown.length > 0) return { error: `unknown resource(s): ${r.unknown.join(', ')}` }
  const picks = r.ids.map((id): { target?: Hold; problem?: string } => {
    const h = mine.find(x => x.id === id)
    return !h ? { problem: `${id}: not held by this owner` } : !h.pinned ? { problem: `${id}: ${IN_USE}` } : { target: h }
  })
  return { targets: picks.flatMap(p => (p.target ? [p.target] : [])), problems: picks.flatMap(p => (p.problem ? [p.problem] : [])), ids: r.ids }
}

/** Why a release of `id` did not free it, or undefined when it did. */
const problemOf = (id: string, outcome: ReleaseOutcome): string | undefined => {
  switch (outcome) {
    case 'released': return undefined
    case 'deferred': return `${id}: ${IN_USE}`
    case 'kept': return `${id}: still in use`
    case 'failed': return `${id}: could not remove the lock directory`
  }
}

/**
 * Frees the locks `who` took on purpose: those `named` (ids or aliases), or all of them. The main loop frees its
 * subagents' too. A lock a running command uses is not freed now: it goes when that command ends. `who` also leaves the
 * queue (see leaveQueueOnRelease), so it is not later woken for hardware it gave up. Updates the status line.
 * @returns what was released and what was not, or an error for an unknown resource name
 * @throws when the lock folder or the working directory cannot be had
 */
export async function releaseFor(c: Ctx, $: EngineInterface, who: Who, named: string[]): Promise<ReleaseReport> {
  // The main loop frees its subagents' locks too; a subagent frees only its own.
  const mine = () => [...c.s.holds.values()].filter(h => (who.agentId ? ownerKeyOf(h.who) === ownerKeyOf(who) : h.who.sessionId === who.sessionId))
  const asked = named.length > 0 ? await pickNamed(c, $, mine(), named) : null
  if (asked && 'error' in asked) return { released: [], problems: [], leftQueue: false, error: asked.error }
  // Out of the queue before anything is freed, so a poll between the two cannot reserve for an owner giving up.
  const look = { l: await layout(c, $), now: await $.clock.now() }
  const left = await leaveQueueOnRelease(c, $, look, who, asked ? asked.ids : null)
    .then(isLeft => ({ isLeft, problem: [] as string[] }), (err: unknown) => ({ isLeft: false, problem: [`the queue entry could not be removed (${messageOf(err)})`] }))
  // The holds are listed only now: a reservation a poll made while the queue entry was being removed is freed too.
  const picked = named.length > 0 ? await pickNamed(c, $, mine(), named) : { targets: mine().filter(h => h.pinned), problems: [], ids: [] }
  if ('error' in picked) return { released: [], problems: [...left.problem], leftQueue: left.isLeft, error: picked.error }
  // One release at a time, in order, on the lock chain.
  const outcomes: { id: string; outcome: ReleaseOutcome }[] = []
  for (const h of picked.targets) outcomes.push({ id: h.id, outcome: await releaseHold(c, $, h, { kind: 'on-purpose' }) })
  setStatus(c, $)
  return {
    released: outcomes.filter(o => o.outcome === 'released').map(o => o.id),
    problems: [...picked.problems, ...outcomes.flatMap(o => problemOf(o.id, o.outcome) ?? []), ...left.problem],
    leftQueue: left.isLeft,
  }
}

/** The tool's `release`. */
async function release(c: Ctx, $: EngineInterface, who: Who, input: ToolInput): Promise<ToolAnswer> {
  const r = await releaseFor(c, $, who, strings(input.resources))
  if (r.error) return answer({ released: [], error: r.error, resources: validIds(c) })
  const nothing = r.released.length === 0 && r.problems.length === 0
  const note = nothing ? (r.leftQueue ? 'Left the queue; this owner held nothing it took explicitly.' : 'This owner holds nothing it took explicitly.') : undefined
  return answer({ released: r.released, leftQueue: r.leftQueue || undefined, problems: r.problems.length > 0 ? r.problems : undefined, note })
}

/** One resource as status shows it: its holder (null when free), whether a stale holder is present, and its queue. */
export type ResourceRow = { id: string; label: string; holder: Owner | null; isStale: boolean; waiters: Waiter[] }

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
  for (const id of validIds(c)) {
    const snap = await snapshot($, resLayout(l, id))
    rows.push({ id, label: labelOf(c, id), holder: holderOf(c, snap, now), isStale: staleNow(c, snap, now), waiters: queueOf(all.filter(w => w.resources.includes(id)), now) })
  }
  const readings = await readNow(c, $, l, ['cpu', 'ram', 'gpu', 'vram'])
  return { l, now, rows, legacy, readings, who }
}

const rowView = (c: Ctx, r: ResourceRow, who: Who, now: number) => ({
  resource: r.id, label: r.label !== r.id ? r.label : undefined,
  held: Boolean(r.holder), heldByYou: Boolean(r.holder && sameOwner(r.holder, who) && c.s.holds.has(holdKey(who, r.id))),
  holder: r.holder ? holderView(r.id, r.holder, now) : undefined,
  waiters: r.waiters.map(w => ({ sessionId: w.sessionId, agentId: w.agentId || undefined, resources: w.resources, reason: w.reason, waitingMinutes: minutesOf(now - w.registeredAt) })),
})

/** The tool's description, as the model reads it. */
export const TOOL_DESCRIPTION =
  'Machine-wide leases for the hardware heavy local jobs compete for, shared by every Claude Code session on this computer. Resources: cpu, ram, gpu, vram, device (attached boards, phones, emulator USB) and one lock per physical disk (disk-<id>; aliases "disk:D:", "disk:/mnt/x", "disk" for the disk of the working directory, "disks", "all"). ' +
  'Benchmarks, GPU and training jobs, stress tests, emulators, flashing, disk-heavy copies and archives, and builds and full test suites are locked automatically by a hook around Bash and PowerShell: a foreground command takes what it needs and releases it when it ends, a background command keeps it until you release it, and a command whose resources are held by another owner waits a few seconds, then is refused with the holders named and its owner queued: the hardware is reserved for the owner when it frees, so retry the command later (a subagent should do other ready work meanwhile). ' +
  'Call this tool with action "acquire" (resources, reason, expectedMinutes) for a long run that spans several commands, or to queue for resources that are held: all of the resources are taken or none, and when none are taken the session is queued and told when all are free (do other ready work, do not poll). ' +
  'Action "release" (optional resources) frees what you took; locks are also released when the session ends and taken over if the holder stops responding. Action "status" shows every resource, its holder and waiters, the disks found and live load readings. ' +
  'Each agent owns its own locks; acquire with shareWithSubagents: true for a main-loop run that subagents carry out. The old "hardware" label still works and maps to resources.'

/** The tool's input schema. */
export const TOOL_SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['acquire', 'release', 'status'], description: 'acquire before a long run or to queue, release when it is done, status to look.' },
    resources: { type: 'array', items: { type: 'string' }, description: 'acquire/release: resource ids or aliases: cpu, ram, gpu, vram, device, disk-<id>, "disk:D:", "disk" (disk of the working directory), "disks", "all". Release defaults to everything this agent took.' },
    hardware: { type: 'string', description: 'acquire: a short label of the run (shown to others); an old-style label without resources maps to resources.' },
    reason: { type: 'string', description: 'acquire: what the run is, a short sentence (shown to waiting sessions).' },
    expectedMinutes: { type: 'number', minimum: 1, description: `acquire: how long you expect to hold it, in minutes (default ${DEFAULT_EXPECTED_MIN}).` },
    shareWithSubagents: { type: 'boolean', description: 'acquire, main loop only: its subagents are covered by these locks too (default: each agent owns its own).' },
  },
  required: ['action'],
}

/** What a tool action is handed: the calling owner, its input, and what is left of the hook's budget (ms). */
export type ActionInput = { who: Who; input: ToolInput; remainingMs: () => number }

async function acquireAction(c: Ctx, $: EngineInterface, a: ActionInput): Promise<ToolAnswer> {
  return acquire(c, $, a.who, a.input, Math.max(a.remainingMs() - ANSWER_MARGIN_MS, MIN_ACQUIRE_MS))
}

async function releaseAction(c: Ctx, $: EngineInterface, a: ActionInput): Promise<ToolAnswer> {
  return release(c, $, a.who, a.input)
}

async function statusAction(c: Ctx, $: EngineInterface, a: ActionInput): Promise<ToolAnswer> {
  const st = await statusOf(c, $, a.who)
  return answer({
    resources: st.rows.map(r => rowView(c, r, a.who, st.now)),
    legacyLock: st.legacy ? holderView('all', st.legacy, st.now) : undefined,
    disks: c.s.disks.map(d => ({ id: d.id, label: d.label })), disksDetected: !c.s.disksFailed,
    load: readingsLine(st.readings),
  })
}

/** Runs the action a call names. */
function runAction(c: Ctx, $: EngineInterface, action: unknown, a: ActionInput): Promise<ToolAnswer> {
  // A static switch of one-line delegations, not a table of handlers: the engine's loader follows $ only into a function
  // it can name where it is called, so a handler looked up at run time could not be handed $.
  switch (action) {
    case 'acquire': return acquireAction(c, $, a)
    case 'release': return releaseAction(c, $, a)
    case 'status': return statusAction(c, $, a)
    default: return Promise.resolve(answer({ error: 'action must be "acquire", "release" or "status"' }))
  }
}

type ToolCallArgs = Parameters<Hook<'tool.call'>>

/**
 * Answers a call of the model's hardware_lock tool (acquire, release or status). Never throws: a failure is answered as
 * an error. Takes or frees locks as the action says, queues the owner, and updates the status line.
 */
export async function toolCall(c: Ctx, $: EngineInterface, e: ToolCallArgs[1], next: ToolCallArgs[2]): Promise<EventResult<'tool.call'>> {
  const input = toolInputOf(e)
  try {
    const who = await whoOf($, e.agentId)
    return await runAction(c, $, input.action, { who, input, remainingMs: () => next.budget?.remainingMs ?? DEFAULT_BUDGET_MS })
  } catch (err) {
    return answer({ error: `hardware lock failed: ${messageOf(err)}` })
  }
}
