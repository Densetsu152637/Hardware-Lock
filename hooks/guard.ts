import type { EngineInterface } from 'claude-code'

import { DEFAULT_EXPECTED_MIN, TAG, warnUnlocked } from './logic'
import type { Who } from './logic'
import { classify, isDetached, sortIds } from './resources'
import type { Classified } from './resources'
import type { RuleDemand } from './demand'
import type { Shell } from './adjust'
import { fieldsOf, hookBudget, messageOf, settleWithin, within } from './io'
import type { Budget } from './io'
import { layout } from './lockfs'
import { disksFor, sessionCwd } from './probes'
import { setStatus } from './panelive'
import { claimHolds, unclaim } from './holds'
import type { Claim, RunKind } from './holds'
import { busy, claimOnChain } from './acquire-set'
import { lowVolumes } from './freespace'
import type { ClaimAsk, ClaimResult } from './acquire-set'
import { whoOf } from './toolviews'
import { BUDGET_MARGIN_MS, IN_HOOK_POLL_MS, IN_HOOK_SAFE_MS, IN_HOOK_WAIT_MS, REASON_MAX, callToRun, notesFor, refusal, withNotes } from './shelljob'
import type { CallResult, LockJob, ToolCallArgs } from './shelljob'
import { runLeased } from './leaseguard'
import type { Config, Ctx } from './state'

// The shell guard: a heavy-looking Bash or PowerShell command takes the locks it needs around its run, or is refused.

const SHELLS = new Set(['Bash', 'PowerShell'])

/** What a command needs: nothing, a set of resources, or not known (the classification or the disk lookup failed). */
type Need =
  | { kind: 'none' }
  | { kind: 'needs'; ids: string[]; labels: string; buildOnly: boolean; demands: RuleDemand[]; /** A Cargo build: the volumes it writes to below their free space limit. */ low: string; /** Why each disk is counted. */ disks: string }
  | { kind: 'unclassified'; error: string }
  | { kind: 'unresolved'; error: string; labels: string }

/** The classification of a command, or why it failed. */
const classified = (c: Ctx, command: string, shell: Shell): { ok: true; cls: Classified } | { ok: false; error: string } => {
  try { return { ok: true, cls: classify(command, c.cfg.rules, { builds: c.cfg.builds, shell }) } } catch (err) { return { ok: false, error: messageOf(err) } }
}

