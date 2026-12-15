import type { EngineInterface, EventResult, Hook } from 'claude-code'

import { DEFAULT_EXPECTED_MIN, MAX_EXPECTED_MIN, ownerKeyOf } from './logic'
import type { Who } from './logic'
import { legacyResources, resolveResources } from './resources'
import { messageOf, strings, within } from './io'
import { layout } from './lockfs'
import { tick } from './judge'
import { loadCheck, sessionCwd, validIds } from './probes'
import { setStatus } from './panelive'
import { releaseHold } from './holds'
import type { ReleaseOutcome } from './holds'
import { acquirePinned, busy } from './acquire-set'
import type { SetResult } from './acquire-set'
import type { TakeInfo } from './take'
import { leaveQueueFor, leaveQueueOnRelease, queueWithin, stopPoll } from './waiting'
import type { QueueAsk } from './waiting'
import { answer, heldAnswer, statusAnswer, toolInputOf, whoOf } from './toolviews'
import type { ToolAnswer, ToolInput } from './toolviews'
import { acquireLeased, releaseLeasesFor } from './leasetool'
import { holdKey } from './state'
import type { Ctx, Hold, Look } from './state'

// The hardware_lock tool the model calls: acquire (all or none, else queued), release, and status. Its input, answers and
// views live in toolviews.ts.

/** How long the tool waits for its queue entry to be written before it answers (a refused command does not wait); the poll writes it again if it is not. */
const QUEUE_WRITE_WAIT_MS = 1_000
/** How long an acquire waits for the lock chain when the hook's budget is not known. */
const ACQUIRE_WAIT_MS = 6_000
/** The hook's budget when the engine does not say, the part of it an acquire leaves for answering, and the least it gets. */
const DEFAULT_BUDGET_MS = 8_500
const ANSWER_MARGIN_MS = 1_000
const MIN_ACQUIRE_MS = 500
const IN_USE = 'in use by a running command; it is released when that command ends'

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

/** The tool's `acquire`: takes the named set for `who` within `ms`, all or none; queues the owner when it is held. */
async function acquire(c: Ctx, $: EngineInterface, who: Who, input: ToolInput, ms = ACQUIRE_WAIT_MS): Promise<ToolAnswer> {
  const want = await wanted(c, $, input)
  if (want.unknown.length > 0) return answer({ acquired: false, error: `unknown resource(s): ${want.unknown.join(', ')}`, resources: validIds(c), note: 'Use resource ids (cpu, ram, gpu, vram, device, disk-<id>), or aliases such as "disk:D:" or "disk" (the disk of the working directory).' })
  const leases = c.cfg.lockModel === 'leases'
  const amountIds = leases && typeof input.amounts === 'object' && input.amounts !== null ? Object.keys(input.amounts) : []
  if (want.ids.length === 0 && amountIds.length === 0) return answer({ acquired: false, error: 'name the resources to acquire', resources: validIds(c) })
  if (leases) return acquireLeased(c, $, who, input, want.ids, takeInfoOf(who, input, want.ids.length > 0 ? want.ids : amountIds), ms)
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
  if (c.cfg.lockModel === 'leases') return releaseLeasesFor(c, $, who, named)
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

/** What a tool action is handed: the calling owner, its input, and what is left of the hook's budget (ms). */
export type ActionInput = { who: Who; input: ToolInput; remainingMs: () => number }

async function acquireAction(c: Ctx, $: EngineInterface, a: ActionInput): Promise<ToolAnswer> {
  return acquire(c, $, a.who, a.input, Math.max(a.remainingMs() - ANSWER_MARGIN_MS, MIN_ACQUIRE_MS))
}

async function releaseAction(c: Ctx, $: EngineInterface, a: ActionInput): Promise<ToolAnswer> {
  return release(c, $, a.who, a.input)
}

/** Runs the action a call names. */
function runAction(c: Ctx, $: EngineInterface, action: unknown, a: ActionInput): Promise<ToolAnswer> {
  // A static switch of one-line delegations, not a table of handlers: the engine's loader follows $ only into a function
  // it can name where it is called, so a handler looked up at run time could not be handed $.
  switch (action) {
    case 'acquire': return acquireAction(c, $, a)
    case 'release': return releaseAction(c, $, a)
    case 'status': return statusAnswer(c, $, a.who)
    default: return Promise.resolve(answer({ error: 'action must be "acquire", "release" or "status"' }))
  }
}

type ToolCallArgs = Parameters<Hook<'tool.call'>>

/** An answer with the overrun notes of the caller's leases added (once each): measured use beyond a share. */
const withOverruns = (c: Ctx, who: Who, out: ToolAnswer): ToolAnswer => {
  const mine = [...c.s.leases.values()].filter(h => ownerKeyOf(h.who) === ownerKeyOf(who) && c.s.overruns.has(h.lease.leaseId))
  if (mine.length === 0) return out
  const notes = mine.map(h => c.s.overruns.get(h.lease.leaseId) ?? '')
  for (const h of mine) c.s.overruns.delete(h.lease.leaseId)
  try {
    const parsed: unknown = JSON.parse(out.result)
    return parsed !== null && typeof parsed === 'object' ? answer({ ...Object.fromEntries(Object.entries(parsed)), overrun: notes }) : out
  } catch { return out }
}

/**
 * Answers a call of the model's hardware_lock tool (acquire, release or status). Never throws: a failure is answered as
 * an error. Takes or frees locks as the action says, queues the owner, and updates the status line.
 */
export async function toolCall(c: Ctx, $: EngineInterface, e: ToolCallArgs[1], next: ToolCallArgs[2]): Promise<EventResult<'tool.call'>> {
  const input = toolInputOf(e)
  try {
    const who = await whoOf($, e.agentId)
    return withOverruns(c, who, await runAction(c, $, input.action, { who, input, remainingMs: () => next.budget?.remainingMs ?? DEFAULT_BUDGET_MS }))
  } catch (err) {
    return answer({ error: `hardware lock failed: ${messageOf(err)}` })
  }
}
