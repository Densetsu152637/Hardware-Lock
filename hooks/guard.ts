import type { EngineInterface, EventResult, Hook } from 'claude-code'

import { DEFAULT_EXPECTED_MIN, TAG, denyHeld, warnUnlocked } from './logic'
import type { Who } from './logic'
import { classify, isDetached, loadWarnings, sortIds } from './resources'
import { fieldsOf, messageOf, settleWithin, within } from './io'
import type { Budget } from './io'
import { layout } from './lockfs'
import { coveringHold } from './judge'
import { disksFor, readNow, sessionCwd } from './probes'
import { setStatus } from './panelive'
import { claimHolds, unclaim } from './holds'
import type { Claim } from './holds'
import { busy, claimOnChain } from './acquire-set'
import type { AcquireInfo, ClaimResult, Refused } from './acquire-set'
import { queueWithin } from './waiting'
import { whoOf } from './tool'
import type { Config, Ctx } from './state'

// The shell guard: a heavy-looking Bash or PowerShell command takes the locks it needs around its run, or is refused.

const SHELLS = new Set(['Bash', 'PowerShell'])
/** The hook waits this long at most for a busy resource, polling this often, and only while this much of its 10 s budget is left. */
const IN_HOOK_WAIT_MS = 6_000
const IN_HOOK_POLL_MS = 500
const IN_HOOK_SAFE_MS = 2_500

/** What a command needs: nothing, a set of resources, or not known (the classification or the disk lookup failed). */
type Need =
  | { kind: 'none' }
  | { kind: 'needs'; ids: string[]; labels: string; buildOnly: boolean }
  | { kind: 'unclassified'; error: string }
  | { kind: 'unresolved'; error: string; labels: string }

async function needFor(c: Ctx, $: EngineInterface, command: string): Promise<Need> {
  let cls: ReturnType<typeof classify>
  try { cls = classify(command, c.cfg.rules, { builds: c.cfg.builds }) } catch (err) { return { kind: 'unclassified', error: messageOf(err) } }
  if (cls.isExempt || (cls.resources.length === 0 && !cls.wantsDisk)) return { kind: 'none' }
  const labels = cls.labels.join(', ')
  try {
    const l = await layout(c, $)
    const disks = cls.wantsDisk ? await disksFor(c, $, l, command, await sessionCwd(c, $), cls.wantsCwdDisk) : []
    return { kind: 'needs', ids: sortIds([...cls.resources, ...disks]), labels, buildOnly: cls.buildOnly }
  } catch (err) {
    return { kind: 'unresolved', error: messageOf(err), labels }
  }
}

/**
 * The locks a command needs, for this command: at once when the owner holds them all, else taken on the chain within
 * what is left of the budget, waiting a little (never past the budget) while they are busy. Fail closed.
 */
async function claimFor(c: Ctx, $: EngineInterface, who: Who, ids: readonly string[], background: boolean, info: AcquireInfo, budget: Budget): Promise<ClaimResult> {
  const now = claimHolds(c, who, ids, background)
  if (now) return { ok: true, claims: now }
  const attempt = async (): Promise<ClaimResult> => {
    const res = await within<ClaimResult>($, budget.left() - 1_500, abandoned => claimOnChain(c, $, who, ids, background, { ...info, abandoned }),
      busy, message => ({ ok: false, held: [], error: message }),
      late => { if (late.ok) void Promise.all(unclaim(c, $, late.claims, false)).catch(() => undefined) })
    if (res.ok && budget.aborted()) {
      // The dispatch was given up while this took the locks: nobody will use or release them.
      void Promise.all(unclaim(c, $, res.claims, false)).catch(() => undefined)
      return busy()
    }
    return res
  }
  let res = await attempt()
  let waited = 0
  while (!res.ok && !res.error && waited < IN_HOOK_WAIT_MS && budget.left() > IN_HOOK_SAFE_MS) {
    await $.clock.sleep(IN_HOOK_POLL_MS)
    waited += IN_HOOK_POLL_MS
    res = await attempt()
  }
  return res
}

