import type { EngineInterface } from 'claude-code'

import { isStale, mkdirArgv, moveArgv, ownerKeyOf, removeDirArgv, safeId, unknownOwner } from './logic'
import type { Layout, Owner, Who } from './logic'
import { agentNameOf } from './agents'
import { exists, rand, run } from './io'
import { moveLock, ownerIn, placeOwner, readOwner, readOwnerSettled, snapshot } from './lockfs'
import { holderOf, isMine, staleNow } from './judge'
import type { Ctx } from './state'

// Taking one resource's lock: exclusive mkdir, an owner record renamed in and read back, a stale lock moved away first.

/** What one take found: the lock, with the token of its record, or its holder (null when none could be named) and why it failed. */
export type Attempt = { acquired: true; token: string } | { acquired: false; holder: Owner | null; error?: string }

/**
 * Our record was placed in a directory we made, but cannot be read back: the lock is most likely ours, and nobody would
 * ever release it. Move it away; a record found there that is someone else's live one is put back.
 */
async function abandonUnconfirmed($: EngineInterface, l: Layout, key: string, token: string, now: number): Promise<Attempt> {
  const tomb = `${l.root}/stale-${safeId(key)}-${now}-${rand()}`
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

/**
 * Takes one resource's lock if it is free or stale. `mkdir` fails when the directory exists, which makes creation exclusive
 * across processes. The owner record, with a fresh token, is renamed in from outside the directory and read back: the lock
 * is this owner's only if the token read is its own. A stale lock is first renamed to a unique tombstone (only one
 * contender wins a rename) and examined there; a tombstone that turns out to be a live lock is put back.
 */
export async function tryAcquire(c: Ctx, $: EngineInterface, l: Layout, who: Who, id: string, info: { hardware: string; reason: string; minutes: number; shared: boolean }): Promise<Attempt> {
  const key = ownerKeyOf(who)
  for (let round = 0; round < 4; round++) {
    const now = await $.clock.now()
    if (!l.isWindows) await run($, ['mkdir', '-p', l.locks])
    if (await run($, mkdirArgv(l.lock, l.isWindows))) {
      const token = `${now.toString(36)}-${rand()}${rand()}`
      const owner: Owner = { sessionId: who.sessionId, agentId: who.agentId, hardware: info.hardware, reason: info.reason, acquiredAt: now, expectedEndAt: now + info.minutes * 60_000, heartbeatAt: now, token, shared: info.shared, agentName: await agentNameOf(c, $, who.agentId) }
      let made: number | undefined
      try { made = (await $.fs.stat(l.lock)).mtimeMs } catch { /* no time to compare: leave the directory alone */ }
      if (!(await placeOwner($, l, owner))) {
        // The directory vanished before the record went in (try again), or the record cannot be placed: do not leave our
        // own empty directory standing as a lock nobody holds. It is ours only if it is still the directory this mkdir
        // made (same modification time as right after it); one another session created since is left alone.
        const there = await readOwner($, l.owner)
        let nowMtime: number | undefined
        try { nowMtime = (await $.fs.stat(l.lock)).mtimeMs } catch { /* gone */ }
        if (nowMtime !== undefined && nowMtime === made && (!there || there.token === token)) await moveLock($, l, `${l.root}/stale-${safeId(key)}-${now}-${rand()}`)
        continue
      }
      const back = await readOwnerSettled($, l.owner)
      switch (back.kind) {
        case 'owner': return back.owner.token === token ? { acquired: true, token } : { acquired: false, holder: back.owner }
        case 'absent': continue // removed since it was placed: try again
        case 'unreadable': return abandonUnconfirmed($, l, key, token, now)
      }
    }
    const snap = await snapshot($, l)
    if (!snap.exists) continue // removed between the failed mkdir and now: try again
    const cur = snap.owner
    const stale = staleNow(c, snap, now)
    if (!stale && cur && isMine(c, cur, who, id)) {
      // Already this owner's: take the new description and end time.
      const refreshed: Owner = { ...cur, hardware: info.hardware, reason: info.reason, expectedEndAt: now + info.minutes * 60_000, heartbeatAt: now, shared: info.shared }
      if (await placeOwner($, l, refreshed)) return { acquired: true, token: cur.token }
      continue
    }
    if (!stale) return { acquired: false, holder: holderOf(c, snap, now) }
    // Stale: clear it.
    const tomb = `${l.root}/stale-${safeId(key)}-${now}-${rand()}`
    if (!(await moveLock($, l, tomb))) {
      if (!(await exists($, l.lock))) continue // someone else cleared it first
      return { acquired: false, holder: cur ?? unknownOwner(snap.mtime, now) } // cannot move it now: queue, and try again later
    }
    const tombOwner = await readOwner($, `${tomb}/owner.json`)
    let tombMtime: number | undefined
    try { tombMtime = (await $.fs.stat(tomb)).mtimeMs } catch { /* gone */ }
    if (!isStale(tombOwner, tombMtime, await $.clock.now())) {
      // What was moved is not stale: the directory swapped under us and this is a live lock, or one still being made. Put it back.
      if (!(await exists($, l.lock))) await run($, moveArgv(tomb, l.lock, l.isWindows))
      return { acquired: false, holder: tombOwner ?? unknownOwner(tombMtime, now) }
    }
    await run($, removeDirArgv(tomb, l.isWindows))
  }
  return { acquired: false, holder: null, error: 'could not create the lock directory' }
}
