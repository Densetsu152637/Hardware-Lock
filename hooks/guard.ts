import type { EngineInterface, EventResult, Hook } from 'claude-code'

import { DEFAULT_EXPECTED_MIN, TAG, denyHeld, warnUnlocked } from './logic'
import type { Who } from './logic'
import { classify, isDetached, sortIds } from './resources'
import type { Classified } from './resources'
import { fieldsOf, messageOf, settleWithin, within } from './io'
import type { Budget } from './io'
import { layout } from './lockfs'
import { coveringHold } from './judge'
import { disksFor, loadCheck, sessionCwd } from './probes'
import { setStatus } from './panelive'
import { claimHolds, unclaim } from './holds'
import type { Claim, RunKind } from './holds'
import { busy, claimOnChain } from './acquire-set'
import type { ClaimAsk, ClaimResult, Refused } from './acquire-set'
import { queueWithin } from './waiting'
import { whoOf } from './toolviews'
import type { Config, Ctx } from './state'

// The shell guard: a heavy-looking Bash or PowerShell command takes the locks it needs around its run, or is refused.

const SHELLS = new Set(['Bash', 'PowerShell'])
/** The hook waits this long at most for a busy resource, polling this often, and only while this much of its 10 s budget is left. */
const IN_HOOK_WAIT_MS = 6_000
const IN_HOOK_POLL_MS = 500
const IN_HOOK_SAFE_MS = 2_500
/** What a take or a release leaves of the hook's budget for the hook's own answer. */
const BUDGET_MARGIN_MS = 1_500
/** The command text kept as a lock's reason (others read it). */
const REASON_MAX = 120

/** What a command needs: nothing, a set of resources, or not known (the classification or the disk lookup failed). */
type Need =
  | { kind: 'none' }
  | { kind: 'needs'; ids: string[]; labels: string; buildOnly: boolean }
  | { kind: 'unclassified'; error: string }
  | { kind: 'unresolved'; error: string; labels: string }

/** The classification of a command, or why it failed. */
const classified = (c: Ctx, command: string): { ok: true; cls: Classified } | { ok: false; error: string } => {
  try { return { ok: true, cls: classify(command, c.cfg.rules, { builds: c.cfg.builds }) } } catch (err) { return { ok: false, error: messageOf(err) } }
}

async function needFor(c: Ctx, $: EngineInterface, command: string): Promise<Need> {
  const got = classified(c, command)
  if (!got.ok) return { kind: 'unclassified', error: got.error }
  const { cls } = got
  if (cls.isExempt || (cls.resources.length === 0 && !cls.wantsDisk)) return { kind: 'none' }
  const labels = cls.labels.join(', ')
  try {
    const l = await layout(c, $)
    const disks = cls.wantsDisk ? await disksFor(c, $, l, await sessionCwd(c, $), { command, withCwd: cls.wantsCwdDisk }) : []
    return { kind: 'needs', ids: sortIds([...cls.resources, ...disks]), labels, buildOnly: cls.buildOnly }
  } catch (err) {
    return { kind: 'unresolved', error: messageOf(err), labels }
  }
}

/** Takes a claim's counts off again, detached: nobody will use or release what it took. */
function dropClaims(c: Ctx, $: EngineInterface, claims: readonly Claim[]) {
  void Promise.all(unclaim(c, $, claims, 'not-run')).catch(() => undefined)
}

/**
 * The locks a command needs, for this command: at once when the owner holds them all, else taken on the chain within
 * what is left of the budget, waiting a little (never past the budget) while they are busy. Fail closed.
 */
async function claimFor(c: Ctx, $: EngineInterface, ask: ClaimAsk, budget: Budget): Promise<ClaimResult> {
  const now = claimHolds(c, ask.who, ask.ids, ask.run)
  if (now) return { ok: true, claims: now }
  const attempt = async (): Promise<ClaimResult> => {
    const res = await within<ClaimResult>($, budget.left() - BUDGET_MARGIN_MS, abandoned => claimOnChain(c, $, { ...ask, info: { ...ask.info, abandoned } }), {
      busy, error: message => ({ ok: false, held: [], error: message }), late: late => { if (late.ok) dropClaims(c, $, late.claims) },
    })
    if (res.ok && budget.aborted()) {
      // The dispatch was given up while this took the locks.
      dropClaims(c, $, res.claims)
      return busy()
    }
    return res
  }
  // Tries again while the locks are busy, as long as the wait and the budget allow.
  let res = await attempt()
  let waited = 0
  while (!res.ok && !res.error && waited < IN_HOOK_WAIT_MS && budget.left() > IN_HOOK_SAFE_MS) {
    await $.clock.sleep(IN_HOOK_POLL_MS)
    waited += IN_HOOK_POLL_MS
    res = await attempt()
  }
  return res
}

