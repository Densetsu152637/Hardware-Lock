import type { EngineInterface } from 'claude-code'

import { RENAME_RETRY_MS, RENAME_TRIES, STALE_MS, TOMB_SWEEP_MS, mkdirArgv, moveArgv, ownerKeyOf, removeDirArgv, removeFileArgv, safeId } from './logic'
import type { Who } from './logic'
import { parseLease } from './records'
import type { Lease } from './records'
import { exists, listDir, mtimeOf, pause, presence, rand, readText, retry, run } from './io'
import { sweepTombs } from './lockfs'
import { canJudge } from './judge'
import { kindOfId } from './demand'
import { scanExternal } from './external'
import type { V2 } from './ledgerguard'
import type { Ctx } from './state'

// Leases on disk: built in `v2/tmp/<unique>` and committed whole by renaming the directory to a fresh name under
// `v2/leases`, read with settled retries, reclaimed by renaming to a tombstone, refreshed by renaming a new record into
// the directory (which fails once the lease is gone, so a heartbeat never resurrects it).

const JSON_INDENT = 2
/** Beside a tool lease's record: when a command last started inside it. The record's own schema is closed (docs/lease-contract.md). */
const USED_FILE = 'used.json'
/** Temp entries of `v2/tmp` end in -<ms>-<rand> (a directory) or -<ms>-<rand>.json (a heartbeat record). */
const TMP_ENTRY = /-(\d{12,})-[a-z0-9]+(?:\.json)?$/
/** At most this many leftovers of `v2/tmp` are deleted per sweep. */
const TMP_SWEEP_BATCH = 5

/** A lease directory's name: its owner, the time and a random part, so a name is never reused. */
export const leaseDirName = (who: Who, now: number): string => `${safeId(ownerKeyOf(who))}-${now}-${rand()}`

/** What reading a lease record found: the lease, nothing (the directory holds no record), or one that cannot be read now. */
export type LeaseRead = { kind: 'lease'; lease: Lease } | { kind: 'absent' } | { kind: 'unreadable' }

async function readLeaseAt($: EngineInterface, path: string): Promise<LeaseRead> {
  const text = await readText($, path)
  if (text === null) return (await presence($, path)) === false ? { kind: 'absent' } : { kind: 'unreadable' }
  const lease = parseLease(text)
  return lease ? { kind: 'lease', lease } : { kind: 'unreadable' }
}

/** Reads a lease record, again while it is unreadable (a replace in flight, a scanner), up to RENAME_TRIES reads. Never throws. */
export async function readLeaseSettled($: EngineInterface, path: string): Promise<LeaseRead> {
  let read = await readLeaseAt($, path)
  for (let i = 1; i < RENAME_TRIES && read.kind === 'unreadable'; i++) {
    await pause($, RENAME_RETRY_MS)
    read = await readLeaseAt($, path)
  }
  return read
}

/** Whether commands can run inside `lease` and hold a disk by it: what `used.json` is kept for. */
const isUsedByCommands = (lease: Lease): boolean => lease.kind === 'tool' && Object.keys(lease.amounts).some(id => kindOfId(id) === 'disk')

/**
 * `lease` with the time a command last started inside it, from `used.json` in its directory; as it is when none did (or
 * its session is older than 0.4.10). A note that is there but cannot be read counts as written now, the strict side.
 */
async function withLastUse($: EngineInterface, dir: string, lease: Lease, now: number): Promise<Lease> {
  if (!isUsedByCommands(lease)) return lease
  const path = `${dir}/${USED_FILE}`
  if ((await presence($, path)) === false) return lease
  const at = /^\{"usedAt":(\d{1,15})\}$/.exec(((await readText($, path)) ?? '').trim())
  return { ...lease, usedAt: at ? Number(at[1]) : now }
}

/** A unique tombstone path in `v2/` for a lease moved away for `why`. */
const tombOf = (v: V2, why: string, now: number): string => `${v.root}/stale-${why}-${now}-${rand()}`

