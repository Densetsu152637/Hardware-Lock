import type { EngineInterface } from 'claude-code'

import { STALE_MS, isStale, mkdirArgv, moveArgv, removeDirArgv } from './logic'
import type { Layout } from './logic'
import type { Owner } from './records'
import { exists, listDir, mtimeOf, rand, run } from './io'
import { freeOwnLock, moveLock, placeOwner, readOwnerSettled, resLayout, snapshot } from './lockfs'
import { canJudge } from './judge'
import { newToken } from './ledgerguard'
import type { Ctx } from './state'

// Bridges: while lease mode holds a resource, its 0.3 lock directory `locks/<id>` holds a bridge record, so 0.3 sessions
// see it held and lease mode sees their locks. Bridges are create-only: lease mode never writes into a directory whose
// record is not a young bridge of its own kind. docs/semaphores.md section 7, step 7 and the heartbeat.

/** The session id of every bridge record. */
export const BRIDGE_SESSION = 'hardware-lock-v2'
/** The label 0.3 sessions read on a bridge. */
export const BRIDGE_HARDWARE = 'shared leases (0.4)'
/** A bridge younger than this is adopted in place; 0.3 never judges it stale, so no 0.3 takeover can race the write. */
export const BRIDGE_YOUNG_MS = STALE_MS / 2
/**
 * An aging bridge is renamed and made afresh only while it is younger than STALE_MS by this margin: closer to STALE_MS
 * a 0.3 session may judge it stale and take it between the check and the rename, so lease mode takes the 0.3 path instead.
 */
export const RENEW_MARGIN_MS = 30_000
/** The age below which an aging bridge may still be renewed in place. */
const RENEW_BEFORE_MS = STALE_MS - RENEW_MARGIN_MS
const MINUTE_MS = 60_000

/** One bridge as this session knows it: the resource and the token it last saw on its record. */
export type BridgeRef = { id: string; token: string }

/** Whether `o` is a bridge record. */
export const isBridge = (o: Owner | null | undefined): o is Owner => o?.sessionId === BRIDGE_SESSION

/** The bridge record for `id` at `now`, naming its holders for 0.3 sessions. */
export const bridgeRecord = (token: string, holders: string, now: number): Owner => ({
  sessionId: BRIDGE_SESSION, agentId: '', hardware: BRIDGE_HARDWARE, reason: holders ? `held by ${holders}` : 'shared leases',
  acquiredAt: now, expectedEndAt: now + 30 * MINUTE_MS, heartbeatAt: now, token, shared: false,
})

/** The resources whose 0.3 locks a lease of `ids` needs: GPU 0's compute and memory go together, as 0.3 locks both. */
export const bridgeIdsFor = (ids: readonly string[]): string[] => {
  const gpu0 = ids.includes('gpu') || ids.includes('vram')
  return [...new Set([...ids, ...(gpu0 ? ['gpu', 'vram'] : [])])].sort()
}

/** What making sure of one bridge came to: it stands (with its token, and whether this call created it), or a 0.3 holder refuses it. */
export type BridgeStep = { ok: true; ref: BridgeRef; created: boolean } | { ok: false; id: string; holder: Owner | null }

/** Creates the bridge of an absent lock: `mkdir`, then a record with a new token read back. Null when it lost the race. */
async function createBridge($: EngineInterface, rl: Layout, id: string, holders: string, now: number): Promise<BridgeRef | null> {
  if (!rl.isWindows) await run($, ['mkdir', '-p', rl.locks])
  if (!(await run($, mkdirArgv(rl.lock, rl.isWindows)))) return null
  const token = newToken(now)
  if (!(await placeOwner($, rl, bridgeRecord(token, holders, now)))) return null
  const back = await readOwnerSettled($, rl.owner)
  return back.kind === 'owner' && back.owner.token === token ? { id, token } : null
}

/** Moves a lock directory to a fresh tombstone and deletes it. True when it moved. */
async function tombstone($: EngineInterface, rl: Layout, why: string, now: number): Promise<boolean> {
  const tomb = `${rl.root}/stale-${why}-${now}-${rand()}`
  if (!(await moveLock($, rl, tomb, 'once'))) return false
  await run($, removeDirArgv(tomb, rl.isWindows))
  return true
}

/**
 * Takes a stale lock over with the 0.3 protocol: renamed to a tombstone and examined there; one that turns out live is
 * put back (as 0.3 does), else deleted. True when the lock is gone and `mkdir` may arbitrate.
 */
