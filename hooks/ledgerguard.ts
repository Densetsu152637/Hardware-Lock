import type { EngineInterface } from 'claude-code'

import { mkdirArgv, removeDirArgv } from './logic'
import type { Layout } from './logic'
import type { Owner } from './records'
import { exists, mtimeOf, pause, rand, run } from './io'
import { moveLock, placeOwner, readOwnerSettled, releaseLock } from './lockfs'
import type { Ctx } from './state'

// Lease mode's ledger guard: one machine-wide serial section (`v2/guard`), held only while one admission is decided. A
// guard whose holder stopped is taken over after GUARD_STALE_MS by renaming it to a tombstone that is deleted, never put
// back; a holder that lost it finds out at its post-commit check and withdraws.

/** A guard whose record is older than this (or whose token this process has seen unchanged this long) is stale. */
export const GUARD_STALE_MS = 10_000
/** Everything a guard holder does up to its commit must finish within this, else it aborts. */
export const GUARD_MAX_MS = 5_000
/** How often a waiting admitter looks at the guard again. */
const GUARD_POLL_MS = 100
/** The session id a guard record names: the record is a guard's, not a lock holder's. */
const GUARD_SESSION = 'hardware-lock-guard'
const TOKEN_RADIX = 36

/** The folders and files of lease mode, all under `<root>/v2`. */
export type V2 = {
  /** The 0.3 layout it lives under. */
  base: Layout
  root: string
  guard: string
  tmp: string
  leases: string
  /** Holder records of programs that are not Claude sessions (see external.ts). */
  external: string
  samples: string
  profiles: string
  isWindows: boolean
}

/** The lease-mode folders under a lock root. */
export const v2Of = (l: Layout): V2 => {
  const root = `${l.root}/v2`
  return { base: l, root, guard: `${root}/guard`, tmp: `${root}/tmp`, leases: `${root}/leases`, external: `${root}/external`, samples: `${root}/samples.json`, profiles: `${root}/profiles.json`, isWindows: l.isWindows }
}

/** The guard as a lock layout: its directory and record, with temp files and tombstones in `v2/`. */
export const guardLayout = (v: V2): Layout => ({ ...v.base, root: v.root, lock: v.guard, owner: `${v.guard}/owner.json` })

/** One tenure of the guard: its token and when it was taken. */
export type Tenure = { token: string; takenAt: number }

/** A fresh random token, led by the time. */
export const newToken = (now: number): string => `${now.toString(TOKEN_RADIX)}-${rand()}${rand()}`

/** Whether the guard as seen is stale: its record (or, with none, its directory) is older than GUARD_STALE_MS, or this process has seen it unchanged that long. */
function judgeGuard(c: Ctx, owner: Owner | null, mtime: number | undefined, now: number): boolean {
  const key = owner ? `t:${owner.token}` : `m:${mtime ?? 'none'}`
  if (c.s.guardSeen?.key !== key) c.s.guardSeen = { key, firstSeen: now }
  if (now - c.s.guardSeen.firstSeen >= GUARD_STALE_MS) return true
  if (owner) return Math.abs(now - owner.heartbeatAt) > GUARD_STALE_MS
  return mtime !== undefined && now - mtime > GUARD_STALE_MS
}

/** The directory was just made: places a record with a fresh token and reads it back. The tenure, or null when it was lost. */
async function claimMade($: EngineInterface, gl: Layout, now: number): Promise<Tenure | null> {
  const token = newToken(now)
  const owner: Owner = { sessionId: GUARD_SESSION, hardware: 'ledger guard', reason: 'one admission', acquiredAt: now, expectedEndAt: now + GUARD_STALE_MS, heartbeatAt: now, token, agentId: '', shared: false }
  if (!(await placeOwner($, gl, owner))) {
    // The record could not go in: an empty directory of ours would block everyone for GUARD_STALE_MS. Move it away.
    if (await exists($, gl.lock)) await releaseLock($, gl)
    return null
  }
  const back = await readOwnerSettled($, gl.owner)
  return back.kind === 'owner' && back.owner.token === token ? { token, takenAt: now } : null
}

/** Moves a stale guard to a tombstone and deletes it: no put-back. */
async function takeOver($: EngineInterface, v: V2, gl: Layout, now: number): Promise<void> {
  const tomb = `${v.root}/stale-guard-${now}-${rand()}`
  if (await moveLock($, gl, tomb, 'once')) await run($, removeDirArgv(tomb, v.isWindows))
}

/**
 * Takes the ledger guard by `deadline` (epoch ms): an exclusive `mkdir`, a record with a fresh token read back. A stale
 * guard is taken over (renamed to a tombstone and deleted, never put back). Returns the tenure, or null when it could
 * not be had in time. Never throws.
 */
export async function takeGuard(c: Ctx, $: EngineInterface, v: V2, deadline: number): Promise<Tenure | null> {
  const gl = guardLayout(v)
  for (let now = await $.clock.now(); now < deadline; now = await $.clock.now()) {
    if (!v.isWindows) await run($, ['mkdir', '-p', v.root])
    if (await run($, mkdirArgv(v.guard, v.isWindows))) {
      const got = await claimMade($, gl, now)
      if (got) { c.s.guardSeen = null; return got }
      continue
    }
    const read = await readOwnerSettled($, gl.owner)
    const owner = read.kind === 'owner' ? read.owner : null
    const mtime = await mtimeOf($, v.guard)
    if (read.kind === 'absent' && mtime === undefined) continue // released meanwhile: try again at once
    if (judgeGuard(c, owner, mtime, now)) { await takeOver($, v, gl, now); continue }
    await pause($, GUARD_POLL_MS)
  }
  return null
}

/** Whether the guard is still this tenure's: its record names our token. A missing or unreadable record counts as not ours. Never throws. */
export async function guardIsOurs($: EngineInterface, v: V2, t: Tenure): Promise<boolean> {
  const read = await readOwnerSettled($, guardLayout(v).owner)
  return read.kind === 'owner' && read.owner.token === t.token
}

/** Releases the guard if it is still this tenure's (token-checked); one taken over meanwhile is left to its new holder. Never throws. */
export async function releaseGuard($: EngineInterface, v: V2, t: Tenure): Promise<void> {
  if (await guardIsOurs($, v, t)) await releaseLock($, guardLayout(v))
}
