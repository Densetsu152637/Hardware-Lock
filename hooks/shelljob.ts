import type { EngineInterface, EventResult, Hook } from 'claude-code'

import { OR_WAIT, TAG, denyHeld } from './logic'
import type { HeldView, Who } from './logic'
import type { Amount } from './records'
import { sortIds } from './resources'
import { countFlag } from './demand'
import type { RuleDemand } from './demand'
import { layout } from './lockfs'
import { coveringHold } from './judge'
import { loadCheck } from './probes'
import type { RunKind } from './holds'
import { leaveQueueIfAsking, queueWithin } from './waiting'
import { jobsAskedBy } from './busygate'
import { capacityIn, mostOf } from './capacity'
import { capacitiesFor } from './machine'
import { runText } from './lowpriority'
import type { RunText } from './lowpriority'
import type { Ctx } from './state'

// What the shell guard's two lock models share: the job a command is, its refusal text (and queueing), the advisory
// notes it runs with, and adding them to its result.

/** The hook waits this long at most for busy resources. */
export const IN_HOOK_WAIT_MS = 6_000
/** How often the hook tries again while it waits. */
export const IN_HOOK_POLL_MS = 500
/** The hook waits only while this much of HOOK_CAP_MS budget (io.ts) is left. */
export const IN_HOOK_SAFE_MS = 2_500
/** What a take or a release leaves of the hook's budget for the hook's own answer. */
export const BUDGET_MARGIN_MS = 1_500
/** The command text kept as a lock's reason (others read it). */
export const REASON_MAX = 120

/** The arguments of a `tool.call` hook. */
export type ToolCallArgs = Parameters<Hook<'tool.call'>>
/** A `tool.call` result. */
export type CallResult = EventResult<'tool.call'>

/** A command to run with its locks: its text, how it runs, its agent, the resource ids it needs, its labels, whether only build rules matched, and (lease mode) its rules' demands. */
export type LockJob = { command: string; run: RunKind; agentId: unknown; ids: string[]; labels: string; buildOnly: boolean; demands: RuleDemand[]; /** Why each disk is counted. */ disks?: string; /** Lease mode: the job count its build is held to, by which it is sized. */ limit?: number }

/** The longest the permission checks of a changed command (made at once) may hold the hook: past it an answer for the same command that is at most ANSWER_MS old counts, else the command runs unchanged and its result says so. */
const CHECK_MS = 20
/** How long an answer is kept for that. The mod does not see a permission rule change, so a question added since the answer can be skipped this long. */
const ANSWER_MS = 5 * 60_000
/** Commands whose last answer is kept. */
const ANSWERS_MAX = 100

/** The call an admitted command runs as: `command` (the text a rewrite gave it, else its own), with its job count bounded to `limited` and below normal priority where that is on and the engine answers the changed text as the command itself (lowpriority.ts); `e` itself when nothing changes. `notes` say when it runs at normal priority or without the bound (`withoutLimit`) all the same. */
export async function callToRun(c: Ctx, $: EngineInterface, e: ToolCallArgs[1], command: string | null, limited: string | null, withoutLimit = WITHOUT_LIMIT): Promise<{ call: ToolCallArgs[1]; notes: string[] }> {
  if (e.tool !== 'Bash' && e.tool !== 'PowerShell') return { call: e, notes: [] }
  const { tool, ...input } = e
  const asked = command ?? e.command
  const low = c.cfg.lowPriority
  const { lastTexts } = c.s
  const key = JSON.stringify([tool, asked, limited, low, input.run_in_background, input.dangerouslyDisableSandbox])
  const now = await $.clock.now()
  const run = await new Promise<RunText>(resolve => {
    const without = (why: string) => { resolve({ text: asked, lowered: false, bounded: false, why }) }
    const timer = $.clock.after(CHECK_MS, () => {
      const last = lastTexts.get(key)
      if (last && now - last.at <= ANSWER_MS) resolve(last.text)
      else without(`the permission check of its longer text took over ${CHECK_MS} ms`)
    })
    runText($, tool, input, asked, limited, low).then(t => {
      timer.cancel()
      if (lastTexts.size >= ANSWERS_MAX) lastTexts.clear()
      lastTexts.set(key, { at: now, text: t })
      resolve(t)
    }, () => { timer.cancel(); without('the permission check of its longer text failed') })
  })
  const missed = [...(low !== 'off' && !run.lowered ? ['at normal priority'] : []), ...(limited !== null && !run.bounded ? [withoutLimit] : [])]
  const notes = missed.length > 0 ? [`${TAG} This command ran ${missed.join(' and ')}: ${run.why}.`] : []
  if (run.text === e.command) return { call: e, notes }
  return { call: e.tool === 'Bash' ? { ...e, command: run.text } : { ...e, command: run.text }, notes }
}

/** How a result says that a build was not held to the cores the reserve leaves. */
export const WITHOUT_LIMIT = 'without the job limit for the active owner'
/** The same while the owner is away: the limit is that of the lease it runs in, or was queued for. */
export const WITHOUT_LEASE_LIMIT = 'without the job limit its lease was sized for'