async function needFor(c: Ctx, $: EngineInterface, command: string, shell: Shell): Promise<Need> {
  const got = classified(c, command, shell)
  if (!got.ok) return { kind: 'unclassified', error: got.error }
  const { cls } = got
  if (cls.isExempt || (cls.resources.length === 0 && !cls.wantsDisk)) return { kind: 'none' }
  const labels = cls.labels.join(', ')
  try {
    const l = await layout(c, $)
    const cwd = cls.wantsDisk ? await sessionCwd(c, $) : ''
    const use = cls.wantsDisk ? await disksFor(c, $, l, cwd, { command, withCwd: cls.wantsCwdDisk }) : { ids: [], why: {} }
    const why = use.ids.map(id => `${id} (${use.why[id] ?? 'named'})`).join('; ')
    const low = cls.wantsDisk && cls.labels.includes('cargo') ? await lowVolumes($, { command, cwd, isWindows: l.isWindows }, c.cfg.minFreeDiskGiB) : ''
    return { kind: 'needs', ids: sortIds([...cls.resources, ...use.ids]), labels, buildOnly: cls.buildOnly, demands: cls.demands, low, disks: why }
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
    const res = await within<ClaimResult>($, (await budget.left()) - BUDGET_MARGIN_MS, abandoned => claimOnChain(c, $, { ...ask, info: { ...ask.info, abandoned } }), {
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
  while (!res.ok && !res.error && waited < IN_HOOK_WAIT_MS && (await budget.left()) > IN_HOOK_SAFE_MS) {
    await $.clock.sleep(IN_HOOK_POLL_MS)
    waited += IN_HOOK_POLL_MS
    res = await attempt()
  }
  return res
}

/** The shell command a tool call runs, when it is a Bash or PowerShell call with a command. */
const shellCallOf = (e: { tool: unknown; agentId?: unknown }): { command: string; shell: Shell; run: RunKind; agentId: unknown } | null => {
  if (!SHELLS.has(String(e.tool))) return null
  const f = fieldsOf(e)
  const command = f.get('command')
  if (typeof command !== 'string') return null
  const shell: Shell = e.tool === 'PowerShell' ? 'PowerShell' : 'Bash'
  return { command, shell, run: f.get('run_in_background') === true || isDetached(command, shell) ? 'background' : 'foreground', agentId: e.agentId }
}


/** What becomes of a command: it runs as it is (with notes for the model), it is refused, or it runs with its locks. */
type Verdict =
  | { kind: 'run'; notes: string[] }
  | { kind: 'deny'; reason: string }
  | { kind: 'lock'; ids: string[]; labels: string; buildOnly: boolean; demands: RuleDemand[]; disks: string }

/** The verdict on a command from what it needs and the enforcement mode (never 'off': the guard does not look then). */
const verdictFor = (enforce: Config['enforce'], need: Need): Verdict => {
  switch (need.kind) {
    case 'none': return { kind: 'run', notes: [] }
    // Whether it is heavy is not known: it runs, and the model is told it ran without a lock.
    case 'unclassified': return { kind: 'run', notes: [`${TAG} The hardware lock could not classify this command (${need.error}); it ran without a lock. If it is a heavy hardware run, take the locks with hardware_lock first.`] }
    case 'unresolved': return enforce === 'warn'
      ? { kind: 'run', notes: [warnUnlocked(need.labels)] }
      : { kind: 'deny', reason: `${TAG} The hardware lock could not be checked (${need.error}); this command looks like ${need.labels || 'a heavy run'} and is not run without it.` }
    case 'needs': {
      const full = need.low && `${TAG} Disk nearly full: ${need.low}. This command looks like ${need.labels}, which writes to disk`
      if (enforce === 'warn') return { kind: 'run', notes: [warnUnlocked(`${need.labels}: ${need.ids.join(', ')}`), ...(full ? [`${full}.`] : [])] }
      // Refused before anything is taken or queued: waiting frees no space.
      if (full) return { kind: 'deny', reason: `${full}, so it was not run. Free space first (commands that delete or clean are not refused) or write to another disk; the limit is the minFreeDiskGiB option.` }
      return { kind: 'lock', ids: need.ids, labels: need.labels, buildOnly: need.buildOnly, demands: need.demands, disks: need.disks }
    }
  }
}

/** Runs a command with the locks it needs, taken within the hook's budget, or refuses it; frees what it took when it ends. */
async function runLocked(c: Ctx, $: EngineInterface, e: ToolCallArgs[1], next: ToolCallArgs[2], job: LockJob, budget: Budget): Promise<CallResult> {
  const { ids } = job
  const who = await whoOf($, job.agentId)
  const ask: ClaimAsk = { who, ids, run: job.run, info: { hardware: job.labels, reason: job.command.slice(0, REASON_MAX), minutes: DEFAULT_EXPECTED_MIN, shared: false } }
  // Every wait here counts against the plugin's HOOK_CAP_MS (io.ts), as under the 10 s budget it was designed for; a hook that overran it would let the command run unlocked.
  // So each take is given what is left minus a margin, and when there is none the command is refused (fail closed).
  const got = await claimFor(c, $, ask, budget).catch((err: unknown) => ({ thrown: messageOf(err) }))
  if ('thrown' in got) return { deny: `${TAG} The hardware lock could not be checked (${got.thrown}); this command needs ${ids.join(', ')}.` }
  if (!got.ok) return { deny: await refusal(c, $, who, job, got) }
  const claims = got.claims
  // The holds that are this owner's own: those it can release (a main loop's shared hold is the main loop's to release).
  const notes = await notesFor(c, $, job, claims.filter(cl => cl.hold.who.agentId === who.agentId).map(cl => cl.hold.id))
  let ran = false
  try {
    const { call, notes: missed } = await callToRun(c, $, e, null, null)
    const result = await budget.beneath(() => next(call))
    ran = result.deny === undefined && result.isError !== true
    return withNotes(result, ran ? [...notes, ...missed] : [])
  } finally {
    // A background job that did not run (refused, failed or thrown) keeps nothing: its holds are freed like a foreground command's.
    const frees = unclaim(c, $, claims, ran ? 'ran' : 'not-run')
    if (frees.length > 0) await settleWithin($, Promise.all(frees), (await budget.left()) - BUDGET_MARGIN_MS)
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
  const budget = await hookBudget($, next)
  const verdict = verdictFor(c.cfg.enforce, await needFor(c, $, call.command, call.shell))
  switch (verdict.kind) {
    case 'run': return withNotes(await next(e), verdict.notes)
    case 'deny': return { deny: verdict.reason }
    case 'lock': {
      const job: LockJob = { command: call.command, run: call.run, agentId: call.agentId, ids: verdict.ids, labels: verdict.labels, buildOnly: verdict.buildOnly, demands: verdict.demands, disks: verdict.disks }
      return c.cfg.lockModel === 'leases' ? runLeased(c, $, e, next, job, budget) : runLocked(c, $, e, next, job, budget)
    }
  }
}