/** Moves the lease directory `name` to a tombstone and deletes it. True when it is gone. Never throws. */
export async function removeLeaseDir($: EngineInterface, v: V2, name: string, why: string): Promise<boolean> {
  const dir = `${v.leases}/${name}`
  const tomb = tombOf(v, why, await $.clock.now())
  if (await retry($, moveArgv(dir, tomb, v.isWindows), async () => !(await exists($, dir)))) {
    await run($, removeDirArgv(tomb, v.isWindows))
    return true
  }
  return !(await exists($, dir))
}

/**
 * Commits a lease: its record is written into a fresh `v2/tmp/<unique>` directory, `stillOn` is asked (false aborts and
 * removes it), and the directory is renamed to the fresh `v2/leases/<name>` (a fresh name never nests). Returns the
 * committed directory name, or null when it was aborted or the rename failed. Never throws.
 */
export async function commitLease($: EngineInterface, v: V2, name: string, lease: Lease, stillOn: () => Promise<boolean>): Promise<string | null> {
  const tmp = `${v.tmp}/${name}`
  try { await $.fs.write(`${tmp}/lease.json`, JSON.stringify(lease, null, JSON_INDENT)) } catch { return null }
  if (!(await exists($, v.leases))) await run($, mkdirArgv(v.leases, v.isWindows))
  if (!(await stillOn())) { await run($, removeDirArgv(tmp, v.isWindows)); return null }
  if (await run($, moveArgv(tmp, `${v.leases}/${name}`, v.isWindows))) return name
  await run($, removeDirArgv(tmp, v.isWindows))
  return null
}

/** One lease directory as a scan found it. */
export type LeaseEntry = { name: string; lease: Lease }

/** What a scan of the leases found: the active ones, and whether one could not be judged now ('busy'); or that they could not be listed. */
export type LeaseScan = { kind: 'read'; active: LeaseEntry[]; busy: boolean } | { kind: 'failed' }

/** Whether a lease's heartbeat is more than STALE_MS from now (too old, or ahead of the clock). */
export const isStaleLease = (lease: Lease, now: number): boolean => Math.abs(now - lease.heartbeatAt) > STALE_MS

/** What becomes of one listed lease directory: kept as active, reclaimed, holding up the scan (unreadable and young), or gone meanwhile. */
type Verdict = { kind: 'active'; lease: Lease } | { kind: 'reclaim' } | { kind: 'busy' } | { kind: 'gone' }

/**
 * Judges one lease directory. A stale lease is reclaimed (unless this session may not judge staleness now, after a
 * sleep). A directory whose record reads as absent cannot be legitimate (leases are committed whole) and is reclaimed at
 * once. One that stays unreadable holds the scan up while it is younger than STALE_MS, and is reclaimed after.
 */
async function judgeEntry(c: Ctx, $: EngineInterface, v: V2, name: string, now: number): Promise<Verdict> {
  const read = await readLeaseSettled($, `${v.leases}/${name}/lease.json`)
  switch (read.kind) {
    case 'lease': return isStaleLease(read.lease, now) && canJudge(c, now) ? { kind: 'reclaim' } : { kind: 'active', lease: read.lease }
    case 'absent': return (await exists($, `${v.leases}/${name}`)) ? { kind: 'reclaim' } : { kind: 'gone' }
    case 'unreadable': {
      const mtime = await mtimeOf($, `${v.leases}/${name}`)
      return mtime !== undefined && now - mtime > STALE_MS && canJudge(c, now) ? { kind: 'reclaim' } : { kind: 'busy' }
    }
  }
}

/**
 * Lists the leases and reads each record with settled retries; `reclaim` true moves away the stale and the record-less
 * ones (inside the guard only). The external holders whose process runs count as leases too (see external.ts). Never throws.
 */