/** The shell command a tool call runs, when it is a Bash or PowerShell call with a command. */
const shellCallOf = (e: { tool: unknown; agentId?: unknown }): { command: string; run: RunKind; agentId: unknown } | null => {
  if (!SHELLS.has(String(e.tool))) return null
  const f = fieldsOf(e)
  const command = f.get('command')
  if (typeof command !== 'string') return null
  return { command, run: f.get('run_in_background') === true || isDetached(command) ? 'background' : 'foreground', agentId: e.agentId }
}

type ShellCall = NonNullable<ReturnType<typeof shellCallOf>>
type ToolCallArgs = Parameters<Hook<'tool.call'>>
type CallResult = EventResult<'tool.call'>

/** What becomes of a command: it runs as it is (with notes for the model), it is refused, or it runs with its locks. */
type Verdict =
  | { kind: 'run'; notes: string[] }
  | { kind: 'deny'; reason: string }
  | { kind: 'lock'; ids: string[]; labels: string; buildOnly: boolean }

/** A command to run with its locks: the call and what it needs. */
type LockJob = ShellCall & Extract<Verdict, { kind: 'lock' }>

/** The refusal of a command whose locks were not had; the owner is queued for them unless queueing cannot help. */
async function refusal(c: Ctx, $: EngineInterface, who: Who, job: LockJob, res: Refused): Promise<string> {
  const { ids, labels } = job
  if (res.error && res.error !== 'busy') return `${TAG} This command needs ${ids.join(', ')} but the lock could not be taken (${res.error}).`
  // A subagent whose own main loop holds it cannot be helped by queueing: the main loop has to share or release.
  const ownMain = who.agentId !== '' && res.held.some(h => h.holder && h.holder.sessionId === who.sessionId && h.holder.agentId === '')
  const agent = who.agentId !== ''
  const missing = sortIds(ids.filter(id => !coveringHold(c, who, id)))
  if (!ownMain) {
    try {
      const look = { l: await layout(c, $), now: await $.clock.now() }
      await queueWithin(c, $, look, { who, ids: missing.length > 0 ? missing : [...ids], hardware: labels, reason: job.command.slice(0, REASON_MAX) }, 0)
    } catch { /* the refusal stands */ }
  }
  if (res.error === 'busy') {
    return `${TAG} The hardware lock was busy and could not be checked in time for this command (it needs ${ids.join(', ')}). ${agent ? 'You are queued: do other ready work and retry this command later (hardware_lock status shows the queue).' : 'This session is queued for it (hardware_lock status shows the queue): do other ready work and retry the command later; do not run it another way.'}`
  }
  return denyHeld(`${labels}: ${ids.join(', ')}`, res.held, await $.clock.now(), { agent, queued: !ownMain, ownMain })
}

/** The advisory notes a command runs with: a loaded machine, and for a background job the lock it keeps. */
async function notesFor(c: Ctx, $: EngineInterface, who: Who, job: LockJob, claims: readonly Claim[]): Promise<string[]> {
  const { ids } = job
  const found = job.buildOnly ? [] : await loadCheck(c, $, ids)
  const loadNote = found.length > 0 ? [`${TAG} Load check before running (${ids.join(', ')}): ${found.join('; ')}. The run goes ahead; its timing or success may suffer.`] : []
  // The holds that are this owner's own: those it can release (a main loop's shared hold is the main loop's to release).
  const kept = claims.filter(cl => cl.hold.who.agentId === who.agentId).map(cl => cl.hold.id)
  const keptNote = job.run === 'background' && kept.length > 0
    ? [`${TAG} This background command holds the hardware lock for ${kept.join(', ')} until you call hardware_lock with action "release" (or the session ends): release it when the job finishes.`]
    : []
  return [...loadNote, ...keptNote]
}