/** The refusal of a command whose locks were not had; the owner is queued for them unless queueing cannot help. */
async function refusal(c: Ctx, $: EngineInterface, who: Who, ids: readonly string[], labels: string, command: string, res: Refused, budget: Budget): Promise<string> {
  if (res.error && res.error !== 'busy') return `${TAG} This command needs ${ids.join(', ')} but the lock could not be taken (${res.error}).`
  // A subagent whose own main loop holds it cannot be helped by queueing: the main loop has to share or release.
  const ownMain = who.agentId !== '' && res.held.some(h => h.holder && h.holder.sessionId === who.sessionId && h.holder.agentId === '')
  const agent = who.agentId !== ''
  const missing = sortIds(ids.filter(id => !coveringHold(c, who, id)))
  if (!ownMain) {
    try { await queueWithin(c, $, await layout(c, $), who, missing.length > 0 ? missing : [...ids], labels, command.slice(0, 120), await $.clock.now(), 0) } catch { /* the refusal stands */ }
  }
  if (res.error === 'busy') {
    return `${TAG} The hardware lock was busy and could not be checked in time for this command (it needs ${ids.join(', ')}). ${agent ? 'You are queued: do other ready work and retry this command later (hardware_lock status shows the queue).' : 'This session is queued for it (hardware_lock status shows the queue): do other ready work and retry the command later; do not run it another way.'}`
  }
  return denyHeld(`${labels}: ${ids.join(', ')}`, res.held, await $.clock.now(), { agent, queued: !ownMain, ownMain })
}

/** The advisory notes a command runs with: a loaded machine, and for a background job the lock it keeps. */
async function notesFor(c: Ctx, $: EngineInterface, who: Who, ids: readonly string[], buildOnly: boolean, claims: readonly Claim[], background: boolean): Promise<string[]> {
  const notes: string[] = []
  if (!buildOnly) {
    try {
      const found = loadWarnings(await readNow(c, $, await layout(c, $), ids), [...ids], c.cfg.th)
      if (found.length > 0) notes.push(`${TAG} Load check before running (${ids.join(', ')}): ${found.join('; ')}. The run goes ahead; its timing or success may suffer.`)
    } catch { /* the check is advisory */ }
  }
  // The holds that are this owner's own: those it can release (a main loop's shared hold is the main loop's to release).
  const kept = claims.filter(cl => cl.hold.who.agentId === who.agentId).map(cl => cl.hold.id)
  if (background && kept.length > 0) {
    notes.push(`${TAG} This background command holds the hardware lock for ${kept.join(', ')} until you call hardware_lock with action "release" (or the session ends): release it when the job finishes.`)
  }
  return notes
}

/** The shell command a tool call runs, when it is a Bash or PowerShell call with a command. */
const shellCallOf = (e: { tool: unknown; agentId?: unknown }): { command: string; background: boolean; agentId: unknown } | null => {
  if (!SHELLS.has(String(e.tool))) return null
  const f = fieldsOf(e)
  const command = f.get('command')
  if (typeof command !== 'string') return null
  return { command, background: f.get('run_in_background') === true || isDetached(command), agentId: e.agentId }
}

type ShellCall = NonNullable<ReturnType<typeof shellCallOf>>
type ToolCallArgs = Parameters<Hook<'tool.call'>>
type CallResult = EventResult<'tool.call'>

/** What becomes of a command: it runs as it is (with notes for the model), it is refused, or it runs with its locks. */
type Verdict =
  | { kind: 'run'; notes: string[] }
  | { kind: 'deny'; reason: string }
  | { kind: 'lock'; ids: string[]; labels: string; buildOnly: boolean }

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
async function runLocked(c: Ctx, $: EngineInterface, e: ToolCallArgs[1], next: ToolCallArgs[2], job: ShellCall & Extract<Verdict, { kind: 'lock' }>): Promise<CallResult> {
  const { ids, labels, buildOnly } = job
  const who = await whoOf($, job.agentId)
  const info: AcquireInfo = { hardware: labels, reason: job.command.slice(0, 120), minutes: DEFAULT_EXPECTED_MIN, shared: false }
  // Every wait here counts against the hook's 10 s budget; a hook that overran it would let the command run unlocked.
  // So each take is given what is left minus a margin, and when there is none the command is refused (fail closed).
  const budget: Budget = { left: () => next.budget?.remainingMs ?? 0, aborted: () => next.signal?.aborted === true }
  let got: ClaimResult
  try {
    got = await claimFor(c, $, who, ids, job.background, info, budget)
  } catch (err) {
    return { deny: `${TAG} The hardware lock could not be checked (${messageOf(err)}); this command needs ${ids.join(', ')}.` }
  }
  if (!got.ok) return { deny: await refusal(c, $, who, ids, labels, job.command, got, budget) }
  const claims = got.claims
  const notes = await notesFor(c, $, who, ids, buildOnly, claims, job.background)
  let ran = false
  try {
    const result = await next(e)
    ran = result.deny === undefined && result.isError !== true
    return withNotes(result, ran ? notes : [])
  } finally {
    // A background job that did not run (refused, failed or thrown) keeps nothing: its holds are freed like a foreground command's.
    const frees = unclaim(c, $, claims, ran)
    if (frees.length > 0) await settleWithin($, Promise.all(frees), (next.budget?.remainingMs ?? 0) - 1_500)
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
