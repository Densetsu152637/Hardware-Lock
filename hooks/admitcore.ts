import type { EngineInterface } from 'claude-code'

import { safeId } from './logic'
import type { Layout, Who } from './logic'
import type { Lease, Owner } from './records'
import { GUARD_MAX_MS, guardIsOurs, newToken, releaseGuard, takeGuard } from './ledgerguard'
import type { Tenure, V2 } from './ledgerguard'
import { commitLease, leaseDirName, removeLeaseDir, scanLeases } from './leasefs'
import type { LeaseEntry } from './leasefs'
import type { Shortfall, Usage } from './ledger'
import { bridgeIdsFor, dropBridges, ensureBridge, sweepBridges, verifyBridges } from './bridge'
import type { BridgeRef } from './bridge'
import type { Ctx } from './state'

// The serial step of an admission: inside one guard tenure, list the leases (reclaiming dead ones), decide, build the
// lease in a temp directory and commit it by rename, then check the guard is still ours; a holder that lost it withdraws
// the lease before its command runs. Readings and other slow probes are taken by the caller, before this step.

/** What a decision grants: amounts per id, the exclusive ids, and the parallelism an elastic job was sized for. */
export type Granted = { amounts: Usage; exclusive: string[]; jobs?: number; /** The unscaled priors the amounts came from. */ priors?: Usage; /** Memory used at admission, per memory resource. */ baselines?: Usage }

/** What a decision found: a grant, the resources that refused it, or that a reading it needs is too old to decide on now. */
export type Decided = { ok: true; grant: Granted } | { ok: false; short: Shortfall[] } | { ok: false; stale: true }

/** A decision, made inside the guard at `now` (the time the freshness of its readings is judged at). */
export type Decide = (active: readonly Lease[], now: number) => Decided

/** The `why` of a step that found a reading too old at decision time: the caller resamples outside the guard. */
export const STALE_READING = 'waiting for a reading'

/** The lease's descriptive fields; the step fills in its id, token, times and the grant. */
export type LeaseInfo = Pick<Lease, 'sessionId' | 'agentId' | 'agentName' | 'hardware' | 'reason' | 'class' | 'kind' | 'shared' | 'baselines'> & {
  minutes: number
  /** A reservation's length (ms from the commit); 0 for any other kind. */
  reserveMs: number
}

/**
 * One admission's serial step: who asks, by when the guard must be had, what the lease says, the 0.3 locks it bridges
 * (with the holder text 0.3 sessions read), and the dir of a lease it replaces in the same step.
 */
export type StepAsk = {
  who: Who; deadline: number; info: LeaseInfo; bridgeIds: readonly string[]; holders: string; replaces?: string
  /** Bridges this admission created outside the guard, before it: removed again (token-checked) if it is refused. */
  precreated: readonly BridgeRef[]
}

/** A 0.3 lock that refused a bridge: the resource and its holder (null when it could not be read). */
export type LockHeld = { id: string; holder: Owner | null }

/** What the serial step came to: a committed lease, a refusal with the active leases it saw, or 'busy' (no guard in time, an unreadable lease, a lost tenure). */
export type StepResult =
  | { ok: true; name: string; lease: Lease; active: LeaseEntry[]; bridges: BridgeRef[] }
  | { ok: false; kind: 'refused'; short: Shortfall[]; active: LeaseEntry[] }
  | { ok: false; kind: 'locked'; held: LockHeld[] }
  | { ok: false; kind: 'busy'; why: string }

const MINUTE_MS = 60_000

/** The lease record of a grant committed at `now`. */
export const leaseOf = (info: LeaseInfo, grant: Granted, now: number): Lease => ({
  v: 2, leaseId: newToken(now), token: newToken(now), sessionId: info.sessionId, agentId: info.agentId, agentName: info.agentName,
  hardware: info.hardware, reason: info.reason, class: info.class, amounts: grant.amounts, exclusive: grant.exclusive,
  ...(grant.jobs !== undefined ? { jobs: grant.jobs } : {}), kind: info.kind, reservedUntil: info.reserveMs > 0 ? now + info.reserveMs : 0,
  shared: info.shared, acquiredAt: now, expectedEndAt: now + info.minutes * MINUTE_MS, heartbeatAt: now,
  ...(grant.baselines ?? info.baselines ? { baselines: grant.baselines ?? info.baselines } : {}),
  ...(grant.priors ? { priors: grant.priors } : {}),
})

/** Bridges every lock of the lease inside the guard; on a refusal the bridges made here are removed again. */
async function bridgeAll(c: Ctx, $: EngineInterface, l: Layout, ask: StepAsk): Promise<{ ok: true; refs: BridgeRef[]; created: BridgeRef[] } | { ok: false; held: LockHeld[] }> {
  const refs: BridgeRef[] = []
  const created: BridgeRef[] = [...ask.precreated]
  for (const id of ask.bridgeIds) {
    const step = await ensureBridge(c, $, l, id, ask.holders, true)
    if (!step.ok) {
      await dropBridges($, l, created)
      return { ok: false, held: [{ id: step.id, holder: step.holder }] }
    }
    refs.push(step.ref)
    if (step.created && !created.some(r => r.id === step.ref.id)) created.push(step.ref)
  }
  return { ok: true, refs, created }
}