/** The verdict on a command from what it needs and the enforcement mode (never 'off': the guard does not look then). */
const verdictFor = (enforce: Config['enforce'], need: Need): Verdict => {
  switch (need.kind) {
    case 'none': return { kind: 'run', notes: [] }
    // Whether it is heavy is not known: it runs, and the model is told it ran without a lock.
    case 'unclassified': return { kind: 'run', notes: [`${TAG} The hardware lock could not classify this command (${need.error}); it ran without a lock. If it is a heavy hardware run, take the locks with hardware_lock first.`] }
    case 'unresolved': return enforce === 'warn'
      ? { kind: 'run', notes: [warnUnlocked(need.labels)] }
      : { kind: 'deny', reason: `${TAG} The hardware lock could not be checked (${need.error}); this command looks like ${need.labels || 'a heavy run'} and is not run without it.` }
    case 'needs': return enforce === 'warn'
      ? { kind: 'run', notes: [warnUnlocked(`${need.labels}: ${need.ids.join(', ')}`)] }
      : { kind: 'lock', ids: need.ids, labels: need.labels, buildOnly: need.buildOnly }
  }
}

/** A command's result with the notes added for the model, unless it was refused or failed, or there are none. */
const withNotes = (ran: CallResult, notes: string[]): CallResult =>
  ran.deny !== undefined || ran.isError === true || notes.length === 0 ? ran : { ...ran, context: [...(ran.context ?? []), ...notes] }

/** Runs a command with the locks it needs, taken within the hook's budget, or refuses it; frees what it took when it ends. */
async function runLocked(c: Ctx, $: EngineInterface, e: ToolCallArgs[1], next: ToolCallArgs[2], job: LockJob): Promise<CallResult> {
  const { ids } = job
  const who = await whoOf($, job.agentId)
  const ask: ClaimAsk = { who, ids, run: job.run, info: { hardware: job.labels, reason: job.command.slice(0, REASON_MAX), minutes: DEFAULT_EXPECTED_MIN, shared: false } }
  // Every wait here counts against the hook's 10 s budget; a hook that overran it would let the command run unlocked.
  // So each take is given what is left minus a margin, and when there is none the command is refused (fail closed).
  const budget: Budget = { left: () => next.budget?.remainingMs ?? 0, aborted: () => next.signal?.aborted === true }
  const got = await claimFor(c, $, ask, budget).catch((err: unknown) => ({ thrown: messageOf(err) }))
  if ('thrown' in got) return { deny: `${TAG} The hardware lock could not be checked (${got.thrown}); this command needs ${ids.join(', ')}.` }
  if (!got.ok) return { deny: await refusal(c, $, who, job, got) }
  const claims = got.claims
  const notes = await notesFor(c, $, who, job, claims)
  let ran = false
  try {
    const result = await next(e)
    ran = result.deny === undefined && result.isError !== true
    return withNotes(result, ran ? notes : [])
  } finally {
    // A background job that did not run (refused, failed or thrown) keeps nothing: its holds are freed like a foreground command's.
    const frees = unclaim(c, $, claims, ran ? 'ran' : 'not-run')
    if (frees.length > 0) await settleWithin($, Promise.all(frees), (next.budget?.remainingMs ?? 0) - BUDGET_MARGIN_MS)
    setStatus(c, $)
  }
}

/**
 * The shell guard of `tool.call`: a heavy-looking Bash or PowerShell command takes what it competes for around its run
 * (subagents hold their own locks unless the main loop shared its own), runs with a reminder in warn mode, or is refused
 * with the holders named and its owner queued. Any other call goes on untouched. Fails closed: when the locks cannot be
 * checked the command is refused. Side effects: takes and frees locks, queues the owner, updates the status line.
 */
export async function guardShell(c: Ctx, $: EngineInterface, e: ToolCallArgs[1], next: ToolCallArgs[2]): Promise<CallResult> {
  const call = c.cfg.enforce === 'off' ? null : shellCallOf(e)
  if (!call) return next(e)
  const verdict = verdictFor(c.cfg.enforce, await needFor(c, $, call.command))
  switch (verdict.kind) {
    case 'run': return withNotes(await next(e), verdict.notes)
    case 'deny': return { deny: verdict.reason }
    case 'lock': return runLocked(c, $, e, next, { ...call, ...verdict })
  }
}
