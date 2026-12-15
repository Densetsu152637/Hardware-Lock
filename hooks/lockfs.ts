import type { EngineInterface } from 'claude-code'

import { parseOwner } from './records'
import type { Owner } from './records'
import { RENAME_RETRY_MS, RENAME_TRIES, TOMB_SWEEP_MS, layoutOf, moveArgv, removeDirArgv, removeFileArgv, safeId } from './logic'
import type { Layout } from './logic'
import { exists, listDir, mtimeOf, pause, presence, rand, readText, retry, run } from './io'
import type { Ctx } from './state'

// The lock protocol on disk: where the locks live, reading and placing owner records, renaming a lock away.

/** At most this many leftovers are deleted per sweep. */
const SWEEP_BATCH = 5
/** Tombstones are directories named stale-*-<ms>-<rand>; owner temp files are owner-*-<ms>-<rand>.tmp. */
const TOMB_DIR = /^stale-.*-(\d{12,})-[a-z0-9]+$/
const OWNER_TMP = /^owner-.*-(\d{12,})-[a-z0-9]+\.tmp$/
const JSON_INDENT = 2

/** How a lock is renamed away: retried while a scanner holds it, or tried once (the session end's little time). */
export type Attempts = 'retry' | 'once'

/** How a lock is freed: renamed away and deleted, or renamed away once and the tombstone left for the next sweep. */
export type ReleaseMode = 'full' | 'quick'

/**
 * Where the locks live: under the `lockRoot` option, else `.claude/hardware-lock` in the home folder. Cached in the Ctx.
 * @throws when there is neither a home folder nor a lockRoot option
 */
export async function layout(c: Ctx, $: EngineInterface): Promise<Layout> {
  if (c.layoutCache) return c.layoutCache
  const home = ((await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) || '').trim()
  if (!home && !c.cfg.lockRoot) throw new Error('no home directory (USERPROFILE and HOME are unset) and no lockRoot option')
  c.layoutCache = layoutOf(home, c.cfg.lockRoot)
  return c.layoutCache
}

/** The layout of one resource's lock: the same folders, its own lock directory and owner record. */
export const resLayout = (l: Layout, id: string): Layout => ({ ...l, lock: `${l.locks}/${safeId(id)}`, owner: `${l.locks}/${safeId(id)}/owner.json` })

/** A unique tombstone path for a lock `key`'s owner moves away at `now`. */
export const tombPath = (l: Layout, key: string, now: number): string => `${l.root}/stale-${safeId(key)}-${now}-${rand()}`

/** Renames the lock directory to `tomb`, retrying a transient failure unless `attempts` is 'once'; false when it is gone or could not be moved. Never throws. */
export function moveLock($: EngineInterface, l: Layout, tomb: string, attempts: Attempts = 'retry'): Promise<boolean> {
  return attempts === 'retry'
    ? retry($, moveArgv(l.lock, tomb, l.isWindows), async () => !(await exists($, l.lock)))
    : run($, moveArgv(l.lock, tomb, l.isWindows))
}

/** What reading an owner record found: the record, none, or one that could not be read or parsed (a rename in flight, a scanner). */
export type OwnerRead = { kind: 'owner'; owner: Owner } | { kind: 'absent' } | { kind: 'unreadable' }

async function readOwnerAt($: EngineInterface, path: string): Promise<OwnerRead> {
  const text = await readText($, path)
  if (text === null) return (await presence($, path)) === false ? { kind: 'absent' } : { kind: 'unreadable' }
  const owner = parseOwner(text)
  return owner ? { kind: 'owner', owner } : { kind: 'unreadable' }
}

/** Reads an owner record, again while it is unreadable, up to RENAME_TRIES reads in all. Never throws. */
export async function readOwnerSettled($: EngineInterface, path: string): Promise<OwnerRead> {
  let read = await readOwnerAt($, path)
  for (let i = 1; i < RENAME_TRIES && read.kind === 'unreadable'; i++) {
    await pause($, RENAME_RETRY_MS)
    read = await readOwnerAt($, path)
  }
  return read
}