/** Why the locks of a command were not had: who holds what, or an error ('busy': not in time; the owner may queue). */
export type Refusal = { held: HeldView[]; error?: string; /** Lease mode: what each resource waits for, for the queue. */ amounts?: Record<string, Amount>; /** Lease mode: a build's job count that fits now. */ fitsWith?: number; /** Lease mode: the owner's switch is on, and what it means for this job. */ ownerBusy?: string; /** Lease mode: the owner's own leases are in the way (`blocks`: it would wait for itself), and what it is told. */ own?: { blocks: boolean; text: string } }

/**
 * The refusal of a command whose locks were not had; the owner is queued for them unless queueing cannot help (a
 * subagent whose own main loop holds them, or an owner whose own leases block it). Lease mode says what the command needs a share of.
 */
export async function refusal(c: Ctx, $: EngineInterface, who: Who, job: LockJob, res: Refusal): Promise<string> {
  const { ids, labels } = job
  const leases = c.cfg.lockModel === 'leases'
  if (res.error && res.error !== 'busy' && res.error !== 'waiting for a reading') return `${TAG} This command needs ${ids.join(', ')} but the lock could not be taken (${res.error}).`
  // A subagent whose own main loop holds it cannot be helped by queueing: the main loop has to share or release.
  const ownMain = who.agentId !== '' && res.held.some(h => h.holder && h.holder.sessionId === who.sessionId && h.holder.agentId === '')
  const agent = who.agentId !== ''
  const blocked = res.own?.blocks === true
  const missing = leases ? [...ids] : sortIds(ids.filter(id => !coveringHold(c, who, id)))
  if (blocked) {
    // An entry from an earlier try for the same would wait for this owner's own release as well.
    try { if (res.amounts) await leaveQueueIfAsking(c, $, { l: await layout(c, $), now: await $.clock.now() }, who, res.amounts) } catch { /* the refusal stands */ }
  } else if (!ownMain) {
    try {
      const look = { l: await layout(c, $), now: await $.clock.now() }
      // The job count the command's own flags ask for goes with the waiter: the owner's switch bars one above its limit.
      const jobs = leases ? jobsAskedBy(job.demands, mostOf(capacityIn(await capacitiesFor(c, $, look.l, ['cpu']), 'cpu'))) : 0
      await queueWithin(c, $, look, { who, ids: missing.length > 0 ? missing : [...ids], hardware: labels, reason: job.command.slice(0, REASON_MAX), ...(res.amounts ? { amounts: res.amounts } : {}), ...(jobs > 0 ? { jobs } : {}), ...(job.limit !== undefined ? { limit: job.limit } : {}) }, 0)
    } catch { /* the refusal stands */ }
  }
  const owner = res.ownerBusy ? ` ${res.ownerBusy}` : ''
  const queued = `${agent ? 'You are queued: do other ready work and retry this command later (hardware_lock status shows the queue).' : 'This session is queued for it (hardware_lock status shows the queue): do other ready work and retry the command later; do not run it another way.'} ${OR_WAIT}`
  if (res.error === 'waiting for a reading') return `${TAG} This command needs ${ids.join(', ')}, and the memory reading the admission needs could not be had in time (waiting for a reading). ${queued}${owner}`
  if (res.error === 'busy') return `${TAG} The hardware lock was busy and could not be checked in time for this command (it needs ${ids.join(', ')}).${job.disks ? ` Disks counted: ${job.disks}.` : ''} ${queued}${owner}`
  const fitting = res.fitsWith !== undefined && countFlag(job.demands, res.fitsWith) !== undefined ? ` A job count of ${res.fitsWith} (for example ${countFlag(job.demands, res.fitsWith)}) fits now; running with it is your choice.` : ''
  const counted = job.disks ? ` Disks counted: ${job.disks}.` : ''
  return denyHeld(`${labels}: ${ids.join(', ')}`, res.held, await $.clock.now(), { agent, queued: !ownMain, ownMain, leases, ...(res.own ? { own: res.own } : {}) }) + counted + fitting + owner
}

/** The advisory notes a command runs with: a loaded machine, and for a background job the resources it keeps (`kept`, its own). */
export async function notesFor(c: Ctx, $: EngineInterface, job: LockJob, kept: readonly string[], extra: readonly string[] = []): Promise<string[]> {
  const { ids } = job
  const found = job.buildOnly ? [] : await loadCheck(c, $, ids)
  const loadNote = found.length > 0 ? [`${TAG} Load check before running (${ids.join(', ')}): ${found.join('; ')}. The run goes ahead; its timing or success may suffer.`] : []
  const keptNote = job.run === 'background' && kept.length > 0
    ? [`${TAG} This background command holds the hardware lock for ${kept.join(', ')} until you call hardware_lock with action "release" (or the session ends): release it when the job finishes.`]
    : []
  return [...loadNote, ...keptNote, ...extra]
}

/** A command's result with the notes added for the model, unless it was refused or failed, or there are none. */
export const withNotes = (ran: CallResult, notes: readonly string[]): CallResult =>
  ran.deny !== undefined || ran.isError === true || notes.length === 0 ? ran : { ...ran, context: [...(ran.context ?? []), ...notes] }
