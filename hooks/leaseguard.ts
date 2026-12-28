import type { EngineInterface } from 'claude-code'

import { DEFAULT_EXPECTED_MIN, TAG } from './logic'
import type { Who } from './logic'
import { messageOf, settleWithin, within } from './io'
import type { Budget } from './io'
import { setStatus } from './panelive'
import { claimLease, queuedLimit, unclaimLease } from './leaseclaim'
import type { LeaseAsk, LeaseClaim, LeaseClaimResult, LeaseRefusal } from './leaseclaim'
import { backgroundText, heldViewsOf, ownText } from './leaseviews'
import { askedOf } from './admit'
import { planOf, smallestJobs } from './plan'
import { largestFit } from './ledger'
import { capacitiesFor } from './machine'
import { readProfiles } from './profilesio'
import type { Profiles } from './profiles'
import { v2Of } from './ledgerguard'
import { layout } from './lockfs'
import { boundCargo, boundNinja, isPlainCargo, limitTestThreads, rewriteJobs, withKnown } from './adjust'
import { isCargoClass } from './demand'
import type { RuleDemand } from './demand'
import type { Bounded, Shell } from './adjust'
import { mayPrefix } from './lowpriority'
import { cargoCounts } from './freespace'
import { runFolders } from './destination'
import { coveringLease, keptLeasesOf } from './leasehold'
import { liveFor } from './sampler'
import { sessionCwd } from './probes'
import { capacityIn, mostOf } from './capacity'
import { busyRule } from './busylive'
import { lowersJobs } from './busygate'
import { whoOf } from './toolviews'
import { BUDGET_MARGIN_MS, IN_HOOK_POLL_MS, IN_HOOK_SAFE_MS, IN_HOOK_WAIT_MS, REASON_MAX, WITHOUT_LEASE_LIMIT, WITHOUT_LIMIT, callToRun, notesFor, refusal, withNotes } from './shelljob'
import type { CallResult, LockJob, Refusal, ToolCallArgs } from './shelljob'
import type { Lease } from './records'
import type { Ctx } from './state'

// The shell guard in lease mode: a heavy command takes its own lease (sized from its rules' demand) around its run,
// or uses the pinned tool lease that covers it; refused, it is told who holds what and its owner is queued.

/** The busy answer of a claim not made in time. */
const busyClaim = (): LeaseClaimResult => ({ ok: false, kind: 'busy', why: 'busy' })

/** A lease refusal as the shell guard's refusal, for a command whose owner keeps the leases `kept`. */
export const refusalOfLease = (res: LeaseRefusal, kept: readonly Lease[]): Refusal => {
  const amounts = { ...(res.asked ? { amounts: res.asked } : {}), ...(res.ownerBusy ? { ownerBusy: res.ownerBusy } : {}) }
  if (res.kind === 'busy') return { held: [], error: res.why === 'waiting for a reading' ? 'waiting for a reading' : 'busy', ...amounts }
  return { held: heldViewsOf(res), ...amounts, ...(res.fitsWith !== undefined ? { fitsWith: res.fitsWith } : {}), ...(res.own ? { own: { blocks: res.own === 'blocks', text: ownText(res.own, kept, Object.keys(res.asked)) } } : {}) }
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

/** The lease a command needs, taken within what is left of the budget, waiting a little (never past it) while it does not fit, unless its owner's own leases block it. Fail closed. */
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
  while (!res.ok && res.kind === 'refused' && res.locks.length === 0 && res.own !== 'blocks' && waited < IN_HOOK_WAIT_MS && (await budget.left()) > IN_HOOK_SAFE_MS) {
    await $.clock.sleep(IN_HOOK_POLL_MS)
    waited += IN_HOOK_POLL_MS
    const again = await attempt()
    // Out of time is no answer: the refusal already judged stands, with its holders.
    if (!again.ok && again.kind === 'busy') break
    res = again
  }
  return res
}

/** How a build is held to a job count `k`, or why it cannot be (`unbound`: it then asks for all it uses); `active`: whether the owner is. */
type Limited = ({ held: Bounded & { k: number } } | { unbound: string }) & { active: boolean }

/** The shared profiles, where learning is on. */
async function profilesOf(c: Ctx, $: EngineInterface): Promise<Profiles | undefined> {
  return c.cfg.learn ? readProfiles($, v2Of(await layout(c, $))) : undefined
}

/**
 * How a build that would use every core by itself (cargo, ninja) is held to fewer: to the cores the owner's reserve leaves
 * while the owner is active; to the count it was queued with, since its reservation is sized for that, also once the owner
 * has left; and to the cores of the tool lease it runs in, unless those are too few to build with. Null for every other
 * command, and where none of these limits it. Told before the admission, by the reading the admission then uses too, so
 * that the lease is sized for the text that runs.
 */