async function takeOverStale($: EngineInterface, rl: Layout, now: number): Promise<boolean> {
  const tomb = `${rl.root}/stale-bridge-${now}-${rand()}`
  if (!(await moveLock($, rl, tomb, 'once'))) return !(await exists($, rl.lock))
  const read = await readOwnerSettled($, `${tomb}/owner.json`)
  const owner = read.kind === 'owner' ? read.owner : null
  if (!isStale(owner, await mtimeOf($, tomb), await $.clock.now())) {
    if (!(await exists($, rl.lock))) await run($, moveArgv(tomb, rl.lock, rl.isWindows))
    return false
  }
  await run($, removeDirArgv(tomb, rl.isWindows))
  return true
}

/** Adopts a young bridge in place: a fresh heartbeat, its token kept, read back. */
async function adopt($: EngineInterface, rl: Layout, id: string, o: Owner, holders: string, now: number): Promise<BridgeRef | null> {
  if (!(await placeOwner($, rl, { ...bridgeRecord(o.token, holders, now), acquiredAt: o.acquiredAt }))) return null
  const back = await readOwnerSettled($, rl.owner)
  return back.kind === 'owner' && back.owner.token === o.token ? { id, token: o.token } : null
}

/** The age of a record at `now`. */
const ageOf = (o: Owner, now: number): number => now - o.heartbeatAt

/**
 * Makes sure the bridge of `id` stands, inside the guard (`inGuard` false: only an absent lock is bridged, the pre-step
 * outside the guard). Absent: created. A young bridge: adopted. An aging bridge (inside the guard): renamed away and made
 * fresh; a failed `mkdir` means a 0.3 session got in. A stale bridge or 0.3 lock: taken over with the 0.3 protocol. A
 * live 0.3 lock: refused with its holder. Never throws.
 */
export async function ensureBridge(c: Ctx, $: EngineInterface, l: Layout, id: string, holders: string, inGuard: boolean): Promise<BridgeStep> {
  const rl = resLayout(l, id)
  for (let round = 0; round < 2; round++) {
    const now = await $.clock.now()
    const snap = await snapshot($, rl)
    if (!snap.exists) {
      const made = await createBridge($, rl, id, holders, now)
      if (made) return { ok: true, ref: made, created: true }
      continue
    }
    const o = snap.owner
    if (!inGuard) return { ok: false, id, holder: o }
    if (isBridge(o) && ageOf(o, now) < BRIDGE_YOUNG_MS) {
      const kept = await adopt($, rl, id, o, holders, now)
      if (kept) return { ok: true, ref: kept, created: false }
      continue
    }
    if (isBridge(o) && ageOf(o, now) < RENEW_BEFORE_MS) {
      if (!(await tombstone($, rl, 'bridge', now))) continue
      const made = await createBridge($, rl, id, holders, now)
      return made ? { ok: true, ref: made, created: true } : { ok: false, id, holder: (await snapshot($, rl)).owner }
    }
    const stale = canJudge(c, now) && isStale(o, snap.mtime, now)
    if (!stale) return { ok: false, id, holder: o }
    if (!(await takeOverStale($, rl, now))) return { ok: false, id, holder: o }
  }
  return { ok: false, id, holder: null }
}

/** Removes bridges this admission created, token-checked: used on refusal or withdrawal, so the step stays all or none. Never throws. */
export async function dropBridges($: EngineInterface, l: Layout, refs: readonly BridgeRef[]): Promise<void> {
  for (const r of refs) await freeOwnLock($, l, r.id, r.token)
}

/**
 * The post-commit check of a lease's bridges: an absent one is made again; true when every one is a bridge record,
 * false when any is anything else (a 0.3 session got in: the lease is withdrawn). Never throws.
 */
export async function verifyBridges($: EngineInterface, l: Layout, refs: readonly BridgeRef[], holders: string): Promise<boolean> {
  for (const r of refs) {
    const rl = resLayout(l, r.id)
    const read = await readOwnerSettled($, rl.owner)
    if (read.kind === 'owner' && isBridge(read.owner)) continue
    if (read.kind === 'absent' && !(await exists($, rl.lock)) && (await createBridge($, rl, r.id, holders, await $.clock.now()))) continue
    return false
  }
  return true
}

