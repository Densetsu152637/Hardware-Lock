import type { EngineInterface } from 'claude-code'

import { DEFAULT_EXPECTED_MIN, TAG } from './logic'
import { messageOf, settleWithin, within } from './io'
import type { Budget } from './io'
import { setStatus } from './panelive'
import { claimLease, unclaimLease } from './leaseclaim'
import type { LeaseAsk, LeaseClaim, LeaseClaimResult, LeaseRefusal } from './leaseclaim'
import { heldViewsOf } from './leaseviews'
import { askedOf } from './admit'
import { planOf } from './plan'
import { capacitiesFor } from './machine'
import { readProfiles } from './profilesio'
import { v2Of } from './ledgerguard'
import { layout } from './lockfs'
import { limitTestThreads, rewriteJobs } from './adjust'
import { busyRule } from './busylive'
import { lowersJobs } from './busygate'
import { whoOf } from './toolviews'
import { BUDGET_MARGIN_MS, IN_HOOK_POLL_MS, IN_HOOK_SAFE_MS, IN_HOOK_WAIT_MS, REASON_MAX, notesFor, refusal, withNotes } from './shelljob'
import type { CallResult, LockJob, Refusal, ToolCallArgs } from './shelljob'
import type { Ctx } from './state'

// The shell guard in lease mode: a heavy command takes its own lease (sized from its rules' demand) around its run,
// or uses the pinned tool lease that covers it; refused, it is told who holds what and its owner is queued.

/** The busy answer of a claim not made in time. */
const busyClaim = (): LeaseClaimResult => ({ ok: false, kind: 'busy', why: 'busy' })

/** A lease refusal as the shell guard's refusal. */
export const refusalOfLease = (res: LeaseRefusal): Refusal => {
  const amounts = { ...(res.asked ? { amounts: res.asked } : {}), ...(res.ownerBusy ? { ownerBusy: res.ownerBusy } : {}) }
  if (res.kind === 'busy') return { held: [], error: res.why === 'waiting for a reading' ? 'waiting for a reading' : 'busy', ...amounts }
  return { held: heldViewsOf(res), ...amounts, ...(res.fitsWith !== undefined ? { fitsWith: res.fitsWith } : {}) }
}

/**
 * A refusal with what the command asked for on it. A claim that never got to an admission (this session's lock chain or
 * the guard was busy for the whole wait) does not say, and a waiter without amounts waits for each resource whole.
 */
async function withAsked(c: Ctx, $: EngineInterface, ask: Omit<LeaseAsk, 'deadline'>, res: LeaseRefusal): Promise<LeaseRefusal> {
  if (res.kind !== 'busy' || res.asked) return res
  const l = await layout(c, $)
  const caps = await capacitiesFor(c, $, l, ask.ids)
  return { ...res, asked: askedOf(planOf(ask.want, ask.ids, caps, c.cfg.learn ? await readProfiles($, v2Of(l)) : undefined)) }
}

/** Takes a claim's count off again, detached: nobody will use what it took. */
function dropLeaseClaim(c: Ctx, $: EngineInterface, claim: LeaseClaim) {
  void Promise.all(unclaimLease(c, $, claim, 'not-run')).catch(() => undefined)
}

/** The lease a command needs, taken within what is left of the budget, waiting a little (never past it) while it does not fit. Fail closed. */
async function leaseFor(c: Ctx, $: EngineInterface, ask: Omit<LeaseAsk, 'deadline'>, job: LockJob, budget: Budget): Promise<LeaseClaimResult> {
  const attempt = async (): Promise<LeaseClaimResult> => {
    const ms = (await budget.left()) - BUDGET_MARGIN_MS
    const deadline = (await $.clock.now()) + ms - BUDGET_MARGIN_MS
    const res = await within<LeaseClaimResult>($, ms, () => claimLease(c, $, { ...ask, deadline }, job.run), {
      busy: busyClaim, error: message => ({ ok: false, kind: 'busy', why: message }), late: late => { if (late.ok) dropLeaseClaim(c, $, late.claim) },
    })
    if (res.ok && budget.aborted()) { dropLeaseClaim(c, $, res.claim); return busyClaim() }
    return res
  }
  let res = await attempt()
  let waited = 0
  while (!res.ok && res.kind === 'refused' && res.locks.length === 0 && waited < IN_HOOK_WAIT_MS && (await budget.left()) > IN_HOOK_SAFE_MS) {
    await $.clock.sleep(IN_HOOK_POLL_MS)
    waited += IN_HOOK_POLL_MS
    const again = await attempt()
    // Out of time is no answer: the refusal already judged stands, with its holders.
    if (!again.ok && again.kind === 'busy') break
    res = again
  }
  return res
}