async function limitFor(c: Ctx, $: EngineInterface, who: Who, job: LockJob, shell: Shell, budget: Budget): Promise<Limited | null> {
  const isCargo = isPlainCargo(job.demands)
  if (!c.cfg.ownerActive.on || !(isCargo || lowersJobs(job.demands))) return null
  const l = await layout(c, $)
  const cover = coveringLease(c, who, job.ids)?.lease
  if (!cover) {
    const read = capacitiesFor(c, $, l, job.ids).then(caps => liveFor(c, $, v2Of(l), job.ids, caps))
    await settleWithin($, read, (await budget.left()) - BUDGET_MARGIN_MS)
  }
  const caps = await capacitiesFor(c, $, l, job.ids)
  const cpu = capacityIn(caps, 'cpu')
  const most = mostOf(cpu)
  const active = cpu.full !== undefined
  const room = cover && !cover.exclusive.includes('cpu') ? cover.amounts.cpu ?? most : most
  const cap = Math.min(cpu.cap, cover ? most : queuedLimit(c, who) ?? most)
  if (cpu.mutex || (cap >= most && room >= most)) return null
  if (!mayPrefix(job.command, shell)) return { unbound: 'its text must stay first in the script', active }
  const known = isCargo ? await cargoCounts($, runFolders(job.command, await sessionCwd(c, $), l.isWindows), l.isWindows, most) : {}
  if ('unread' in known) return { unbound: known.unread, active }
  const bind = (k: number) => (isCargo ? boundCargo(job.command, job.demands, k, shell, known) : boundNinja(job.command, job.demands, k, shell))
  const profiles = room < most ? await profilesOf(c, $) : undefined
  const fitsRoom = (k: number): boolean => {
    const uses = planOf({ kind: 'rules', demands: bind(k)?.demands ?? job.demands, adjustJobs: false }, job.ids, caps, profiles).fixed?.amounts.cpu
    return uses !== undefined && uses <= room
  }
  const k = room < most ? largestFit(smallestJobs(most), cap, fitsRoom) ?? cap : cap
  if (k >= most) return null
  const held = bind(k)
  return held ? { held: { ...held, k }, active } : { unbound: 'its line cannot be changed safely, or names a count or a configuration itself', active }
}

/** The demands of a command left as written, with the counts its Cargo builds get from the environment or Cargo's configuration. */
async function asConfigured(c: Ctx, $: EngineInterface, job: LockJob): Promise<RuleDemand[]> {
  if (!job.demands.some(d => isCargoClass(d.cls))) return job.demands
  const l = await layout(c, $)
  const cpu = capacityIn(await capacitiesFor(c, $, l, job.ids), 'cpu')
  if (cpu.mutex) return job.demands
  const known = await cargoCounts($, runFolders(job.command, await sessionCwd(c, $), l.isWindows), l.isWindows, mostOf(cpu))
  return 'unread' in known ? job.demands : withKnown(job.command, job.demands, known)
}

/** Says when a command uses more cores than the tool lease it runs in holds, which nobody else's admission then sees. */
async function overLease(c: Ctx, $: EngineInterface, ask: Omit<LeaseAsk, 'deadline'>, claim: LeaseClaim, isSwitchOn: boolean): Promise<string[]> {
  const own = claim.hold.who.agentId === ask.who.agentId
  const { kind, amounts, exclusive } = claim.hold.lease
  const has = amounts.cpu
  if (!c.cfg.ownerActive.on || kind !== 'tool' || has === undefined || exclusive.includes('cpu')) return []
  const caps = await capacitiesFor(c, $, await layout(c, $), ask.ids)
  const cpu = capacityIn(caps, 'cpu')
  // The owner's switch refuses the larger lease this would advise.
  if (cpu.mutex || (isSwitchOn && cpu.full === undefined)) return []
  const uses = planOf(ask.want, ask.ids, caps, await profilesOf(c, $)).fixed?.amounts.cpu ?? 0
  // A count is worth naming from the smallest one adjustJobs would choose.
  const count = has >= smallestJobs(mostOf(cpu)) ? `give it a count of ${has}, or ` : ''
  const larger = `${own ? '' : 'have the main loop, whose lease this is, '}release the lease and acquire it again with cpu ${uses}`
  return uses > has ? [`${TAG} This command can use ${uses} cores and its lease holds ${has}: ${count}${larger}.${backgroundText(keptLeasesOf(c, claim.hold.who).map(h => h.lease))}`] : []
}

