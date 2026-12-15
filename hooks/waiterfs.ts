import type { EngineInterface } from 'claude-code'

import { RENAME_RETRY_MS, STALE_MS, TOMB_SWEEP_MS, moveArgv, ownerKeyOf, parseWaiter, removeFileArgv, safeId, waiterPath } from './logic'
import type { Layout, Waiter, Who } from './logic'
import { exists, pause, presence, rand, retry, run } from './io'
import { WAITERS_UNREADABLE, waiterSerial } from './state'
import type { Ctx, Wait } from './state'

// The waiting list on disk: one file per waiting owner, written whole and read back with what could not be read named.

/** A waiter file this old is garbage from a session that is gone, and is removed when seen. */
const WAITER_GARBAGE_MS = 10 * STALE_MS

/** The waiting list as read: the live entries and the file names that could not be read, or a list that could not be had at all. */
export type WaiterList = { kind: 'read'; waiters: Waiter[]; unreadable: string[] } | { kind: 'failed' }

async function readWaiterList($: EngineInterface, l: Layout, now: number): Promise<WaiterList> {
  let names: string[]
  try {
    const files = (await $.fs.list(l.waiters)).filter(e => e.kind === 'file').map(e => e.name)
    // A temp file of a write that never finished: removed by whoever sees it old enough.
    for (const name of files) {
      const at = /-(\d{12,})-[a-z0-9]+\.tmp$/.exec(name)
      if (at && now - Number(at[1]) > TOMB_SWEEP_MS) await run($, removeFileArgv(`${l.waiters}/${name}`, l.isWindows))
    }
    names = files.filter(name => name.endsWith('.json'))
  } catch {
    return (await presence($, l.waiters)) === false ? { kind: 'read', waiters: [], unreadable: [] } : { kind: 'failed' }
  }
  const waiters: Waiter[] = []
  const unreadable: string[] = []
  for (const name of names) {
    const path = `${l.waiters}/${name}`
    let text: string
    try { text = String(await $.fs.read(path)) } catch {
      if ((await presence($, path)) !== false) unreadable.push(name) // else gone meanwhile
      continue
    }
    const w = parseWaiter(text)
    if (!w) { unreadable.push(name); continue }
    if (now - w.heartbeatAt > WAITER_GARBAGE_MS) await run($, removeFileArgv(path, l.isWindows))
    else waiters.push(w)
  }
  return { kind: 'read', waiters, unreadable }
}

/** Reads the waiting list (removing garbage entries), once more when it could not be had. Never throws. */
export async function readWaitersSettled($: EngineInterface, l: Layout, now: number): Promise<WaiterList> {
  const first = await readWaiterList($, l, now)
  if (first.kind === 'read') return first
  await pause($, RENAME_RETRY_MS)
  return readWaiterList($, l, now)
}

/**
 * The live waiters; garbage entries are removed on the way.
 * @throws WAITERS_UNREADABLE when the list cannot be read, so no caller takes a failed read for an empty queue
 */
export async function readWaiters($: EngineInterface, l: Layout, now: number): Promise<Waiter[]> {
  const list = await readWaitersSettled($, l, now)
  if (list.kind === 'failed') throw new Error(WAITERS_UNREADABLE)
  return list.waiters
}

/**
 * Writes a waiter entry whole (throws when it cannot be written): to a temporary file beside it (`.tmp`, which no reader takes for an entry; the write makes
 * the folder), then renamed over the entry, so no reader sees half of one.
 */
export async function writeWaiter($: EngineInterface, l: Layout, w: Waiter): Promise<void> {
  const key = ownerKeyOf(w)
  const tmp = `${l.waiters}/${safeId(key)}-${await $.clock.now()}-${rand()}.tmp`
  await $.fs.write(tmp, JSON.stringify(w, null, 2))
  if (await retry($, moveArgv(tmp, waiterPath(l, key), l.isWindows, true), async () => false)) return
  await run($, removeFileArgv(tmp, l.isWindows))
  throw new Error('the waiting list entry could not be written')
}

/** Removes the waiter file of `who`, if there is one. Never throws. */
export async function dropWaiter($: EngineInterface, l: Layout, who: Who) {
  const path = waiterPath(l, ownerKeyOf(who))
  if (await exists($, path)) await run($, removeFileArgv(path, l.isWindows))
}

/** The file entry of a wait, with a fresh heartbeat. */
export const waiterRecord = (wait: Wait, now: number): Waiter => ({
  sessionId: wait.who.sessionId, agentId: wait.who.agentId, hardware: wait.hardware, reason: wait.reason, resources: wait.resources,
  registeredAt: wait.registeredAt, heartbeatAt: now, agentName: wait.agentName,
})

/** Takes a wait out of line and removes its file, on the waiter chain, unless it was replaced since it was looked at (a newer queueing of the same owner). */
export function dequeue(c: Ctx, $: EngineInterface, l: Layout, key: string, wait: Wait): Promise<void> {
  return waiterSerial(c, async () => {
    if (c.s.waits.get(key) !== wait) return
    c.s.waits.delete(key)
    await dropWaiter($, l, wait.who)
  })
}

/** Keeps a wait's entry fresh, unless it was dequeued or replaced meanwhile (a newer entry is never overwritten by an older one). */
export function touchWaiter(c: Ctx, $: EngineInterface, l: Layout, key: string, wait: Wait, now: number): Promise<void> {
  return waiterSerial(c, async () => {
    if (c.s.waits.get(key) === wait) await writeWaiter($, l, waiterRecord(wait, now))
  })
}
