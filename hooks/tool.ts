import type { EngineInterface, EventResult, Hook } from 'claude-code'

import { DEFAULT_EXPECTED_MIN, MAX_EXPECTED_MIN, freedNote, ownerKeyOf } from './logic'
import type { Who } from './logic'
import { legacyResources, resolveResources } from './resources'
import { hookBudget, messageOf, strings } from './io'
import { layout } from './lockfs'
import { tick } from './judge'
import { sessionCwd, validIds } from './probes'
import { setStatus } from './panelive'
import { keptLeasesOf } from './leasehold'
import { backgroundText } from './leaseviews'
import { releaseHold, reservedHolds } from './holds'
import type { ReleaseOutcome } from './holds'
import type { TakeInfo } from './take'
import { dropCall, leaveQueueOnRelease, queueWithin, untoldBy } from './waiting'
import type { QueueAsk } from './waiting'
import { GO_ON_OR_WAIT, answer, heldAnswer, statusAnswer, toolInputOf, whoOf } from './toolviews'
import type { ReleaseReport, ToolAnswer, ToolInput } from './toolviews'
import { acquireLeased, releaseLeasesFor } from './leasetool'
import { peekLeased, waitLeased } from './leasewait'
import { acquiredAnswer, peekSet, takeSet, waitSet } from './setwait'
import { CANCELLED, closeCall, openCall } from './waitcall'
import type { WaitNext } from './waitcall'
import { reservationOf } from './leaseclaim'
import type { Ctx, Hold, Look, WaitCall } from './state'

// The hardware_lock tool the model calls: acquire (all or none, else queued), peek, wait,
// release, and status. Its input, answers and views live in toolviews.ts; peek and wait in leasewait.ts and setwait.ts.

/** How long the tool waits for its queue entry to be written before it answers (a refused command does not wait); the poll writes it again if it is not. */
const QUEUE_WRITE_WAIT_MS = 1_000
const ACQUIRE_WAIT_MS = 6_000
const ANSWER_MARGIN_MS = 1_000
const MIN_ACQUIRE_MS = 500
const NAMES = 'Use resource ids (cpu, ram, gpu, vram, device, disk-<id>), or aliases such as "disk:D:" or "disk" (the disk of the working directory).'
const WAIT_OPEN = 'a wait of this owner is open: one call at a time'
const IN_USE = 'in use by a running command; it is released when that command ends'