/** The owner a read found, or null when the record was absent or unreadable. */
export const ownerIn = (read: OwnerRead): Owner | null => (read.kind === 'owner' ? read.owner : null)

/** The owner record at `path`, or null when it is absent or unreadable (the two are not told apart). Never throws. */
export async function readOwner($: EngineInterface, path: string): Promise<Owner | null> {
  return ownerIn(await readOwnerAt($, path))
}

/** A lock as one look found it: whether its directory exists, its owner record (null when unreadable) and the directory's modification time. */
export type Snapshot = { exists: boolean; owner: Owner | null; mtime?: number }

/** Looks at one lock: its directory, owner record and modification time. Never throws. */
export async function snapshot($: EngineInterface, l: Layout): Promise<Snapshot> {
  if (!(await exists($, l.lock))) return { exists: false, owner: null }
  const owner = await readOwner($, l.owner)
  const mtime = await mtimeOf($, l.lock)
  return { exists: true, owner, mtime }
}

/**
 * Puts `owner` in `<lock>/owner.json` and returns whether it went in (never throws): written to a temporary file under
 * the root (outside the lock directory, so a write can never recreate a lock that was removed), then renamed in, which
 * fails when the directory is gone. `guard`, when given, is asked just before the rename; false abandons the write.
 */
export async function placeOwner($: EngineInterface, l: Layout, owner: Owner, guard?: () => Promise<boolean>): Promise<boolean> {
  const tmp = `${l.root}/owner-${safeId(owner.token)}-${await $.clock.now()}-${rand()}.tmp`
  try {
    await $.fs.write(tmp, JSON.stringify(owner, null, JSON_INDENT))
    if (guard && !(await guard())) { await run($, removeFileArgv(tmp, l.isWindows)); return false }
  } catch { return false }
  const ok = await retry($, moveArgv(tmp, l.owner, l.isWindows, true), async () => !(await exists($, l.lock)))
  if (!ok) await run($, removeFileArgv(tmp, l.isWindows))
  return ok
}

/** Deletes tombstones (`stale-*` directories) and owner temp files (`owner-*.tmp`) left behind, a few per call: whoever sees one old enough removes it. Never throws. */
export async function sweepTombs($: EngineInterface, l: Layout, now: number) {
  const entries = await listDir($, l.root)
  if (!entries) return
  const old = entries.filter(e => {
    const at = e.kind === 'dir' ? TOMB_DIR.exec(e.name) : e.kind === 'file' ? OWNER_TMP.exec(e.name) : null
    return at !== null && now - Number(at[1]) >= TOMB_SWEEP_MS
  })
  for (const e of old.slice(0, SWEEP_BATCH)) {
    const path = `${l.root}/${e.name}`
    await run($, e.kind === 'dir' ? removeDirArgv(path, l.isWindows) : removeFileArgv(path, l.isWindows))
  }
}

/**
 * Frees a lock by renaming it away at once (a half-deleted directory is never mistaken for a holder); in 'full' mode the
 * rename is retried and the tombstone deleted, in 'quick' mode it is tried once and left. Returns true when the lock is
 * gone. Never throws.
 */
export async function releaseLock($: EngineInterface, l: Layout, mode: ReleaseMode = 'full'): Promise<boolean> {
  const tomb = `${l.root}/stale-release-${await $.clock.now()}-${rand()}`
  if (await moveLock($, l, tomb, mode === 'full' ? 'retry' : 'once')) {
    if (mode === 'full') await run($, removeDirArgv(tomb, l.isWindows))
    return true
  }
  return !(await exists($, l.lock))
}

/**
 * Frees the lock of `id` if its record carries `token`. True when it is no longer ours (released, gone, or another's);
 * false when it could not be moved, or its record cannot be read: then it may still be ours, and is not reported freed.
 */
export async function freeOwnLock($: EngineInterface, l: Layout, id: string, token: string): Promise<boolean> {
  const rl = resLayout(l, id)
  const read = await readOwnerSettled($, rl.owner)
  switch (read.kind) {
    case 'owner': return read.owner.token === token ? releaseLock($, rl) : true
    case 'absent': return true
    case 'unreadable': return false
  }
}