export async function scanLeases(c: Ctx, $: EngineInterface, v: V2, now: number, reclaim: boolean): Promise<LeaseScan> {
  const own = await scanLeaseDirs(c, $, v, now, reclaim)
  if (own.kind === 'failed') return own
  return { ...own, active: [...own.active, ...(await scanExternal(c, $, v, now, reclaim))] }
}

async function scanLeaseDirs(c: Ctx, $: EngineInterface, v: V2, now: number, reclaim: boolean): Promise<LeaseScan> {
  const listed = await listDir($, v.leases)
  if (!listed) return (await presence($, v.leases)) === false ? { kind: 'read', active: [], busy: false } : { kind: 'failed' }
  const names = listed.filter(e => e.kind === 'dir').map(e => e.name).sort()
  const active: LeaseEntry[] = []
  let busy = false
  for (const name of names) {
    const verdict = await judgeEntry(c, $, v, name, now)
    if (verdict.kind === 'active') active.push({ name, lease: await withLastUse($, `${v.leases}/${name}`, verdict.lease, now) })
    else if (verdict.kind === 'busy') busy = true
    else if (verdict.kind === 'reclaim' && reclaim) await removeLeaseDir($, v, name, 'lease')
  }
  return { kind: 'read', active, busy }
}

/** What a heartbeat of a lease found: refreshed, lost (its directory is gone: reclaimed or broken), or not done now. */
export type BeatOutcome = 'kept' | 'lost' | 'failed'

/**
 * Rewrites a lease's record with `lease` (a fresh heartbeat): a temp file renamed onto `lease.json`, which fails once the
 * directory is gone, so a reclaimed lease is never resurrected. Never throws.
 */
export async function writeLeaseRecord($: EngineInterface, v: V2, name: string, lease: Lease): Promise<BeatOutcome> {
  const { usedAt: _inMemoryOnly, ...record } = lease
  return placeInLease($, v, name, 'lease.json', JSON.stringify(record, null, JSON_INDENT))
}

/** Notes that a command that needs `ids` starts now inside tool lease `lease`, so that its disk share counts in full again (diskuse.ts). Never throws. */
export async function noteLeaseUse($: EngineInterface, v: V2, name: string, lease: Lease, ids: readonly string[]): Promise<void> {
  if (isUsedByCommands(lease) && ids.some(id => kindOfId(id) === 'disk')) await placeInLease($, v, name, USED_FILE, `{"usedAt":${await $.clock.now()}}`)
}

/** Puts `text` into a lease's directory as `file`: a temp file renamed there, which fails once the directory is gone. Never throws. */
async function placeInLease($: EngineInterface, v: V2, name: string, file: string, text: string): Promise<BeatOutcome> {
  const dir = `${v.leases}/${name}`
  const tmp = `${v.tmp}/beat-${name}-${await $.clock.now()}-${rand()}.json`
  try { await $.fs.write(tmp, text) } catch { return 'failed' }
  if (await retry($, moveArgv(tmp, `${dir}/${file}`, v.isWindows, true), async () => !(await exists($, dir)))) return 'kept'
  await run($, removeFileArgv(tmp, v.isWindows))
  return (await exists($, dir)) ? 'failed' : 'lost'
}

/** Deletes leftovers in `v2/`: tombstones, guard temp files, and `v2/tmp` entries older than TOMB_SWEEP_MS, a few per call. Never throws. */
export async function sweepV2($: EngineInterface, v: V2, now: number): Promise<void> {
  await sweepTombs($, { ...v.base, root: v.root }, now)
  const entries = await listDir($, v.tmp)
  if (!entries) return
  const old = entries.filter(e => {
    const at = TMP_ENTRY.exec(e.name)
    return at !== null && now - Number(at[1]) >= TOMB_SWEEP_MS
  })
  for (const e of old.slice(0, TMP_SWEEP_BATCH)) {
    const path = `${v.tmp}/${e.name}`
    await run($, e.kind === 'dir' ? removeDirArgv(path, v.isWindows) : removeFileArgv(path, v.isWindows))
  }
}
