import type { EngineInterface } from 'claude-code'

import type { Who } from './logic'
import type { Lease } from './records'
import { GUARD_MAX_MS, guardIsOurs, newToken, releaseGuard, takeGuard } from './ledgerguard'
import type { Tenure, V2 } from './ledgerguard'
import { commitLease, leaseDirName, removeLeaseDir, scanLeases } from './leasefs'
import type { LeaseEntry } from './leasefs'
import type { Shortfall, Usage } from './ledger'
import type { Ctx } from './state'

// The serial step of an admission: inside one guard tenure, list the leases (reclaiming dead ones), decide, build the
// lease in a temp directory and commit it by rename, then check the guard is still ours; a holder that lost it withdraws
// the lease before its command runs. Readings and other slow probes are taken by the caller, before this step.

/** What a decision grants: amounts per id, the exclusive ids, and the parallelism an elastic job was sized for. */
export type Granted = { amounts: Usage; exclusive: string[]; jobs?: number }

/** What a decision found: a grant, or the resources that refused it. */
export type Decided = { ok: true; grant: Granted } | { ok: false; short: Shortfall[] }

/** The lease's descriptive fields; the step fills in its id, token, times and the grant. */
export type LeaseInfo = Pick<Lease, 'sessionId' | 'agentId' | 'agentName' | 'hardware' | 'reason' | 'class' | 'kind' | 'shared' | 'baselines'> & {
  minutes: number
  /** A reservation's length (ms from the commit); 0 for any other kind. */
  reserveMs: number
}

/** One admission's serial step: who asks, by when the guard must be had, what the lease says, and the dir of a lease it replaces in the same step. */
export type StepAsk = { who: Who; deadline: number; info: LeaseInfo; replaces?: string }

/** What the serial step came to: a committed lease, a refusal with the active leases it saw, or 'busy' (no guard in time, an unreadable lease, a lost tenure). */
export type StepResult =
  | { ok: true; name: string; lease: Lease; active: LeaseEntry[] }
  | { ok: false; kind: 'refused'; short: Shortfall[]; active: LeaseEntry[] }
  | { ok: false; kind: 'busy'; why: string }

const MINUTE_MS = 60_000

/** The lease record of a grant committed at `now`. */
const leaseOf = (info: LeaseInfo, grant: Granted, now: number): Lease => ({
  v: 2, leaseId: newToken(now), token: newToken(now), sessionId: info.sessionId, agentId: info.agentId, agentName: info.agentName,
  hardware: info.hardware, reason: info.reason, class: info.class, amounts: grant.amounts, exclusive: grant.exclusive,
  ...(grant.jobs !== undefined ? { jobs: grant.jobs } : {}), kind: info.kind, reservedUntil: info.reserveMs > 0 ? now + info.reserveMs : 0,
  shared: info.shared, acquiredAt: now, expectedEndAt: now + info.minutes * MINUTE_MS, heartbeatAt: now,
  ...(info.baselines ? { baselines: info.baselines } : {}),
})

/** The rest of a step once the guard is held: scan, decide, commit, recheck. The guard is released by the caller. */
async function inTenure(c: Ctx, $: EngineInterface, v: V2, t: Tenure, ask: StepAsk, decide: (active: readonly Lease[]) => Decided): Promise<StepResult> {
  const scan = await scanLeases(c, $, v, await $.clock.now(), true)
  if (scan.kind === 'failed') return { ok: false, kind: 'busy', why: 'the leases could not be listed' }
  if (scan.busy) return { ok: false, kind: 'busy', why: 'a lease record could not be read' }
  const others = scan.active.filter(e => e.name !== ask.replaces)
  const decided = decide(others.map(e => e.lease))
  if (!decided.ok) return { ok: false, kind: 'refused', short: decided.short, active: scan.active }
  const now = await $.clock.now()
  const lease = leaseOf(ask.info, decided.grant, now)
  const name = await commitLease($, v, leaseDirName(ask.who, now), lease, async () => (await $.clock.now()) - t.takenAt < GUARD_MAX_MS)
  if (!name) return { ok: false, kind: 'busy', why: 'the lease could not be committed in time' }
  if (!(await guardIsOurs($, v, t))) {
    // Another admitter took the guard over while this one was deciding: withdraw before the command runs.
    await removeLeaseDir($, v, name, 'withdrawn')
    return { ok: false, kind: 'busy', why: 'the ledger guard was lost' }
  }
  if (ask.replaces) await removeLeaseDir($, v, ask.replaces, 'replaced')
  return { ok: true, name, lease, active: others }
}

/**
 * Runs one admission's serial step: takes the guard by `ask.deadline`, scans the leases (reclaiming dead ones), asks
 * `decide` (pure) with every active lease but the one `ask.replaces`, commits the grant as a new lease, and confirms the
 * guard is still this tenure's (else the lease is withdrawn). Releases the guard. Never throws.
 */
export async function admitStep(c: Ctx, $: EngineInterface, v: V2, ask: StepAsk, decide: (active: readonly Lease[]) => Decided): Promise<StepResult> {
  const t = await takeGuard(c, $, v, ask.deadline)
  if (!t) return { ok: false, kind: 'busy', why: 'the ledger guard could not be had in time' }
  try {
    return await inTenure(c, $, v, t, ask, decide)
  } catch {
    return { ok: false, kind: 'busy', why: 'the ledger step failed' }
  } finally {
    await releaseGuard($, v, t)
  }
}
