import type { EngineInterface } from 'claude-code'

import { parseWaiter } from './records'
import type { Waiter } from './records'
import { RENAME_RETRY_MS, STALE_MS, TOMB_SWEEP_MS, moveArgv, ownerKeyOf, removeFileArgv, safeId, waiterPath } from './logic'
import type { Layout, Who } from './logic'
import { exists, listDir, pause, presence, rand, readText, retry, run } from './io'
import { WAITERS_UNREADABLE, waiterSerial } from './state'
import type { Ctx, Wait } from './state'

// The waiting list on disk: one file per waiting owner, written whole and read back with what could not be read named.

/** A waiter file this old is garbage from a session that is gone, and is removed when seen. */
const WAITER_GARBAGE_MS = 10 * STALE_MS
/** A temp file of a waiter write: <key>-<ms>-<rand>.tmp. */
const WAITER_TMP = /-(\d{12,})-[a-z0-9]+\.tmp$/
const JSON_INDENT = 2

/** The waiting list as read: the live entries and the file names that could not be read, or a list that could not be had at all. */
export type WaiterList = { kind: 'read'; waiters: Waiter[]; unreadable: string[] } | { kind: 'failed' }

/** One waiter file as read: a live entry, one that could not be read or parsed, or nothing (gone meanwhile, or garbage now removed). */
type EntryRead = { kind: 'live'; waiter: Waiter } | { kind: 'unreadable' } | { kind: 'none' }

async function readEntry($: EngineInterface, l: Layout, name: string, now: number, clean: boolean): Promise<EntryRead> {
  const path = `${l.waiters}/${name}`
  const text = await readText($, path)
  if (text === null) return (await presence($, path)) !== false ? { kind: 'unreadable' } : { kind: 'none' }
  const waiter = parseWaiter(text)
  if (!waiter) return { kind: 'unreadable' }
  if (now - waiter.heartbeatAt <= WAITER_GARBAGE_MS) return { kind: 'live', waiter }
  if (clean) await run($, removeFileArgv(path, l.isWindows))
  return { kind: 'none' }
}

async function readWaiterList($: EngineInterface, l: Layout, now: number, clean: boolean): Promise<WaiterList> {
  const listed = await listDir($, l.waiters)
  if (!listed) return (await presence($, l.waiters)) === false ? { kind: 'read', waiters: [], unreadable: [] } : { kind: 'failed' }
  const files = listed.filter(e => e.kind === 'file').map(e => e.name)
  // A temp file of a write that never finished: removed by whoever sees it old enough.
  for (const name of files) {
    const at = WAITER_TMP.exec(name)
    if (clean && at && now - Number(at[1]) > TOMB_SWEEP_MS) await run($, removeFileArgv(`${l.waiters}/${name}`, l.isWindows))
  }
  // One file at a time, in the listed order: the unreadable ones are named in that order.
  const reads: { name: string; read: EntryRead }[] = []
  for (const name of files.filter(n => n.endsWith('.json'))) reads.push({ name, read: await readEntry($, l, name, now, clean) })
  return {
    kind: 'read',
    waiters: reads.flatMap(r => (r.read.kind === 'live' ? [r.read.waiter] : [])),
    unreadable: reads.flatMap(r => (r.read.kind === 'unreadable' ? [r.name] : [])),
  }
}

/** Reads the waiting list (removing garbage entries, unless `clean` is false), once more when it could not be had. Never throws. */
export async function readWaitersSettled($: EngineInterface, l: Layout, now: number, clean = true): Promise<WaiterList> {
  const first = await readWaiterList($, l, now, clean)
  if (first.kind === 'read') return first
  await pause($, RENAME_RETRY_MS)
  return readWaiterList($, l, now, clean)
}

/**
 * The live waiters; garbage entries are removed on the way.
 * @throws WAITERS_UNREADABLE when the list cannot be read, so no caller takes a failed read for an empty queue
 */
export async function readWaiters($: EngineInterface, l: Layout, now: number, clean = true): Promise<Waiter[]> {
  const list = await readWaitersSettled($, l, now, clean)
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
  await $.fs.write(tmp, JSON.stringify(w, null, JSON_INDENT))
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
  registeredAt: wait.registeredAt, heartbeatAt: now, agentName: wait.agentName, ...(wait.amounts ? { amounts: wait.amounts } : {}), ...(wait.jobs !== undefined ? { jobs: wait.jobs } : {}), idleShares: true, askedAt: wait.askedAt, ...(wait.lapseTold ? { lapseTold: true } : {}),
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