/**
 * What a heartbeat found on one bridge: refreshed (or nothing to do now), due for renewal under the guard (aging or
 * absent), due to be restored under the guard as at admission (too close to or past STALE_MS), or taken by a 0.3 owner.
 */
export type BridgeBeat = { kind: 'kept'; ref: BridgeRef } | { kind: 'renew'; id: string; token: string } | { kind: 'restore'; id: string } | { kind: 'taken'; id: string; holder: Owner }

/**
 * The heartbeat of one bridge this session holds a lease on. A bridge under BRIDGE_YOUNG_MS old is refreshed (its token
 * kept, read back). An aging one with the token this session last saw, or an absent one, is due for renewal under the
 * guard. One within RENEW_MARGIN_MS of STALE_MS or past it is restored under the guard with the admission's create-only
 * rules (the 0.3 protocol once it is stale), never renamed in place. A 0.3 owner is reported. Never throws.
 */
export async function beatBridge($: EngineInterface, l: Layout, id: string, lastToken: string, holders: string): Promise<BridgeBeat> {
  const rl = resLayout(l, id)
  const now = await $.clock.now()
  const read = await readOwnerSettled($, rl.owner)
  if (read.kind === 'absent') return (await exists($, rl.lock)) ? { kind: 'kept', ref: { id, token: lastToken } } : { kind: 'renew', id, token: '' }
  if (read.kind === 'unreadable') return { kind: 'kept', ref: { id, token: lastToken } }
  if (!isBridge(read.owner)) return { kind: 'taken', id, holder: read.owner }
  const o = read.owner
  const age = ageOf(o, now)
  if (age < BRIDGE_YOUNG_MS) {
    const kept = await adopt($, rl, id, o, holders, now)
    return kept ? { kind: 'kept', ref: kept } : { kind: 'kept', ref: { id, token: o.token } }
  }
  if (age >= RENEW_BEFORE_MS) return { kind: 'restore', id }
  return o.token === lastToken || lastToken === '' ? { kind: 'renew', id, token: o.token } : { kind: 'kept', ref: { id, token: o.token } }
}

/**
 * Renews an aging (or absent) bridge inside the guard: its token and age are checked again, it is renamed to a
 * tombstone and a fresh one made with a new token. Null when it is no longer this bridge to renew or a 0.3 session got
 * in. Never throws.
 */
export async function renewBridge($: EngineInterface, l: Layout, id: string, token: string, holders: string): Promise<BridgeRef | null> {
  const rl = resLayout(l, id)
  const now = await $.clock.now()
  const read = await readOwnerSettled($, rl.owner)
  if (read.kind === 'absent' && !(await exists($, rl.lock))) return createBridge($, rl, id, holders, now)
  if (read.kind !== 'owner' || !isBridge(read.owner) || ageOf(read.owner, now) >= RENEW_BEFORE_MS || (token !== '' && read.owner.token !== token)) return null
  if (ageOf(read.owner, now) < BRIDGE_YOUNG_MS) return { id, token: read.owner.token }
  if (!(await tombstone($, rl, 'bridge', now))) return null
  return createBridge($, rl, id, holders, now)
}

/** Removes the bridge of `id` if it is still a bridge record (its own token checked). Call only inside the guard, with no active lease on `id`. Never throws. */
export async function removeBridge($: EngineInterface, l: Layout, id: string): Promise<boolean> {
  const read = await readOwnerSettled($, resLayout(l, id).owner)
  if (read.kind !== 'owner' || !isBridge(read.owner)) return false
  return freeOwnLock($, l, id, read.owner.token)
}

/**
 * Removes every bridge in `locks/` that no active lease relies on: the last lease on its resource ended (released,
 * expired, or its owner gone) and the bridge stayed. Call only inside the guard, after a full scan of the leases;
 * `stillOurs` is asked before each removal, and each removal checks the bridge's own token. The ids removed. Never throws.
 */
export async function sweepBridges($: EngineInterface, l: Layout, needed: ReadonlySet<string>, stillOurs: () => Promise<boolean>): Promise<string[]> {
  const listed = await listDir($, l.locks)
  const ids = (listed ?? []).filter(e => e.kind === 'dir' && !needed.has(e.name)).map(e => e.name).sort()
  const removed: string[] = []
  for (const id of ids) {
    if (!(await stillOurs())) break
    if (await removeBridge($, l, id)) removed.push(id)
  }
  return removed
}