/** The resource ids a call names: `resources` (ids and aliases), else, unless `amounts` says exactly what it takes, the 0.1.x `hardware` label. */
async function wanted(c: Ctx, $: EngineInterface, input: ToolInput): Promise<{ ids: string[]; unknown: string[] }> {
  const l = await layout(c, $)
  const cwd = await sessionCwd(c, $)
  const named = strings(input.resources)
  const isExact = c.cfg.lockModel === 'leases' && input.amounts !== null && typeof input.amounts === 'object' && Object.keys(input.amounts).length > 0
  const tokens = named.length > 0 || isExact ? named : typeof input.hardware === 'string' && input.hardware.trim() ? legacyResources(input.hardware) : []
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

/** The tool's `acquire`: takes the named set for `who` within `ms`, all or none; queues the owner when it is held. */
async function acquire(c: Ctx, $: EngineInterface, who: Who, input: ToolInput, ms = ACQUIRE_WAIT_MS): Promise<ToolAnswer> {
  if (c.s.waitCalls.has(ownerKeyOf(who))) return answer({ acquired: false, error: WAIT_OPEN, note: 'Nothing was taken: holding one set while waiting for another could block for good. Let the wait end first, or name the full set in one call.' })
  const want = await wanted(c, $, input)
  if (want.unknown.length > 0) return answer({ acquired: false, error: `unknown resource(s): ${want.unknown.join(', ')}`, resources: validIds(c), note: NAMES })
  const leases = c.cfg.lockModel === 'leases'
  const amountIds = leases && typeof input.amounts === 'object' && input.amounts !== null ? Object.keys(input.amounts) : []
  if (want.ids.length === 0 && amountIds.length === 0) return answer({ acquired: false, error: 'name the resources to acquire', resources: validIds(c) })
  if (leases) return acquireLeased(c, $, who, input, want.ids, takeInfoOf(who, input, want.ids.length > 0 ? want.ids : amountIds), ms)
  const l = await layout(c, $)
  const info = takeInfoOf(who, input, want.ids)
  const res = await takeSet(c, $, who, want.ids, info, ms)
  const now = await $.clock.now()
  tick(c, now)
  const look: Look = { l, now }
  if (res.ok) return acquiredAnswer(c, $, look, who, { ids: want.ids, info })
  const queue: QueueAsk = { who, ids: want.ids, hardware: info.hardware, reason: info.reason }
  if (res.error === 'busy') {
    // Other lock work of this session held it up: queue the owner as a refused command would be, so it is told when it is reserved.
    await queueWithin(c, $, look, queue, QUEUE_WRITE_WAIT_MS)
    return answer({ acquired: false, queued: true, error: 'busy', note: `The lock could not be checked in time (other locks are being taken). Nothing was taken and this owner is queued: it will be told when all of the resources are reserved for it. ${GO_ON_OR_WAIT}` })
  }
  if (res.error) return answer({ acquired: false, error: res.error, note: 'The lock could not be taken: do not wait for it; tell the user.' })
  await queueWithin(c, $, look, queue, QUEUE_WRITE_WAIT_MS)
  return heldAnswer($, look, who, want.ids, res.held)
}

/** The ids and unknown names of a peek or a wait, or the answer to a call that names nothing usable. */
async function asked(c: Ctx, $: EngineInterface, input: ToolInput): Promise<{ ids: string[]; info: (who: Who) => TakeInfo } | { answer: ToolAnswer }> {
  const want = await wanted(c, $, input)
  if (want.unknown.length > 0) return { answer: answer({ acquired: false, error: `unknown resource(s): ${want.unknown.join(', ')}`, resources: validIds(c), note: NAMES }) }
  const amountIds = c.cfg.lockModel === 'leases' && typeof input.amounts === 'object' && input.amounts !== null ? Object.keys(input.amounts) : []
  if (want.ids.length === 0 && amountIds.length === 0) return { answer: answer({ acquired: false, error: 'name the resources', resources: validIds(c) }) }
  return { ids: want.ids, info: who => takeInfoOf(who, input, want.ids.length > 0 ? want.ids : amountIds) }
}

/** The tool's `peek`: what an acquire of the same set would come to now. Takes, queues and writes nothing. */
async function peek(c: Ctx, $: EngineInterface, who: Who, input: ToolInput, ms: number): Promise<ToolAnswer> {
  const got = await asked(c, $, input)
  if ('answer' in got) return got.answer
  return c.cfg.lockModel === 'leases' ? peekLeased(c, $, who, input, got.ids, got.info(who), ms) : peekSet(c, $, who, got.ids, got.info(who))
}

/** What the poll has reserved for `who` and nobody used yet, as the inputs that take it; null when there is nothing. */
const reservedInput = (c: Ctx, who: Who): Partial<ToolInput> | null => {
  if (c.cfg.lockModel === 'leases') {
    const lease = reservationOf(c, who)?.lease
    if (!lease) return null
    const amounts = Object.fromEntries(Object.entries(lease.amounts).map(([id, n]) => [id, lease.exclusive.includes(id) ? 'all' : n]))
    return { resources: Object.keys(amounts), amounts, hardware: lease.hardware, reason: lease.reason }
  }
  const ids = reservedHolds(c, who).map(h => h.id)
  return ids.length > 0 ? { resources: ids } : null
}

/** A wait that names nothing is for what its owner is queued for already, or has had reserved since. */
const queuedInput = (c: Ctx, who: Who, input: ToolInput): { input: ToolInput; jobs?: number } => {
  const wait = c.s.waits.get(ownerKeyOf(who))
  if (strings(input.resources).length > 0 || input.amounts !== undefined || input.hardware !== undefined) return { input }
  if (!wait) {
    const reserved = reservedInput(c, who)
    return { input: reserved ? { ...input, ...reserved, reason: input.reason ?? reserved.reason } : input }
  }
  return {
    input: { ...input, resources: wait.resources, hardware: wait.hardware, reason: input.reason ?? wait.reason, ...(wait.amounts ? { amounts: wait.amounts } : { exclusive: true }) },
    ...(wait.jobs !== undefined ? { jobs: wait.jobs } : {}),
  }
}

/** The wait of an open `call`, by lock model. */
async function waitFor(c: Ctx, $: EngineInterface, who: Who, named: ToolInput, ms: number, call: WaitCall): Promise<ToolAnswer> {
  const { input, jobs } = queuedInput(c, who, named)
  const got = await asked(c, $, input)
  if ('answer' in got) return got.answer
  return c.cfg.lockModel === 'leases' ? waitLeased(c, $, who, input, got.ids, got.info(who), ms, call, jobs) : waitSet(c, $, who, got.ids, got.info(who), input, ms, call)
}

/** An answer with `fields` added; as it is when it cannot be read. */
const withFields = (out: ToolAnswer, fields: Record<string, unknown>): ToolAnswer => {
  try {
    const parsed: unknown = JSON.parse(out.result)
    return parsed !== null && typeof parsed === 'object' ? answer({ ...Object.fromEntries(Object.entries(parsed)), ...fields }) : out
  } catch { return out }
}

/**
 * The tool's `wait`: an acquire that stays open in line until its set is held, its time is up or its caller is gone. The
 * caller is looked at once more when the answer is ready: whatever was granted to one that is gone goes back.
 */
async function wait(c: Ctx, $: EngineInterface, who: Who, input: ToolInput, ms: number, next: WaitNext): Promise<ToolAnswer> {
  if (c.s.waitCalls.has(ownerKeyOf(who))) return answer({ acquired: false, error: WAIT_OPEN })
  const call = openCall(c, who, next)
  try {
    const out = await waitFor(c, $, who, input, ms, call)
    if (!call.isGone()) {
      // Closed and read in one step: what the poll reserves from here on it tells itself.
      closeCall(c, call)
      const untold = untoldBy(c, call)
      return untold.length > 0 ? withFields(out, { reservation: freedNote(untold) }) : out
    }
    await dropCall(c, $, call)
    return answer({ acquired: false, queued: false, error: CANCELLED })
  } catch (err) {
    await dropCall(c, $, call).catch(() => undefined)
    throw err
  } finally {
    closeCall(c, call)
  }
}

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
 * Frees the locks `who` took on purpose: those `named` (ids or aliases), or all of them. Each agent frees only its own:
 * the main loop's release leaves its subagents' locks. A lock a running command uses is not freed now: it goes when that command ends. `who` also leaves the
 * queue (see leaveQueueOnRelease), so it is not later woken for hardware it gave up. Updates the status line.
 * @returns what was released and what was not, or an error for an unknown resource name
 * @throws when the lock folder or the working directory cannot be had
 */
export async function releaseFor(c: Ctx, $: EngineInterface, who: Who, named: string[]): Promise<ReleaseReport> {
  if (c.cfg.lockModel === 'leases') return releaseLeasesFor(c, $, who, named)
  const mine = () => [...c.s.holds.values()].filter(h => ownerKeyOf(h.who) === ownerKeyOf(who))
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
  const note = nothing ? (r.leftQueue ? 'Left the queue; this owner held nothing it took explicitly.' : 'This owner holds nothing it took explicitly.')
    : r.stillQueued ? `Still in line for ${r.stillQueued.join(', ')}, with your place kept. To leave the line as well, release without naming resources (that frees everything you hold).` : undefined
  return answer({ released: r.released, leftQueue: r.leftQueue || undefined, problems: r.problems.length > 0 ? r.problems : undefined, note })
}

/** What a tool action is handed: the calling owner, its input, and what is left of the hook's budget (ms). */
export type ActionInput = { who: Who; input: ToolInput; remainingMs: () => Promise<number>; next: WaitNext }

/** The time one attempt to take a set has within the hook's budget. */
const takeMs = async (a: ActionInput): Promise<number> => Math.max((await a.remainingMs()) - ANSWER_MARGIN_MS, MIN_ACQUIRE_MS)

async function acquireAction(c: Ctx, $: EngineInterface, a: ActionInput): Promise<ToolAnswer> {
  return acquire(c, $, a.who, a.input, await takeMs(a))
}

async function peekAction(c: Ctx, $: EngineInterface, a: ActionInput): Promise<ToolAnswer> {
  return peek(c, $, a.who, a.input, await takeMs(a))
}

async function waitAction(c: Ctx, $: EngineInterface, a: ActionInput): Promise<ToolAnswer> {
  return wait(c, $, a.who, a.input, await takeMs(a), a.next)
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
    case 'peek': return peekAction(c, $, a)
    case 'wait': return waitAction(c, $, a)
    case 'release': return releaseAction(c, $, a)
    case 'status': return statusAnswer(c, $, a.who)
    default: return Promise.resolve(answer({ error: 'action must be "acquire", "peek", "wait", "release" or "status"' }))
  }
}