/** Runs a command with its lease, taken within the hook's budget, or refuses it; releases the lease when it ends (a background job keeps it). */
export async function runLeased(c: Ctx, $: EngineInterface, e: ToolCallArgs[1], next: ToolCallArgs[2], job: LockJob, budget: Budget): Promise<CallResult> {
  const who = await whoOf($, job.agentId)
  const shell = String(e.tool) === 'PowerShell' ? 'PowerShell' : 'Bash'
  // adjustJobs sizes a build only when its command can be rewritten to the count chosen. So does the owner's switch
  // while it is on, whatever the option says, but only for a tool that uses every core by itself (cargo, ninja), where
  // a count can only lower it: every other command is left as written.
  const busy = await busyRule(c, $)
  // In a tool lease no count is chosen: the lease is there already, and limitFor holds the build to it.
  const covered = busy === null && coveringLease(c, who, job.ids) !== undefined
  const adjust = !covered && (c.cfg.adjustJobs || (busy !== null && lowersJobs(job.demands))) && rewriteJobs(job.command, job.demands, 1, shell) !== null
  const limited = busy ? null : await limitFor(c, $, who, job, shell, budget)
  const held = limited && 'held' in limited ? limited.held : null
  const without = limited?.active === false ? WITHOUT_LEASE_LIMIT : WITHOUT_LIMIT
  const unbound = limited?.active && 'unbound' in limited && !adjust ? [`${TAG} This command ran ${WITHOUT_LIMIT}: ${limited.unbound}.`] : []
  // The permission check comes before the admission, so a command that must run as written is admitted for all it uses.
  const heldCall = held?.text && !adjust ? await callToRun(c, $, e, null, held.text, without) : null
  const asWritten = heldCall?.call === e
  // A count adjustJobs chooses stays open; the test threads are bounded either way.
  const demands = !held ? (adjust || busy ? job.demands : await asConfigured(c, $, job)) : adjust ? job.demands.map((d, i) => (d.jobs ? { ...d, jobs: { ...d.jobs, testThreads: held.demands[i]?.jobs?.testThreads } } : d)) : asWritten ? held.asWritten : held.demands
  const gpu = Number(/\bCUDA_VISIBLE_DEVICES\s*=\s*['"]?(\d+)/.exec(job.command)?.[1] ?? 0)
  const ask = { who, ids: job.ids, want: { kind: 'rules' as const, demands, adjustJobs: adjust, gpu }, hardware: job.labels, reason: job.command.slice(0, REASON_MAX), minutes: DEFAULT_EXPECTED_MIN, shared: false }
  const got = await leaseFor(c, $, ask, job, budget).catch((err: unknown) => ({ thrown: messageOf(err) }))
  if ('thrown' in got) return { deny: `${TAG} The hardware lock could not be checked (${got.thrown}); this command needs ${job.ids.join(', ')}.` }
  if (!got.ok) return { deny: await refusal(c, $, who, { ...job, ...(held && !asWritten ? { limit: held.k } : {}) }, refusalOfLease(await withAsked(c, $, ask, got).catch(() => got), keptLeasesOf(c, who).map(h => h.lease))) }
  const { claim } = got
  const ledgerNote = got.ledgerOnly.length > 0 ? [`${TAG} No reading of ${got.ledgerOnly.join(', ')} is available on this machine: admitted on the ledger alone (ledger only, no probe).`] : []
  const kept = claim.hold.who.agentId === who.agentId ? Object.keys(claim.hold.lease.amounts).sort() : []
  const notes = await notesFor(c, $, job, kept, ledgerNote)
  const k = claim.hold.lease.jobs
  const sized = adjust && k !== undefined && claim.hold.refs === 1 ? rewriteJobs(job.command, job.demands, k, shell) : null
  // While the switch is on, or the owner is active, a cargo test also runs its tests on no more threads than the limit.
  const threads = busy ? busy.sw.cores : adjust ? held?.k : undefined
  const rewritten = threads !== undefined ? limitTestThreads(sized ?? job.command, job.demands, Math.min(k ?? threads, threads), shell) ?? sized : sized
  let ran = false
  try {
    const over = await overLease(c, $, ask, claim, busy !== null).catch(() => [])
    const { call, notes: missed } = heldCall ?? await callToRun(c, $, e, rewritten, sized ? null : held?.text ?? null, without)
    const result = await budget.beneath(() => next(call))
    ran = result.deny === undefined && result.isError !== true
    return withNotes(result, ran ? [...notes, ...missed, ...unbound, ...over] : [])
  } finally {
    const frees = unclaimLease(c, $, claim, ran ? 'ran' : 'not-run')
    if (frees.length > 0) await settleWithin($, Promise.all(frees), (await budget.left()) - BUDGET_MARGIN_MS)
    setStatus(c, $)
  }
}