/** The call with its command rewritten by adjustJobs (a Bash or PowerShell call); unchanged when there is no rewrite. */
function withCommand(e: ToolCallArgs[1], command: string | null): ToolCallArgs[1] {
  if (command === null) return e
  if (e.tool === 'Bash') return { ...e, command }
  if (e.tool === 'PowerShell') return { ...e, command }
  return e
}

/** Runs a command with its lease, taken within the hook's budget, or refuses it; releases the lease when it ends (a background job keeps it). */
export async function runLeased(c: Ctx, $: EngineInterface, e: ToolCallArgs[1], next: ToolCallArgs[2], job: LockJob, budget: Budget): Promise<CallResult> {
  const who = await whoOf($, job.agentId)
  const shell = String(e.tool) === 'PowerShell' ? 'PowerShell' : 'Bash'
  // adjustJobs sizes a build only when its command can be rewritten to the count chosen. So does the owner's switch
  // while it is on, whatever the option says, but only for a tool that uses every core by itself (cargo, ninja), where
  // a count can only lower it: every other command is left as written.
  const busy = await busyRule(c, $)
  const adjust = (c.cfg.adjustJobs || (busy !== null && lowersJobs(job.demands))) && rewriteJobs(job.command, job.demands, 1, shell) !== null
  const gpu = Number(/\bCUDA_VISIBLE_DEVICES\s*=\s*['"]?(\d+)/.exec(job.command)?.[1] ?? 0)
  const ask = { who, ids: job.ids, want: { kind: 'rules' as const, demands: job.demands, adjustJobs: adjust, gpu }, hardware: job.labels, reason: job.command.slice(0, REASON_MAX), minutes: DEFAULT_EXPECTED_MIN, shared: false }
  const got = await leaseFor(c, $, ask, job, budget).catch((err: unknown) => ({ thrown: messageOf(err) }))
  if ('thrown' in got) return { deny: `${TAG} The hardware lock could not be checked (${got.thrown}); this command needs ${job.ids.join(', ')}.` }
  if (!got.ok) return { deny: await refusal(c, $, who, job, refusalOfLease(await withAsked(c, $, ask, got).catch(() => got))) }
  const { claim } = got
  const ledgerNote = got.ledgerOnly.length > 0 ? [`${TAG} No reading of ${got.ledgerOnly.join(', ')} is available on this machine: admitted on the ledger alone (ledger only, no probe).`] : []
  const kept = claim.hold.who.agentId === who.agentId ? Object.keys(claim.hold.lease.amounts).sort() : []
  const notes = await notesFor(c, $, job, kept, ledgerNote)
  const k = claim.hold.lease.jobs
  const sized = adjust && k !== undefined && claim.hold.refs === 1 ? rewriteJobs(job.command, job.demands, k, shell) : null
  // While the switch is on a cargo test also runs its tests on no more threads than the limit.
  const rewritten = busy ? limitTestThreads(sized ?? job.command, job.demands, Math.min(k ?? busy.sw.cores, busy.sw.cores), shell) ?? sized : sized
  let ran = false
  try {
    const result = await budget.beneath(() => next(withCommand(e, rewritten)))
    ran = result.deny === undefined && result.isError !== true
    return withNotes(result, ran ? notes : [])
  } finally {
    const frees = unclaimLease(c, $, claim, ran ? 'ran' : 'not-run')
    if (frees.length > 0) await settleWithin($, Promise.all(frees), (await budget.left()) - BUDGET_MARGIN_MS)
    setStatus(c, $)
  }
}
