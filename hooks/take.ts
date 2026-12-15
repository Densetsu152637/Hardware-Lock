import type { EngineInterface } from 'claude-code'

import { unknownOwner } from './records'
import type { Owner } from './records'
import { isStale, mkdirArgv, moveArgv, ownerKeyOf, removeDirArgv } from './logic'
import type { Layout, Who } from './logic'
import { agentNameOf } from './agents'
import { exists, mtimeOf, rand, run } from './io'
import { moveLock, ownerIn, placeOwner, readOwner, readOwnerSettled, snapshot, tombPath } from './lockfs'
import type { Snapshot } from './lockfs'
import { holderOf, isMine, staleNow } from './judge'
import { MINUTE_MS } from './state'
import type { Ctx } from './state'

// Taking one resource's lock: exclusive mkdir, an owner record renamed in and read back, a stale lock moved away first.

/** A take that loses a race (the directory vanished or was cleared meanwhile) starts over, this many times in all. */
const TAKE_ROUNDS = 4
/** Tokens begin with the take time in this base. */
const TOKEN_RADIX = 36

/** What one take found: the lock, with the token of its record, or its holder (null when none could be named) and why it failed. */
export type Attempt = { acquired: true; token: string } | { acquired: false; holder: Owner | null; error?: string }

/** What a take writes in the owner record: a label and reason for people, the expected minutes, and whether subagents share it. */
export type TakeInfo = { hardware: string; reason: string; minutes: number; shared: boolean }

/** The lock to take: the layout of its own directory and record, and its resource id. */
export type Target = { l: Layout; id: string }

/** A step that lost a race: the take starts over. */
type Again = 'again'

/**
 * Our record was placed in a directory we made, but cannot be read back: the lock is most likely ours, and nobody would
 * ever release it. Move it away; a record found there that is someone else's live one is put back.
 */
async function abandonUnconfirmed($: EngineInterface, l: Layout, key: string, token: string, now: number): Promise<Attempt> {
  const tomb = tombPath(l, key, now)
  if (await moveLock($, l, tomb)) {
    const there = ownerIn(await readOwnerSettled($, `${tomb}/owner.json`))
    if (there && there.token !== token && !isStale(there, undefined, await $.clock.now())) {
      if (!(await exists($, l.lock))) await run($, moveArgv(tomb, l.lock, l.isWindows))
    } else {
      await run($, removeDirArgv(tomb, l.isWindows))
    }
  }
  return { acquired: false, holder: null, error: 'the lock record could not be read back' }
}

/** The directory was just made: places the owner record, with a fresh token, and reads it back. */
async function createOwned(c: Ctx, $: EngineInterface, l: Layout, who: Who, info: TakeInfo, now: number): Promise<Attempt | Again> {
  const key = ownerKeyOf(who)
  const token = `${now.toString(TOKEN_RADIX)}-${rand()}${rand()}`
  const owner: Owner = { sessionId: who.sessionId, agentId: who.agentId, hardware: info.hardware, reason: info.reason, acquiredAt: now, expectedEndAt: now + info.minutes * MINUTE_MS, heartbeatAt: now, token, shared: info.shared, agentName: await agentNameOf(c, $, who.agentId) }
  // No time to compare when this fails: the directory is then left alone below.
  const made = await mtimeOf($, l.lock)
  if (!(await placeOwner($, l, owner))) {
    // The directory vanished before the record went in (try again), or the record cannot be placed: do not leave our
    // own empty directory standing as a lock nobody holds. It is ours only if it is still the directory this mkdir
    // made (same modification time as right after it); one another session created since is left alone.
    const there = await readOwner($, l.owner)
    const nowMtime = await mtimeOf($, l.lock)
    if (nowMtime !== undefined && nowMtime === made && (!there || there.token === token)) await moveLock($, l, tombPath(l, key, now))
    return 'again'
  }
  const back = await readOwnerSettled($, l.owner)
  switch (back.kind) {
    case 'owner': return back.owner.token === token ? { acquired: true, token } : { acquired: false, holder: back.owner }
    case 'absent': return 'again' // removed since it was placed
    case 'unreadable': return abandonUnconfirmed($, l, key, token, now)
  }
}

/** Clears a stale lock: renamed to a tombstone and examined there; one that turns out live is put back and named. */
async function takeOverStale($: EngineInterface, l: Layout, key: string, snap: Snapshot, now: number): Promise<Attempt | Again> {
  const tomb = tombPath(l, key, now)
  if (!(await moveLock($, l, tomb))) {
    if (!(await exists($, l.lock))) return 'again' // someone else cleared it first
    return { acquired: false, holder: snap.owner ?? unknownOwner(snap.mtime, now) } // cannot move it now: queue, and try again later
  }
  const tombOwner = await readOwner($, `${tomb}/owner.json`)
  const tombMtime = await mtimeOf($, tomb)
  if (!isStale(tombOwner, tombMtime, await $.clock.now())) {
    // What was moved is not stale: the directory swapped under us and this is a live lock, or one still being made. Put it back.
    if (!(await exists($, l.lock))) await run($, moveArgv(tomb, l.lock, l.isWindows))
    return { acquired: false, holder: tombOwner ?? unknownOwner(tombMtime, now) }
  }
  await run($, removeDirArgv(tomb, l.isWindows))
  return 'again'
}

/**
 * Takes one resource's lock if it is free or stale. `mkdir` fails when the directory exists, which makes creation exclusive
 * across processes. The owner record, with a fresh token, is renamed in from outside the directory and read back: the lock
 * is this owner's only if the token read is its own. A stale lock is first renamed to a unique tombstone (only one
 * contender wins a rename) and examined there; a tombstone that turns out to be a live lock is put back. A lock this owner
 * holds already gets the new description and end time. Never throws.
 */
export async function tryAcquire(c: Ctx, $: EngineInterface, target: Target, who: Who, info: TakeInfo): Promise<Attempt> {
  const { l, id } = target
  const key = ownerKeyOf(who)
  for (let round = 0; round < TAKE_ROUNDS; round++) {
    const now = await $.clock.now()
    if (!l.isWindows) await run($, ['mkdir', '-p', l.locks])
    if (await run($, mkdirArgv(l.lock, l.isWindows))) {
      const made = await createOwned(c, $, l, who, info, now)
      if (made === 'again') continue
      return made
    }
    const snap = await snapshot($, l)
    if (!snap.exists) continue // removed between the failed mkdir and now: try again
    const cur = snap.owner
    const stale = staleNow(c, snap, now)
    if (!stale && cur && isMine(c, cur, who, id)) {
      const refreshed: Owner = { ...cur, hardware: info.hardware, reason: info.reason, expectedEndAt: now + info.minutes * MINUTE_MS, heartbeatAt: now, shared: info.shared }
      if (await placeOwner($, l, refreshed)) return { acquired: true, token: cur.token }
      continue
    }
    if (!stale) return { acquired: false, holder: holderOf(c, snap, now) }
    const cleared = await takeOverStale($, l, key, snap, now)
    if (cleared !== 'again') return cleared
  }
  return { acquired: false, holder: null, error: 'could not create the lock directory' }
}