/** The rest of a step once the guard is held: scan, decide, bridge, commit, recheck. The guard is released by the caller. */
async function inTenure(c: Ctx, $: EngineInterface, v: V2, t: Tenure, ask: StepAsk, decide: Decide): Promise<StepResult> {
  const scan = await scanLeases(c, $, v, await $.clock.now(), true)
  if (scan.kind === 'failed') return { ok: false, kind: 'busy', why: 'the leases could not be listed' }
  if (scan.busy) return { ok: false, kind: 'busy', why: 'a lease record could not be read' }
  const others = scan.active.filter(e => e.name !== ask.replaces)
  // The bridges of leases that ended (released, expired, owner gone) go here, under the guard; this admission's stay.
  const needed = new Set([...scan.active.flatMap(e => bridgeIdsFor(Object.keys(e.lease.amounts))), ...ask.bridgeIds].map(safeId))
  for (const id of await sweepBridges($, v.base, needed, () => guardIsOurs($, v, t))) c.s.bridgeTokens.delete(id)
  const decided = decide(others.map(e => e.lease), await $.clock.now())
  if (!decided.ok) {
    if ('stale' in decided) return { ok: false, kind: 'busy', why: STALE_READING }
    await dropBridges($, v.base, ask.precreated)
    return { ok: false, kind: 'refused', short: decided.short, active: scan.active }
  }
  const bridged = await bridgeAll(c, $, v.base, ask)
  if (!bridged.ok) return { ok: false, kind: 'locked', held: bridged.held }
  const now = await $.clock.now()
  const lease = leaseOf(ask.info, decided.grant, now)
  const name = await commitLease($, v, leaseDirName(ask.who, now), lease, async () => (await $.clock.now()) - t.takenAt < GUARD_MAX_MS)
  if (!name) {
    await dropBridges($, v.base, bridged.created)
    return { ok: false, kind: 'busy', why: 'the lease could not be committed in time' }
  }
  if (!(await guardIsOurs($, v, t))) {
    // Another admitter took the guard over while this one was deciding: withdraw before the command runs. Bridges stay
    // (no longer inside the guard): they are adopted by the next admission or go stale for 0.3 sessions.
    await removeLeaseDir($, v, name, 'withdrawn')
    return { ok: false, kind: 'busy', why: 'the ledger guard was lost' }
  }
  if (!(await verifyBridges($, v.base, bridged.refs, ask.holders))) {
    await removeLeaseDir($, v, name, 'withdrawn')
    await dropBridges($, v.base, bridged.created)
    return { ok: false, kind: 'locked', held: [] }
  }
  if (ask.replaces) await removeLeaseDir($, v, ask.replaces, 'replaced')
  return { ok: true, name, lease, active: others, bridges: bridged.refs }
}

/**
 * A peek's step: the leases as they stand (nothing reclaimed, no guard, no bridge) put to the same `decide`. A grant is
 * answered with the lease that would be committed, which has no name: nothing is written. Never throws.
 */
export async function lookStep(c: Ctx, $: EngineInterface, v: V2, ask: Pick<StepAsk, 'info' | 'replaces'>, decide: Decide): Promise<StepResult> {
  const scan = await scanLeases(c, $, v, await $.clock.now(), false)
  if (scan.kind === 'failed') return { ok: false, kind: 'busy', why: 'the leases could not be listed' }
  if (scan.busy) return { ok: false, kind: 'busy', why: 'a lease record could not be read' }
  const others = scan.active.filter(e => e.name !== ask.replaces)
  const now = await $.clock.now()
  const decided = decide(others.map(e => e.lease), now)
  if (decided.ok) return { ok: true, name: '', lease: leaseOf(ask.info, decided.grant, now), active: others, bridges: [] }
  if ('stale' in decided) return { ok: false, kind: 'busy', why: STALE_READING }
  return { ok: false, kind: 'refused', short: decided.short, active: scan.active }
}

/**
 * Runs one admission's serial step: takes the guard by `ask.deadline`, scans the leases (reclaiming dead ones), asks
 * `decide` (pure, given the time of the decision) with every active lease but the one `ask.replaces`, commits the grant as a new lease, and confirms the
 * guard is still this tenure's (else the lease is withdrawn). Releases the guard. Never throws.
 */
export async function admitStep(c: Ctx, $: EngineInterface, v: V2, ask: StepAsk, decide: Decide): Promise<StepResult> {
  const t = await takeGuard(c, $, v, ask.deadline)
  if (!t) return { ok: false, kind: 'busy', why: 'the ledger guard could not be had in time' }
  try {
    const step = await inTenure(c, $, v, t, ask, decide)
    // Bridges this admission made before the guard go again on every exit that grants nothing, inside the guard.
    if (step.ok === false && step.kind === 'busy' && (await guardIsOurs($, v, t))) await dropBridges($, v.base, ask.precreated)
    return step
  } catch {
    if (await guardIsOurs($, v, t)) await dropBridges($, v.base, ask.precreated)
    return { ok: false, kind: 'busy', why: 'the ledger step failed' }
  } finally {
    await releaseGuard($, v, t)
  }
}