type ToolCallArgs = Parameters<Hook<'tool.call'>>

/** An answer with the overrun notes of the caller's leases added (once each): measured use beyond a share. */
const withOverruns = (c: Ctx, who: Who, out: ToolAnswer): ToolAnswer => {
  const mine = [...c.s.leases.values()].filter(h => ownerKeyOf(h.who) === ownerKeyOf(who) && c.s.overruns.has(h.lease.leaseId))
  if (mine.length === 0) return out
  const others = backgroundText(keptLeasesOf(c, who).map(h => h.lease))
  const notes = mine.map(h => `${c.s.overruns.get(h.lease.leaseId) ?? ''}${others && `.${others}`}`)
  for (const h of mine) c.s.overruns.delete(h.lease.leaseId)
  return withFields(out, { overrun: notes })
}

/**
 * Answers a call of the model's hardware_lock tool (acquire, peek, wait, release or status). Never throws: a failure is answered as
 * an error. Takes or frees locks as the action says, queues the owner, and updates the status line.
 */
export async function toolCall(c: Ctx, $: EngineInterface, e: ToolCallArgs[1], next: ToolCallArgs[2]): Promise<EventResult<'tool.call'>> {
  const input = toolInputOf(e)
  const budget = await hookBudget($, next)
  try {
    const who = await whoOf($, e.agentId)
    return withOverruns(c, who, await runAction(c, $, input.action, { who, input, remainingMs: budget.left, next }))
  } catch (err) {
    return answer({ error: `hardware lock failed: ${messageOf(err)}` })
  }
}
