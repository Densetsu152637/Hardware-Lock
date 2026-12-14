import type { EngineInterface, Register, Timer } from 'claude-code'

import {
  AGING_MS, QUEUE_SCAN, DEFAULT_EXPECTED_MIN, HEARTBEAT_MS, MAX_EXPECTED_MIN, POLL_MS, RENAME_RETRY_MS, RENAME_TRIES, STALE_MS, TAG, TICK_GAP_MS, TOMB_SWEEP_MS,
  denyHeld, freedNote, freedPrompt, holderText, isStale, layoutOf, mkdirArgv, moveArgv, ownerKeyOf, parseOwner, parseWaiter,
  queueOf, removeDirArgv, removeFileArgv, safeId, unknownOwner, waiterPath, warnUnlocked,
} from './logic'
import type { HeldView, Layout, Owner, Waiter, Who } from './logic'
import {
  BASE_RESOURCES, DETECT_LSBLK, DETECT_WINDOWS, FALLBACK_DISK, NVIDIA_SMI, READ_WINDOWS,
  NET_DISK_ID, UNMAPPED_DISK_ID, classify, compileRules, isDetached, legacyResources, loadWarnings, parseLsblk, parseNvidiaSmi, parseProc, parseUserRules, parseWindowsDisks,
  parseWindowsReadings, readingsLine, resolveDisks, resolveResources, sortIds,
} from './resources'
import type { Disk, Readings, Rules, Thresholds } from './resources'
import { PANE, PANE_TITLE, REFRESH_KEY, RELEASE_PREFIX, registerPane, showLocks } from './pane'
import type { LockView, PaneOwner } from '../types'

// Hardware Lock: machine-wide leases for the resources heavy local jobs compete for: cpu, ram, gpu, vram, attached
// devices, and each physical disk. A lease is a directory created exclusively, so exactly one owner wins; its holder
// keeps a heartbeat in it, and a waiting session's own mod polls and wakes its session when what it waits for is free.
// No session ever messages another.

const PLUGIN = 'hardware-lock'
/** The name the engine gives the tool, until `$.tool.register` says otherwise. */
const TOOL = `mcp__${PLUGIN}__hardware_lock`
const COMMAND = 'hwlock'
const SHELLS = new Set(['Bash', 'PowerShell'])
/** A waiter file this old is garbage from a session that is gone, and is removed when seen. */
const WAITER_GARBAGE_MS = 10 * STALE_MS
/** The origins `/hwlock break` accepts: the person's own prompt at the terminal, over Remote Control, or through an SDK host such as the desktop app. */
const TYPED_ORIGINS = new Set(['composer', 'bridge', 'sdk'])
const DISK_CACHE_MS = 12 * 3_600_000
const READING_CACHE_MS = 60_000
/** The hook waits this long at most for a busy resource, polling this often, and only while this much of its 10 s budget is left. */
const IN_HOOK_WAIT_MS = 6_000
const IN_HOOK_POLL_MS = 500
const IN_HOOK_SAFE_MS = 2_500
/** A letter no detection knows is looked up again at most this often. */
const REDETECT_MS = 5 * 60_000
const READING_TIMEOUT_MS = 3_000
const WAITERS_UNREADABLE = 'the waiting list could not be read'
/** How long the tool waits for its queue entry to be written before it answers (a refused command does not wait); the poll writes it again if it is not. */
const QUEUE_WRITE_WAIT_MS = 1_000

/** One lease this session holds, for one owner (the session's main loop or one of its subagents). */
type Hold = {
  id: string
  who: Who
  token: string
  /** Foreground and background commands using it now; an automatic hold is released when this drops to 0 and it is not pinned. */
  refs: number
  /** Taken with the tool, or kept for a background command that ran: released only by release or the end of the session. */
  pinned: boolean
  /** The main loop's hold covers its subagents too. */
  shared: boolean
  /** A queued owner's set was taken for it: until then (epoch ms) it may use it, else it is released. 0: not a reservation. */
  reservedUntil: number
}

/** One owner of this session in line for a set. This record, not the file, says what it waits for and since when. */
type Wait = { who: Who; resources: string[]; hardware: string; reason: string; registeredAt: number; agentName?: string }

/** Runs work one item at a time, in the order asked; a failed item does not stop the next. */
const makeQueue = () => {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(work: () => Promise<T>): Promise<T> => {
    const turn = tail.then(work, work)
    tail = turn.catch(() => undefined)
    return turn
  }
}

const freshState = () => ({
  holds: new Map<string, Hold>(),
  heartbeat: null as Timer | null,
  waits: new Map<string, Wait>(),
  poll: null as Timer | null,
  ticker: null as Timer | null,
  /** When this session last ran a timer or looked at a lock; a long gap means the machine slept. */
  lastTick: 0,
  /** Until then no lock is judged stale: after a sleep every heartbeat looks old, the holders' own included. */
  suspectUntil: 0,
  mainTurn: '',
  polling: false,
  /** The session ended: no timer is started and no hold is kept any more. */
  ended: false,
  /** Acquisitions and releases of this session run one at a time, so parallel commands see each other's holds. */
  lockQueue: makeQueue(),
  /** Writes and removals of this session's waiter files run one at a time, so a stale write never undoes a newer one. */
  waiterQueue: makeQueue(),
  toolName: TOOL,
  disks: [] as Disk[],
  disksFailed: false,
  lastDetect: 0,
  cwd: '',
  sys: null as { at: number; data: Readings } | null,
  gpu: null as { at: number; data: Readings } | null,
  /** The disk detection running now, if any. */
  detection: null as Promise<void> | null,
})

let s = freshState()
/** Moves on at every register and every session end: lock work begun before it gives back what it took instead of keeping it. */
let generation = 0

const cfg = {
  enforce: 'deny' as 'deny' | 'warn' | 'off',
  builds: true,
  rules: compileRules([]) as Rules,
  invalid: [] as string[],
  lockRoot: '',
  th: { minFreeRamPercent: 10, minFreeVramMiB: 1024, maxCpuPercent: 90 } as Thresholds,
}

const toast = ($: EngineInterface, text: string, timeoutMs = 8000) => {
  try { $.ui.toast(text, { timeoutMs }) } catch { /* a surface without toasts */ }
}

const note = async ($: EngineInterface, text: string) => {
  try {
    await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
  } catch { /* the engine refused the row */ }
}

const rand = () => Math.floor(Math.random() * 1e9).toString(36)

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** The fields of an object (an event, a stored value), read by name with no assumption about their types. */
const fieldsOf = (e: object): ReadonlyMap<string, unknown> => new Map(Object.entries(e))

/** Names a subagent of this session for people reading the locks: its name or task, and its type. Cached once found. */
const agentNames = new Map<string, string>()
const agentNameOf = async ($: EngineInterface, agentId: string): Promise<string | undefined> => {
  if (!agentId) return undefined
  const known = agentNames.get(agentId)
  if (known) return known
  try {
    const a = (await $.agent.list()).find(x => x.id === agentId)
    const what = a ? (a.name || a.description || '').trim() : ''
    if (!a || (!what && !a.type)) return undefined
    const label = (what ? `${what}${a.type ? ` (${a.type})` : ''}` : a.type).slice(0, 80)
    agentNames.set(agentId, label)
    return label
  } catch { return undefined }
}
const holdKey = (who: Who, id: string) => `${ownerKeyOf(who)}|${id}`
/** Takes and frees locks of this session one at a time, so parallel commands see each other and a release finishes before the next take. */
const serial = <T>(work: () => Promise<T>): Promise<T> => s.lockQueue(work)
const waiterSerial = <T>(work: () => Promise<T>): Promise<T> => s.waiterQueue(work)
const numberOption = (v: unknown, fallback: number): number => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : fallback }

const pause = async ($: EngineInterface, ms: number): Promise<void> => {
  try { await $.clock.sleep(ms) } catch { /* the wait was cut short */ }
}

// ---- the locks on disk --------------------------------------------------------------------------------------------

let layoutCache: Layout | null = null

const layout = async ($: EngineInterface): Promise<Layout> => {
  if (layoutCache) return layoutCache
  const home = ((await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) || '').trim()
  if (!home && !cfg.lockRoot) throw new Error('no home directory (USERPROFILE and HOME are unset) and no lockRoot option')
  layoutCache = layoutOf(home, cfg.lockRoot)
  return layoutCache
}

/** The layout of one resource's lock: the same folders, its own lock directory and owner record. */
const resLayout = (l: Layout, id: string): Layout => ({ ...l, lock: `${l.locks}/${safeId(id)}`, owner: `${l.locks}/${safeId(id)}/owner.json` })

const run = async ($: EngineInterface, argv: string[]): Promise<boolean> => {
  try { return (await $.process.run(argv, { timeoutMs: 15_000 })).exitCode === 0 } catch { return false }
}

const runOut = async ($: EngineInterface, argv: string[], timeoutMs: number): Promise<string | null> => {
  try {
    const done = await $.process.run(argv, { timeoutMs })
    return done.exitCode === 0 ? done.stdout : null
  } catch { return null }
}

/** Whether `path` exists; null when that could not be told. */
const presence = async ($: EngineInterface, path: string): Promise<boolean | null> => {
  try { return await $.fs.exists(path) } catch { return null }
}

const exists = async ($: EngineInterface, path: string): Promise<boolean> => (await presence($, path)) === true

/** Runs `argv`; a failure while `isLost` is false is taken as transient (a scanner holding the file) and retried. */
const retry = async ($: EngineInterface, argv: string[], isLost: () => Promise<boolean>): Promise<boolean> => {
  for (let i = 0; i < RENAME_TRIES; i++) {
    if (await run($, argv)) return true
    if (await isLost()) return false
    if (i < RENAME_TRIES - 1) await pause($, RENAME_RETRY_MS)
  }
  return false
}

/** Renames the lock directory to `tomb`; false when it is gone or could not be moved. */
const moveLock = ($: EngineInterface, l: Layout, tomb: string, tries = true): Promise<boolean> =>
  tries
    ? retry($, moveArgv(l.lock, tomb, l.isWindows), async () => !(await exists($, l.lock)))
    : run($, moveArgv(l.lock, tomb, l.isWindows))

/** What reading an owner record found: the record, none, or one that could not be read or parsed (a rename in flight, a scanner). */
type OwnerRead = { kind: 'owner'; owner: Owner } | { kind: 'absent' } | { kind: 'unreadable' }

const readOwnerAt = async ($: EngineInterface, path: string): Promise<OwnerRead> => {
  let text: string
  try { text = String(await $.fs.read(path)) } catch {
    return (await presence($, path)) === false ? { kind: 'absent' } : { kind: 'unreadable' }
  }
  const owner = parseOwner(text)
  return owner ? { kind: 'owner', owner } : { kind: 'unreadable' }
}

/** readOwnerAt, read again while the record is unreadable, up to RENAME_TRIES reads in all. */
const readOwnerSettled = async ($: EngineInterface, path: string): Promise<OwnerRead> => {
  let read = await readOwnerAt($, path)
  for (let i = 1; i < RENAME_TRIES && read.kind === 'unreadable'; i++) {
    await pause($, RENAME_RETRY_MS)
    read = await readOwnerAt($, path)
  }
  return read
}

const ownerIn = (read: OwnerRead): Owner | null => (read.kind === 'owner' ? read.owner : null)

const readOwner = async ($: EngineInterface, path: string): Promise<Owner | null> => ownerIn(await readOwnerAt($, path))

type Snapshot = { exists: boolean; owner: Owner | null; mtime?: number }

const snapshot = async ($: EngineInterface, l: Layout): Promise<Snapshot> => {
  if (!(await exists($, l.lock))) return { exists: false, owner: null }
  const owner = await readOwner($, l.owner)
  let mtime: number | undefined
  try { mtime = (await $.fs.stat(l.lock)).mtimeMs } catch { /* directory vanished */ }
  return { exists: true, owner, mtime }
}

/**
 * Notes that this session is alive and running. A tick that arrives long after the last one means the machine slept
 * (every heartbeat on it looks old, the holders' own included): no lock is judged stale for STALE_MS after it. A time
 * read before the last tick changes nothing.
 */
const tick = (now: number) => {
  if (now <= s.lastTick) return
  if (s.lastTick > 0 && now - s.lastTick > TICK_GAP_MS) s.suspectUntil = now + STALE_MS
  s.lastTick = now
}

/** Whether a lock may be judged stale now: not for STALE_MS after a gap in this session's own ticks. Every entry point ticks first. */
const canJudge = (now: number): boolean => now >= s.suspectUntil

const staleNow = (snap: Snapshot, now: number) => snap.exists && canJudge(now) && isStale(snap.owner, snap.mtime, now)

/** The lock as it stands: its holder (an unreadable one included), or null when free (absent or stale). */
const holderOf = (snap: Snapshot, now: number): Owner | null => {
  if (!snap.exists || staleNow(snap, now)) return null
  return snap.owner ?? unknownOwner(snap.mtime, now)
}

/** Whether `owner` is the hold this process keeps for `who` on `id`: same owner, and the token of that hold. */
const isMine = (owner: Owner | null | undefined, who: Who, id: string): boolean => {
  if (!owner || owner.sessionId !== who.sessionId || owner.agentId !== who.agentId) return false
  const hold = s.holds.get(holdKey(who, id))
  return hold !== undefined && owner.token === hold.token
}

/** The hold that covers `who` on `id`: its own, or the main loop's when that was taken with shareWithSubagents. */
const coveringHold = (who: Who, id: string): Hold | undefined => {
  const own = s.holds.get(holdKey(who, id))
  if (own) return own
  if (who.agentId) {
    const main = s.holds.get(holdKey({ sessionId: who.sessionId, agentId: '' }, id))
    if (main?.shared) return main
  }
  return undefined
}

/**
 * Puts `owner` in `<lock>/owner.json`: written to a temporary file under the root (outside the lock directory, so a write
 * can never recreate a lock that was removed), then renamed in, which fails when the directory is gone. `guard`, when
 * given, is asked just before the rename; false abandons the write.
 */
const placeOwner = async ($: EngineInterface, l: Layout, owner: Owner, guard?: () => Promise<boolean>): Promise<boolean> => {
  const tmp = `${l.root}/owner-${safeId(owner.token)}-${await $.clock.now()}-${rand()}.tmp`
  try {
    await $.fs.write(tmp, JSON.stringify(owner, null, 2))
    if (guard && !(await guard())) { await run($, removeFileArgv(tmp, l.isWindows)); return false }
  } catch { return false }
  const ok = await retry($, moveArgv(tmp, l.owner, l.isWindows, true), async () => !(await exists($, l.lock)))
  if (!ok) await run($, removeFileArgv(tmp, l.isWindows))
  return ok
}

/** Deletes tombstones (`stale-*` directories) and owner temp files (`owner-*.tmp`) left behind: whoever sees one old enough removes it. */
const sweepTombs = async ($: EngineInterface, l: Layout, now: number) => {
  let entries: { name: string; kind: string }[] = []
  try { entries = await $.fs.list(l.root) } catch { return }
  let left = 5
  for (const e of entries) {
    // Tombstones are directories named stale-*-<ms>-<rand>; owner temp files are owner-*-<ms>-<rand>.tmp.
    const at = e.kind === 'dir' ? /^stale-.*-(\d{12,})-[a-z0-9]+$/.exec(e.name) : e.kind === 'file' ? /^owner-.*-(\d{12,})-[a-z0-9]+\.tmp$/.exec(e.name) : null
    if (!at || now - Number(at[1]) < TOMB_SWEEP_MS) continue
    const path = `${l.root}/${e.name}`
    await run($, e.kind === 'dir' ? removeDirArgv(path, l.isWindows) : removeFileArgv(path, l.isWindows))
    if (--left === 0) return
  }
}

type Attempt = { acquired: true; token: string } | { acquired: false; holder: Owner | null; error?: string }

/**
 * Our record was placed in a directory we made, but cannot be read back: the lock is most likely ours, and nobody would
 * ever release it. Move it away; a record found there that is someone else's live one is put back.
 */
const abandonUnconfirmed = async ($: EngineInterface, l: Layout, key: string, token: string, now: number): Promise<Attempt> => {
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
const tryAcquire = async ($: EngineInterface, l: Layout, who: Who, id: string, info: { hardware: string; reason: string; minutes: number; shared: boolean }): Promise<Attempt> => {
  const key = ownerKeyOf(who)
  for (let round = 0; round < 4; round++) {
    const now = await $.clock.now()
    if (!l.isWindows) await run($, ['mkdir', '-p', l.locks])
    if (await run($, mkdirArgv(l.lock, l.isWindows))) {
      const token = `${now.toString(36)}-${rand()}${rand()}`
      const owner: Owner = { sessionId: who.sessionId, agentId: who.agentId, hardware: info.hardware, reason: info.reason, acquiredAt: now, expectedEndAt: now + info.minutes * 60_000, heartbeatAt: now, token, shared: info.shared, agentName: await agentNameOf($, who.agentId) }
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
    const stale = staleNow(snap, now)
    if (!stale && cur && isMine(cur, who, id)) {
      // Already this owner's: take the new description and end time.
      const refreshed: Owner = { ...cur, hardware: info.hardware, reason: info.reason, expectedEndAt: now + info.minutes * 60_000, heartbeatAt: now, shared: info.shared }
      if (await placeOwner($, l, refreshed)) return { acquired: true, token: cur.token }
      continue
    }
    if (!stale) return { acquired: false, holder: holderOf(snap, now) }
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

/** Frees a lock by renaming it away at once (a half-deleted directory is never mistaken for a holder); `full` deletes it too. */
const releaseLock = async ($: EngineInterface, l: Layout, full = true, tries = true): Promise<boolean> => {
  const tomb = `${l.root}/stale-release-${await $.clock.now()}-${rand()}`
  if (await moveLock($, l, tomb, tries)) {
    if (full) await run($, removeDirArgv(tomb, l.isWindows))
    return true
  }
  return !(await exists($, l.lock))
}

/**
 * Frees the lock of `id` if its record carries `token`. True when it is no longer ours (released, gone, or another's);
 * false when it could not be moved, or its record cannot be read: then it may still be ours, and is not reported freed.
 */
const freeOwnLock = async ($: EngineInterface, l: Layout, id: string, token: string, full = true, tries = true): Promise<boolean> => {
  const rl = resLayout(l, id)
  const read = await readOwnerSettled($, rl.owner)
  switch (read.kind) {
    case 'owner': return read.owner.token === token ? releaseLock($, rl, full, tries) : true
    case 'absent': return true
    case 'unreadable': return false
  }
}

/** The 0.1.x single lock, while a session of that version holds it with a fresh heartbeat: it stands for every resource. Never written. */
const legacyHolder = async ($: EngineInterface, l: Layout): Promise<Owner | null> => {
  const snap = await snapshot($, l)
  return holderOf(snap, await $.clock.now())
}

// ---- waiters ----------------------------------------------------------------------------------------------------

/** The waiting list as read: the live entries and the file names that could not be read, or a list that could not be had at all. */
type WaiterList = { kind: 'read'; waiters: Waiter[]; unreadable: string[] } | { kind: 'failed' }

const readWaiterList = async ($: EngineInterface, l: Layout, now: number): Promise<WaiterList> => {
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

/** readWaiterList, tried once more when the list could not be had. */
const readWaitersSettled = async ($: EngineInterface, l: Layout, now: number): Promise<WaiterList> => {
  const first = await readWaiterList($, l, now)
  if (first.kind === 'read') return first
  await pause($, RENAME_RETRY_MS)
  return readWaiterList($, l, now)
}

/** The waiters; throws when the list cannot be read, so no caller takes a failed read for an empty queue. */
const readWaiters = async ($: EngineInterface, l: Layout, now: number): Promise<Waiter[]> => {
  const list = await readWaitersSettled($, l, now)
  if (list.kind === 'failed') throw new Error(WAITERS_UNREADABLE)
  return list.waiters
}

/**
 * Writes a waiter entry whole: to a temporary file beside it (`.tmp`, which no reader takes for an entry; the write makes
 * the folder), then renamed over the entry, so no reader sees half of one.
 */
const writeWaiter = async ($: EngineInterface, l: Layout, w: Waiter): Promise<void> => {
  const key = ownerKeyOf(w)
  const tmp = `${l.waiters}/${safeId(key)}-${await $.clock.now()}-${rand()}.tmp`
  await $.fs.write(tmp, JSON.stringify(w, null, 2))
  if (await retry($, moveArgv(tmp, waiterPath(l, key), l.isWindows, true), async () => false)) return
  await run($, removeFileArgv(tmp, l.isWindows))
  throw new Error('the waiting list entry could not be written')
}

const dropWaiter = async ($: EngineInterface, l: Layout, who: Who) => {
  const path = waiterPath(l, ownerKeyOf(who))
  if (await exists($, path)) await run($, removeFileArgv(path, l.isWindows))
}

/** The file entry of a wait, with a fresh heartbeat. */
const waiterRecord = (wait: Wait, now: number): Waiter => ({
  sessionId: wait.who.sessionId, agentId: wait.who.agentId, hardware: wait.hardware, reason: wait.reason, resources: wait.resources,
  registeredAt: wait.registeredAt, heartbeatAt: now, agentName: wait.agentName,
})

/** Takes a wait out of line, unless it was replaced since it was looked at (a newer queueing of the same owner). */
const dequeue = ($: EngineInterface, l: Layout, key: string, wait: Wait): Promise<void> => waiterSerial(async () => {
  if (s.waits.get(key) !== wait) return
  s.waits.delete(key)
  await dropWaiter($, l, wait.who)
})

// ---- disks and readings -------------------------------------------------------------------------------------------

/** The resource ids this session holds or waits for now. */
const idsInUse = (): Set<string> => new Set([...[...s.holds.values()].map(h => h.id), ...[...s.waits.values()].flatMap(w => w.resources)])

/**
 * Puts a detection in place. A disk this session holds or waits for keeps its id while it does, ahead of the detected
 * ones (a letter first known by its placeholder keeps locking as it), so its own commands never key one disk two ways.
 */
const applyDisks = (found: Disk[]) => {
  const inUse = idsInUse()
  const kept = s.disks.filter(d => inUse.has(d.id) && !found.some(f => f.id === d.id))
  s.disks = [...kept, ...found]
}

const isDisk = (v: unknown): v is Disk => {
  if (typeof v !== 'object' || v === null) return false
  const f = fieldsOf(v)
  const id = f.get('id')
  const letters = f.get('letters')
  const mounts = f.get('mounts')
  return typeof id === 'string' && id !== '' && typeof f.get('label') === 'string' && typeof f.get('media') === 'string' &&
    Array.isArray(letters) && letters.every(x => typeof x === 'string') && Array.isArray(mounts) && mounts.every(x => typeof x === 'string')
}

/** A disk detection kept in the store by an earlier session, when it has the shape this version writes; else null. */
const cachedDisks = (v: unknown): { at: number; disks: Disk[]; failed: boolean } | null => {
  if (typeof v !== 'object' || v === null) return null
  const f = fieldsOf(v)
  const at = f.get('at')
  const disks = f.get('disks')
  if (typeof at !== 'number' || !Array.isArray(disks) || disks.length === 0 || !disks.every(isDisk)) return null
  return { at, disks, failed: f.get('failed') === true }
}

/** Detects the physical disks (cached 12 hours in the store; `force` looks again). A failure leaves one lock for all disks. */
const loadDisks = async ($: EngineInterface, l: Layout, force: boolean): Promise<void> => {
  const now = await $.clock.now()
  s.lastDetect = now
  if (!force) {
    try {
      const cached = cachedDisks(await $.store.get('disks'))
      if (cached && now - cached.at < DISK_CACHE_MS) {
        applyDisks(cached.disks)
        s.disksFailed = cached.failed
        return
      }
    } catch { /* no store: detect */ }
  }
  const out = l.isWindows
    ? await runOut($, ['powershell', '-NoProfile', '-NonInteractive', '-Command', DETECT_WINDOWS], 20_000)
    : await runOut($, DETECT_LSBLK, 10_000)
  const found = out === null ? null : l.isWindows ? parseWindowsDisks(out) : parseLsblk(out)
  s.disksFailed = found === null
  let detected = found ?? [FALLBACK_DISK]
  // Network shares have no physical disk to look at: one lock stands for all of them.
  if (found && l.isWindows && !found.some(d => d.id === NET_DISK_ID)) detected = [...found, { id: NET_DISK_ID, label: 'network drives and shares (one shared lock)', letters: [], mounts: [], media: 'network' }]
  applyDisks(detected)
  try { await $.store.set('disks', { at: now, disks: detected, failed: s.disksFailed }) } catch { /* not cached */ }
  if (s.disksFailed) toast($, 'Hardware Lock could not detect the disks: all disk jobs share one lock (Hardware Lock).', 12_000)
}

/** Runs a disk detection, or joins the one running: never two at once, so their results cannot swap ids under each other. */
const detectDisks = ($: EngineInterface, l: Layout, force: boolean): Promise<void> => {
  if (s.detection) return s.detection
  const state = s
  const job: Promise<void> = loadDisks($, l, force).catch(() => undefined).finally(() => { if (state.detection === job) state.detection = null })
  s.detection = job
  return job
}

const sessionCwd = async ($: EngineInterface): Promise<string> => {
  try { return await $.session.cwd() } catch { return s.cwd }
}

/** Live readings of what the needs touch, each cached READING_CACHE_MS (a minute); a reading that cannot be had is left out. */
const readNow = async ($: EngineInterface, l: Layout, needs: readonly string[]): Promise<Readings> => {
  const now = await $.clock.now()
  const out: Readings = {}
  if (needs.includes('cpu') || needs.includes('ram')) {
    if (!s.sys || now - s.sys.at > READING_CACHE_MS) {
      let data: Readings = {}
      if (l.isWindows) {
        const text = await runOut($, ['powershell', '-NoProfile', '-NonInteractive', '-Command', READ_WINDOWS], READING_TIMEOUT_MS)
        data = text === null ? {} : parseWindowsReadings(text)
      } else {
        try {
          const cpus = Number((await runOut($, ['nproc'], READING_TIMEOUT_MS)) ?? 0)
          data = parseProc(String(await $.fs.read('/proc/meminfo')), String(await $.fs.read('/proc/loadavg')), cpus)
        } catch { data = {} }
      }
      s.sys = { at: now, data }
    }
    Object.assign(out, s.sys.data)
  }
  if (needs.includes('gpu') || needs.includes('vram')) {
    if (!s.gpu || now - s.gpu.at > READING_CACHE_MS) {
      const text = await runOut($, NVIDIA_SMI, READING_TIMEOUT_MS)
      s.gpu = { at: now, data: text === null ? {} : parseNvidiaSmi(text) }
    }
    Object.assign(out, s.gpu.data)
  }
  return out
}

// ---- status, holds and heartbeat ----------------------------------------------------------------------------------

const setStatus = ($: EngineInterface) => {
  try {
    const mine = [...s.holds.values()].filter(h => h.pinned || h.refs > 0).map(h => h.id)
    const waiting = [...s.waits.values()].flatMap(w => w.resources)
    $.ui.status(mine.length > 0 ? `🔒 Hardware lock held: ${sortIds(mine).join(', ')}` : waiting.length > 0 ? `⏳ Waiting for hardware lock: ${sortIds(waiting).join(', ')}` : undefined)
  } catch { /* no status line on this surface */ }
  void refreshPane($)
}

const stopPoll = () => { s.poll?.cancel(); s.poll = null }

function stopHeartbeatIfIdle() {
  if (s.holds.size === 0) { s.heartbeat?.cancel(); s.heartbeat = null }
}

/** The locks this session believed it held are gone or another's: forget them, and tell the model. */
const lost = async ($: EngineInterface, holds: Hold[]) => {
  for (const h of holds) s.holds.delete(holdKey(h.who, h.id))
  stopHeartbeatIfIdle()
  setStatus($)
  const names = sortIds(holds.map(h => h.id)).join(', ')
  toast($, `Hardware lock lost (${names}): it was cleared or taken over. Acquire it again before the heavy run (Hardware Lock).`, 12_000)
  await note($, `${TAG} This session no longer holds the hardware lock for ${names} (it was cleared or taken over). If a heavy hardware run is still ahead, acquire it again with hardware_lock before running; a run already started is not stopped by the mod.`)
}

/** Where a hold stands on disk: still ours (with its record), lost (gone or another's), or not known now (unreadable). */
type HoldState = { kind: 'mine'; owner: Owner } | { kind: 'lost' } | { kind: 'unknown' }

/** Reads a hold's record; one that looks gone or another's is read once more, as a rename in flight can hide it for a moment. */
const holdState = async ($: EngineInterface, rl: Layout, h: Hold): Promise<HoldState> => {
  const judge = (read: OwnerRead): HoldState | null =>
    read.kind === 'owner' && isMine(read.owner, h.who, h.id) ? { kind: 'mine', owner: read.owner } : read.kind === 'unreadable' ? { kind: 'unknown' } : null
  const first = judge(await readOwnerSettled($, rl.owner))
  if (first) return first
  await pause($, RENAME_RETRY_MS)
  return judge(await readOwnerSettled($, rl.owner)) ?? { kind: 'lost' }
}

const beat = async ($: EngineInterface) => {
  if (s.ended) return
  try {
    const at = await $.clock.now()
    tick(at)
    const l = await layout($)
    const gone: Hold[] = []
    const expired: Hold[] = []
    const idle: Hold[] = []
    for (const h of [...s.holds.values()]) {
      const key = holdKey(h.who, h.id)
      if (h.refs === 0 && h.reservedUntil > 0 && at > h.reservedUntil) { expired.push(h); continue }
      // An automatic hold no command uses: its release failed earlier. Kept alive, and released again below.
      if (h.refs === 0 && !h.pinned && h.reservedUntil === 0) idle.push(h)
      const rl = resLayout(l, h.id)
      const state = await holdState($, rl, h)
      if (s.holds.get(key) !== h || state.kind === 'unknown') continue // released meanwhile, or not readable now: the next beat looks again
      if (state.kind === 'lost') { gone.push(h); continue }
      const ok = await placeOwner($, rl, { ...state.owner, heartbeatAt: await $.clock.now() },
        async () => s.holds.get(key) === h && isMine(await readOwner($, rl.owner), h.who, h.id))
      if (!ok && s.holds.get(key) === h && (await holdState($, rl, h)).kind === 'lost') gone.push(h)
    }
    if (gone.length > 0) await lost($, gone)
    for (const h of expired) await releaseHold($, h, { kind: 'expired', at })
    for (const h of idle) await releaseHold($, h, { kind: 'idle' })
  } catch { /* the next beat tries again; a lock stale for 2 minutes is taken over by others */ }
}

const ensureHeartbeat = ($: EngineInterface) => {
  if (!s.heartbeat && !s.ended) s.heartbeat = $.clock.every(HEARTBEAT_MS, () => { void beat($) })
}

/** Why a hold is being freed, which decides what happens when a command still uses it. */
type ReleasePolicy =
  /** An automatic hold after its last command: kept when a command uses it again or it was pinned meanwhile. */
  | { kind: 'idle' }
  /** Freed with the tool or the pane: one a command uses is unpinned, and goes when that command ends. */
  | { kind: 'on-purpose' }
  /** A reservation nobody used by its time. */
  | { kind: 'expired'; at: number }
  /** Its owner ended (a subagent): freed whatever it left running. */
  | { kind: 'owner-gone' }

type ReleaseOutcome = 'released' | 'deferred' | 'kept' | 'failed'

const decide = (h: Hold, policy: ReleasePolicy): 'release' | 'defer' | 'keep' => {
  switch (policy.kind) {
    case 'idle': return h.refs === 0 && !h.pinned ? 'release' : 'keep'
    case 'on-purpose': return h.refs === 0 ? 'release' : 'defer'
    case 'expired': return h.refs === 0 && h.reservedUntil > 0 && policy.at > h.reservedUntil ? 'release' : 'keep'
    case 'owner-gone': return 'release'
  }
}

/**
 * Frees one hold, if `policy` still allows it now (checked on the chain, so a command that took it up meanwhile keeps it).
 * It is forgotten first (a heartbeat in flight then abandons its write), then the lock directory is renamed away if the
 * record is still its own. A release that cannot be confirmed keeps the hold, so the heartbeat goes on and it is tried again.
 */
const releaseHoldNow = async ($: EngineInterface, h: Hold, policy: ReleasePolicy, full = true, tries = true): Promise<ReleaseOutcome> => {
  const l = await layout($)
  const key = holdKey(h.who, h.id)
  if (s.holds.get(key) !== h) return 'released' // freed or lost already: not this session's any more
  switch (decide(h, policy)) {
    case 'keep': return 'kept'
    case 'defer': h.pinned = false; h.reservedUntil = 0; return 'deferred'
    case 'release': break
  }
  s.holds.delete(key)
  stopHeartbeatIfIdle()
  if (await freeOwnLock($, l, h.id, h.token, full, tries)) return 'released'
  if (!s.holds.has(key) && !s.ended) { s.holds.set(key, h); ensureHeartbeat($) }
  return 'failed'
}

const releaseHold = ($: EngineInterface, h: Hold, policy: ReleasePolicy, full = true, tries = true): Promise<ReleaseOutcome> =>
  serial(() => releaseHoldNow($, h, policy, full, tries))

// ---- acquiring a set ----------------------------------------------------------------------------------------------

/** Nothing was taken: who holds what was wanted, or why it could not be taken ('busy': not in time; the owner may queue). */
type Refused = { ok: false; held: HeldView[]; error?: string }
type SetResult = { ok: true; taken: string[] } | Refused

const busy = (): Refused => ({ ok: false, held: [], error: 'busy' })

type AcquireInfo = { hardware: string; reason: string; minutes: number; shared: boolean; /** The caller gave up: what was taken is given back. */ abandoned?: () => boolean }

/**
 * Runs `work` (lock work on this session's chain) and waits for it at most `ms` (a hook's budget is its own time, the wait
 * for this session's chain included): on time out the answer is "busy", and a result that still arrives is handed to
 * `undo`. A rejection is answered with its message. Fail closed.
 */
const within = <T extends { ok: boolean }>(
  $: EngineInterface, ms: number, work: (abandoned: () => boolean) => Promise<T>, onBusy: () => T, onError: (message: string) => T, undo: (late: T) => void,
): Promise<T> => {
  if (ms < 500) return Promise.resolve(onBusy())
  return new Promise<T>(resolve => {
    let over = false
    const timer = $.clock.after(ms, () => { over = true; resolve(onBusy()) })
    work(() => over).then(
      r => { if (!over) { timer.cancel(); resolve(r) } else undo(r) },
      (err: unknown) => { if (!over) { timer.cancel(); resolve(onError(messageOf(err))) } },
    )
  })
}

/** Waits for `work` at most `ms`; what is not done by then goes on without the caller. */
const settleWithin = ($: EngineInterface, work: Promise<unknown>, ms: number): Promise<void> => {
  if (ms < 300) return Promise.resolve()
  return new Promise<void>(resolve => {
    const timer = $.clock.after(ms, () => resolve())
    work.then(() => { timer.cancel(); resolve() }, () => { timer.cancel(); resolve() })
  })
}

/**
 * A waiter queued for AGING_MS keeps its place on all its resources even while it cannot run yet, so jobs that overlap
 * its set one by one cannot starve it; except against an owner that holds a lock it took on purpose (with the tool, or
 * kept for a background job) on any resource, or part of that set: such an owner may be what the waiter, or a holder
 * the waiter is behind, is waiting for, and holding it back could close a cycle (H holds gpu and needs cpu, J holds
 * disk-1 and waits for gpu, W waits for cpu and disk-1). `other` is always an owner of this session (the one acquiring,
 * or the one being polled for), so this session's holds are all there is to know about it.
 */
const claimsByAge = (w: Waiter, other: Who, now: number): boolean =>
  now - w.registeredAt > AGING_MS &&
  !w.resources.some(r => s.holds.has(holdKey(other, r))) &&
  ![...s.holds.values()].some(h => h.pinned && ownerKeyOf(h.who) === ownerKeyOf(other))

/** Whether a waiter could take its whole set now: each resource of it, but `except`, is free or its own (or covered by its owner's shared hold). */
const servable = async ($: EngineInterface, l: Layout, w: Waiter, now: number, except = ''): Promise<boolean> => {
  const who: Who = { sessionId: w.sessionId, agentId: w.agentId }
  for (const r of w.resources) {
    if (r === except || coveringHold(who, r)) continue
    const holder = holderOf(await snapshot($, resLayout(l, r)), now)
    if (holder && !(holder.sessionId === who.sessionId && holder.agentId === who.agentId)) return false
  }
  return true
}

/**
 * Takes every resource of `ids` for `who` or none: in the canonical order, so two sessions cannot wait on each other, and
 * with no hold-and-wait: when any is held by someone else, what was just taken is released again. A resource already
 * held by the owner (or covered by its main loop's shared hold) counts as held by the caller. A resource whose first live
 * waiter is another owner is not taken: that waiter is next in line for it. New holds join s.holds only once the whole
 * set is taken, so a parallel command never builds on one that is given back. Run on the chain.
 */
const acquireSetNow = async ($: EngineInterface, who: Who, ids: readonly string[], info: AcquireInfo): Promise<SetResult> => {
  const gen = generation
  const l = await layout($)
  const t0 = await $.clock.now()
  tick(t0)
  await sweepTombs($, l, t0)
  const wanted = sortIds(ids)
  const legacy = await legacyHolder($, l)
  if (legacy) return { ok: false, held: wanted.map(resource => ({ resource, holder: legacy })) }
  const list = await readWaitersSettled($, l, t0)
  if (list.kind === 'failed') return { ok: false, held: [], error: WAITERS_UNREADABLE }
  const waiters = list.waiters
  // The first live waiter of a resource that could be served now (everything else it waits for is free, or its own); one
  // that waits on a busy resource keeps no place on the idle ones, so it cannot hold them idle or deadlock a holder.
  const nextInLine = async (id: string): Promise<Waiter | undefined> => {
    for (const w of queueOf(waiters.filter(x => x.resources.includes(id)), t0).slice(0, QUEUE_SCAN)) {
      if (ownerKeyOf(w) === ownerKeyOf(who)) return undefined
      if (await servable($, l, w, t0, id) || claimsByAge(w, who, t0)) return w
    }
    return undefined
  }
  const taken: Hold[] = []
  const held: HeldView[] = []
  let error: string | undefined
  for (const id of wanted) {
    if (info.abandoned?.()) { error = 'abandoned'; break }
    const own = s.holds.get(holdKey(who, id))
    // The main loop's shared hold covers a subagent: nothing to take. An owner's own hold is taken again, which refreshes its record.
    if (!own && coveringHold(who, id)) continue
    const rl = resLayout(l, id)
    const head = own ? undefined : await nextInLine(id)
    if (held.length > 0 || error || head) {
      // Failing, or not first in line: only look, so the answer names every holder.
      const holder = holderOf(await snapshot($, rl), await $.clock.now())
      if (holder && !(holder.sessionId === who.sessionId && holder.agentId === who.agentId)) held.push({ resource: id, holder })
      else if (head) held.push({ resource: id, holder: null, queuedFor: head })
      continue
    }
    const attempt = await tryAcquire($, rl, who, id, info)
    if (attempt.acquired) {
      if (!own) taken.push({ id, who, token: attempt.token, refs: 0, pinned: false, shared: info.shared, reservedUntil: 0 })
    } else if (attempt.error) {
      error = attempt.error
    } else {
      held.push({ resource: id, holder: attempt.holder ?? unknownOwner(undefined, await $.clock.now()) })
    }
  }
  if (info.abandoned?.() && !error) error = 'abandoned'
  if (gen !== generation && !error) error = 'the session ended'
  if (held.length > 0 || error) {
    for (const h of taken) await freeOwnLock($, l, h.id, h.token)
    return { ok: false, held, error }
  }
  for (const h of taken) s.holds.set(holdKey(h.who, h.id), h)
  if (taken.length > 0) ensureHeartbeat($)
  return { ok: true, taken: taken.map(h => h.id) }
}

/** Gives back holds a caller no longer wants (its wait was given up): each only if nothing else uses it or pinned it. */
const giveBack = ($: EngineInterface, who: Who, ids: readonly string[]) => {
  for (const id of ids) {
    const h = s.holds.get(holdKey(who, id))
    if (h) void releaseHold($, h, { kind: 'idle' }).catch(() => undefined)
  }
}

/**
 * Puts an owner in line for a set (keeping its place if it is queued already) and starts polling for it. The owner is in
 * this session's line at once; its entry is written behind that (`written`), one write at a time, and a write that is
 * slow or fails is made again by the next poll.
 */
const queueOwner = async ($: EngineInterface, l: Layout, who: Who, ids: string[], hardware: string, reason: string, now: number): Promise<{ written: Promise<void> }> => {
  const key = ownerKeyOf(who)
  let registeredAt = s.waits.get(key)?.registeredAt
  if (registeredAt === undefined) {
    const list = await readWaitersSettled($, l, now)
    registeredAt = (list.kind === 'read' ? list.waiters.find(w => ownerKeyOf(w) === key)?.registeredAt : undefined) ?? now
  }
  const wait: Wait = { who, resources: ids, hardware, reason, registeredAt: s.waits.get(key)?.registeredAt ?? registeredAt, agentName: await agentNameOf($, who.agentId) }
  s.waits.set(key, wait)
  startPoll($)
  setStatus($)
  return { written: touchWaiter($, l, key, wait, now).catch(() => undefined) }
}

/** Queues an owner and waits for its entry to be written at most `ms`; the rest goes on behind the caller. */
const queueWithin = async ($: EngineInterface, l: Layout, who: Who, ids: string[], hardware: string, reason: string, now: number, ms: number): Promise<void> => {
  const q = await queueOwner($, l, who, ids, hardware, reason, now)
  await settleWithin($, q.written, ms)
}

/** Keeps a wait's entry fresh, unless it was dequeued or replaced meanwhile (a newer entry is never overwritten by an older one). */
const touchWaiter = ($: EngineInterface, l: Layout, key: string, wait: Wait, now: number): Promise<void> => waiterSerial(async () => {
  if (s.waits.get(key) === wait) await writeWaiter($, l, waiterRecord(wait, now))
})

// ---- waiting and waking -------------------------------------------------------------------------------------------

/** Wake the waiting session: a note to a turn that is running, a prompt to one that is idle (or that ended meanwhile). */
const wake = async ($: EngineInterface, resources: string[]) => {
  if (s.mainTurn) {
    await note($, freedNote(resources))
    // The turn may have ended while the note was being stored, and then nothing reads it until the next prompt.
    if (!s.mainTurn) { try { await $.prompt.submit({ text: freedPrompt(resources) }) } catch { /* the note stands */ } }
    return
  }
  try { await $.prompt.submit({ text: freedPrompt(resources) }) } catch { await note($, freedNote(resources)) }
}

/** Whether a subagent's loop may be running: false only when the engine lists it as ended. */
const agentRunning = async ($: EngineInterface, agentId: string): Promise<boolean> => {
  try {
    const found = (await $.agent.list()).find(a => a.id === agentId)
    // An agent the engine no longer lists is unknown, not ended: the reservation then simply expires if unused.
    return found === undefined || !['completed', 'failed', 'killed'].includes(found.status)
  } catch { return true }
}

/** Tells the owner its set is reserved: the main loop through a note or prompt, a subagent through a message to its running loop. */
const deliver = async ($: EngineInterface, wait: Wait) => {
  if (wait.who.agentId === '') { await wake($, wait.resources); return }
  try { await $.session.send({ to: { agentId: wait.who.agentId }, text: freedNote(wait.resources) }) } catch { /* the reservation alone suffices: its next command uses it */ }
}

/** Whether the waiter is first among the live waiters of every resource it wants, so a large set is not overtaken forever. */
const isHeadOfAll = async ($: EngineInterface, l: Layout, all: readonly Waiter[], me: Waiter, now: number): Promise<boolean> => {
  for (const r of me.resources) {
    for (const w of queueOf(all.filter(x => x.resources.includes(r)), now).slice(0, QUEUE_SCAN)) {
      if (ownerKeyOf(w) === ownerKeyOf(me)) break
      if (await servable($, l, w, now) || claimsByAge(w, { sessionId: me.sessionId, agentId: me.agentId }, now)) return false // a waiter ahead that could run (or has waited long) goes first
    }
  }
  return true
}

/** Takes a waiter's set for it as a reservation, on the chain: pinned until used or until it expires. */
const reserveFor = ($: EngineInterface, wait: Wait, now: number): Promise<SetResult> => serial(async () => {
  const got = await acquireSetNow($, wait.who, wait.resources, { hardware: wait.hardware, reason: wait.reason, minutes: DEFAULT_EXPECTED_MIN, shared: false })
  if (!got.ok) return got
  for (const id of wait.resources) {
    const h = s.holds.get(holdKey(wait.who, id))
    if (h && h.refs === 0 && !h.pinned) { h.pinned = true; h.reservedUntil = now + STALE_MS }
  }
  return got
})

/** One poll for one wait: reserve its set when it is first in line and all of it is free, else refresh its entry. */
const pollWait = async ($: EngineInterface, l: Layout, all: readonly Waiter[], legacy: Owner | null, key: string, wait: Wait, now: number) => {
  const me = waiterRecord(wait, now)
  const queue = all.some(w => ownerKeyOf(w) === key) ? all : [...all, me]
  let free = legacy === null
  for (const id of wait.resources) {
    if (!free) break
    if (coveringHold(wait.who, id)) continue
    free = holderOf(await snapshot($, resLayout(l, id)), now) === null
  }
  if (!free || !(await isHeadOfAll($, l, queue, me, now))) { await touchWaiter($, l, key, wait, now); return }
  // First in line for all of it and all of it is free: take it for this owner, as a reservation, then tell it.
  if (wait.who.agentId && !(await agentRunning($, wait.who.agentId))) { await dequeue($, l, key, wait); return } // the subagent ended: nothing to reserve for
  const got = await reserveFor($, wait, now)
  if (!got.ok) { await touchWaiter($, l, key, wait, now); return }
  if (s.waits.get(key) !== wait || (wait.who.agentId && !(await agentRunning($, wait.who.agentId)))) {
    // It was dequeued, or it ended, while its set was being taken: give back what was reserved for it.
    for (const id of wait.resources) {
      const h = s.holds.get(holdKey(wait.who, id))
      if (h && h.reservedUntil > 0) await releaseHold($, h, { kind: 'expired', at: Number.MAX_SAFE_INTEGER })
    }
    await dequeue($, l, key, wait)
    return
  }
  await dequeue($, l, key, wait)
  toast($, `The hardware lock is free (${wait.resources.join(', ')}) and reserved for you (Hardware Lock).`, 8000)
  await deliver($, wait)
}

const pollOnce = async ($: EngineInterface) => {
  if (s.polling || s.waits.size === 0 || s.ended) return
  s.polling = true
  const gen = generation
  try {
    const l = await layout($)
    const now = await $.clock.now()
    tick(now)
    const list = await readWaitersSettled($, l, now)
    if (list.kind === 'failed') return // the list cannot be read now: nobody is taken out of line; the next poll looks again
    const legacy = await legacyHolder($, l)
    for (const [key, wait] of [...s.waits]) {
      if (gen !== generation) return
      await pollWait($, l, list.waiters, legacy, key, wait, now)
    }
    if (s.waits.size === 0) stopPoll()
    setStatus($)
    await sweepTombs($, l, now)
  } catch { /* the next poll tries again */ } finally {
    s.polling = false
  }
}

const startPoll = ($: EngineInterface) => {
  if (!s.poll && !s.ended) s.poll = $.clock.every(POLL_MS, () => { void pollOnce($) })
}

// ---- the tool -----------------------------------------------------------------------------------------------------

type ToolInput = {
  action?: unknown; resources?: unknown; hardware?: unknown; reason?: unknown; expectedMinutes?: unknown; shareWithSubagents?: unknown
}

const toolInputOf = (e: object): ToolInput => {
  const f = fieldsOf(e)
  return { action: f.get('action'), resources: f.get('resources'), hardware: f.get('hardware'), reason: f.get('reason'), expectedMinutes: f.get('expectedMinutes'), shareWithSubagents: f.get('shareWithSubagents') }
}

const answer = (value: Record<string, unknown>) => ({ result: JSON.stringify(value) })

const whoOf = async ($: EngineInterface, agentId: unknown): Promise<Who> =>
  ({ sessionId: await $.session.id(), agentId: typeof agentId === 'string' ? agentId : '' })

const holderView = (resource: string, o: Owner, now: number) => ({
  resource, sessionId: o.sessionId, agentId: o.agentId || undefined, hardware: o.hardware, reason: o.reason,
  expectedEndAt: new Date(o.expectedEndAt).toISOString(), expectedMinutesLeft: Math.max(Math.round((o.expectedEndAt - now) / 60_000), 0),
})

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' && v.trim() ? [v] : [])

const validIds = (): string[] => {
  const disks = s.disks.map(d => d.id)
  return [...BASE_RESOURCES, ...disks, ...(disks.includes(UNMAPPED_DISK_ID) ? [] : [UNMAPPED_DISK_ID])]
}

const labelOf = (id: string): string =>
  s.disks.find(d => d.id === id)?.label ?? (id === UNMAPPED_DISK_ID ? 'paths on no listed disk (one shared lock)' : id)

/** The resource ids a call names: `resources` (ids and aliases), else the 0.1.x `hardware` label. */
const wanted = async ($: EngineInterface, input: ToolInput): Promise<{ ids: string[]; unknown: string[] }> => {
  const l = await layout($)
  const cwd = await sessionCwd($)
  const named = strings(input.resources)
  const tokens = named.length > 0 ? named : typeof input.hardware === 'string' && input.hardware.trim() ? legacyResources(input.hardware) : []
  return resolveResources(tokens, s.disks, cwd, l.isWindows)
}

/** Takes a set with the tool, on the chain, and pins what the owner holds of it there, so nothing frees it in between. */
const acquirePinned = ($: EngineInterface, who: Who, ids: readonly string[], info: AcquireInfo): Promise<SetResult> => serial(async () => {
  const res = await acquireSetNow($, who, ids, info)
  if (!res.ok) return res
  for (const id of ids) {
    const h = coveringHold(who, id)
    if (h && h.who.agentId === who.agentId) { h.pinned = true; h.reservedUntil = 0; h.shared = h.shared || info.shared }
  }
  return res
})

/** After a take with the tool: the queue entry goes when what it waited for is now held; acquiring something else leaves it in line. */
const leaveQueueFor = ($: EngineInterface, l: Layout, who: Who, ids: readonly string[], now: number): Promise<void> => waiterSerial(async () => {
  const key = ownerKeyOf(who)
  const local = s.waits.get(key)?.resources
  const resources = local ?? (await readWaiters($, l, now)).find(w => ownerKeyOf(w) === key)?.resources
  if (resources && resources.every(r => ids.includes(r))) {
    s.waits.delete(key)
    await dropWaiter($, l, who)
  }
})

const acquire = async ($: EngineInterface, who: Who, input: ToolInput, ms = 6_000) => {
  const want = await wanted($, input)
  if (want.unknown.length > 0) return answer({ acquired: false, error: `unknown resource(s): ${want.unknown.join(', ')}`, resources: validIds(), note: 'Use resource ids (cpu, ram, gpu, vram, device, disk-<id>), or aliases such as "disk:D:" or "disk" (the disk of the working directory).' })
  if (want.ids.length === 0) return answer({ acquired: false, error: 'name the resources to acquire', resources: validIds() })
  const l = await layout($)
  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  const asked = Number(input.expectedMinutes)
  const minutes = Number.isFinite(asked) && asked > 0 ? Math.min(asked, MAX_EXPECTED_MIN) : DEFAULT_EXPECTED_MIN
  const hardware = (typeof input.hardware === 'string' && input.hardware.trim()) || want.ids.join(', ')
  const shared = input.shareWithSubagents === true && who.agentId === ''
  const info = { hardware, reason, minutes, shared }
  const res = await within<SetResult>($, ms, abandoned => acquirePinned($, who, want.ids, { ...info, abandoned }), busy,
    message => ({ ok: false, held: [], error: message }),
    late => { if (late.ok) for (const id of late.taken) { const h = s.holds.get(holdKey(who, id)); if (h) void releaseHold($, h, { kind: 'on-purpose' }).catch(() => undefined) } })
  const now = await $.clock.now()
  tick(now)
  if (res.ok) {
    // The lock is held from here on: what follows is bookkeeping and advice, and cannot turn the answer into a failure.
    const problems: string[] = []
    try { await leaveQueueFor($, l, who, want.ids, now) } catch (err) { problems.push(`the queue entry could not be updated (${messageOf(err)})`) }
    if (s.waits.size === 0) stopPoll()
    setStatus($)
    let warnings: string[] = []
    try { warnings = loadWarnings(await readNow($, l, want.ids), want.ids, cfg.th) } catch { /* the check is advisory */ }
    return answer({
      acquired: true, resources: want.ids, expectedMinutes: minutes,
      sharedWithSubagents: shared || undefined,
      loadWarnings: warnings.length > 0 ? warnings : undefined,
      problems: problems.length > 0 ? problems : undefined,
      note: 'Release it with action "release" as soon as the run is done; it is also released when this session ends.',
    })
  }
  if (res.error === 'busy') {
    // Other lock work of this session held it up: queue the owner as a refused command would be, so it is told when it is reserved.
    await queueWithin($, l, who, want.ids, hardware, reason, now, QUEUE_WRITE_WAIT_MS)
    return answer({ acquired: false, queued: true, error: 'busy', note: 'The lock could not be checked in time (other locks are being taken). Nothing was taken and this owner is queued: it will be told when all of the resources are reserved for it; do other ready work meanwhile.' })
  }
  if (res.error) return answer({ acquired: false, error: res.error, note: 'The lock could not be taken: do not wait for it; tell the user.' })
  const key = ownerKeyOf(who)
  await queueWithin($, l, who, want.ids, hardware, reason, now, QUEUE_WRITE_WAIT_MS)
  let ahead = -1
  try { ahead = queueOf((await readWaiters($, l, now)).filter(w => w.resources.some(r => want.ids.includes(r))), now).findIndex(w => ownerKeyOf(w) === key) } catch { /* the place is not known now */ }
  return answer({
    acquired: false,
    holders: res.held.map(h => h.holder ? holderView(h.resource, h.holder, now) : { resource: h.resource, queuedFor: { sessionId: h.queuedFor?.sessionId, agentId: h.queuedFor?.agentId || undefined, reason: h.queuedFor?.reason } }),
    queued: true,
    waitersAhead: Math.max(ahead, 0),
    note: 'Nothing was taken (all of the resources or none). Do other ready work meanwhile. This session is queued and will be told when all of them are free; do not poll and do not run the heavy command.',
  })
}

type ReleaseReport = { released: string[]; problems: string[]; error?: string }

const releaseFor = async ($: EngineInterface, who: Who, named: string[]): Promise<ReleaseReport> => {
  // The main loop frees its subagents' locks too; a subagent frees only its own.
  const mine = [...s.holds.values()].filter(h => (who.agentId ? ownerKeyOf(h.who) === ownerKeyOf(who) : h.who.sessionId === who.sessionId))
  let targets = mine.filter(h => h.pinned)
  const problems: string[] = []
  if (named.length > 0) {
    const r = resolveResources(named, s.disks, await sessionCwd($), (await layout($)).isWindows)
    if (r.unknown.length > 0) return { released: [], problems: [], error: `unknown resource(s): ${r.unknown.join(', ')}` }
    targets = []
    for (const id of r.ids) {
      const h = mine.find(x => x.id === id)
      if (!h) problems.push(`${id}: not held by this owner`)
      else if (!h.pinned) problems.push(`${id}: in use by a running command; it is released when that command ends`)
      else targets.push(h)
    }
  }
  const released: string[] = []
  for (const h of targets) {
    const outcome = await releaseHold($, h, { kind: 'on-purpose' })
    switch (outcome) {
      case 'released': released.push(h.id); break
      case 'deferred': problems.push(`${h.id}: in use by a running command; it is released when that command ends`); break
      case 'kept': problems.push(`${h.id}: still in use`); break
      case 'failed': problems.push(`${h.id}: could not remove the lock directory`); break
    }
  }
  setStatus($)
  return { released, problems }
}

const release = async ($: EngineInterface, who: Who, input: ToolInput) => {
  const r = await releaseFor($, who, strings(input.resources))
  if (r.error) return answer({ released: [], error: r.error, resources: validIds() })
  return answer({ released: r.released, problems: r.problems.length > 0 ? r.problems : undefined, note: r.released.length === 0 && r.problems.length === 0 ? 'This owner holds nothing it took explicitly.' : undefined })
}

type ResourceRow = { id: string; label: string; holder: Owner | null; isStale: boolean; waiters: Waiter[] }

const statusOf = async ($: EngineInterface, who: Who) => {
  const l = await layout($)
  const now = await $.clock.now()
  tick(now)
  const all = await readWaiters($, l, now)
  const legacy = await legacyHolder($, l)
  const rows: ResourceRow[] = []
  for (const id of validIds()) {
    const snap = await snapshot($, resLayout(l, id))
    rows.push({ id, label: labelOf(id), holder: holderOf(snap, now), isStale: staleNow(snap, now), waiters: queueOf(all.filter(w => w.resources.includes(id)), now) })
  }
  const readings = await readNow($, l, ['cpu', 'ram', 'gpu', 'vram'])
  return { l, now, rows, legacy, readings, who }
}

const rowView = (r: ResourceRow, who: Who, now: number) => ({
  resource: r.id, label: r.label !== r.id ? r.label : undefined,
  held: Boolean(r.holder), heldByYou: Boolean(r.holder && r.holder.sessionId === who.sessionId && r.holder.agentId === who.agentId && s.holds.has(holdKey(who, r.id))),
  holder: r.holder ? holderView(r.id, r.holder, now) : undefined,
  waiters: r.waiters.map(w => ({ sessionId: w.sessionId, agentId: w.agentId || undefined, resources: w.resources, reason: w.reason, waitingMinutes: Math.round((now - w.registeredAt) / 60_000) })),
})

// ---- the locks pane ------------------------------------------------------------------------------------------------

const PANE_REFRESH_MS = 5_000
const pane = { timer: null as Timer | null, busy: false, again: false }

/** Reads the locks again and redraws the pane; a call while one runs makes it run once more after. Nothing while the pane is closed. */
async function refreshPane($: EngineInterface): Promise<void> {
  if (!pane.timer) return
  if (pane.busy) { pane.again = true; return }
  pane.busy = true
  try {
    do {
      pane.again = false
      let v: LockView
      try { v = await paneView($) } catch (err) { v = { at: await $.clock.now(), rows: [], legacy: '', error: messageOf(err) } }
      await showLocks($, v)
    } while (pane.again)
  } catch { /* the next tick tries again */ } finally { pane.busy = false }
}

function startPane($: EngineInterface): void {
  if (!pane.timer) pane.timer = $.clock.every(PANE_REFRESH_MS, () => { void refreshPane($) })
  void refreshPane($)
}

function stopPane(): void { pane.timer?.cancel(); pane.timer = null }

async function openPane($: EngineInterface): Promise<string> {
  const opened = await $.ui.open({ id: PANE, title: PANE_TITLE })
  startPane($)
  return opened.isPlaced ? 'Hardware locks pane opened.' : `Hardware locks pane opened; it is not shown yet (${opened.reason ?? 'no room'}).`
}

/** What the locks pane shows: every resource, its holder (session and subagent) and its queue. No load readings. */
async function paneView($: EngineInterface): Promise<LockView> {
  const l = await layout($)
  const me = await $.session.id()
  const now = await $.clock.now()
  tick(now)
  const all = await readWaiters($, l, now)
  const legacy = await legacyHolder($, l)
  // Where this session's subagents stand; another session's are not ours to ask about.
  const statuses = new Map<string, string>()
  try { for (const a of await $.agent.list()) statuses.set(a.id, a.status) } catch { /* no agent list */ }
  const ownerOf = async (o: { sessionId: string; agentId: string; agentName?: string; unreadable?: boolean }): Promise<PaneOwner> => ({
    sessionId: o.sessionId, isThisSession: o.sessionId === me, agentId: o.agentId,
    agentName: o.agentName ?? (o.sessionId === me ? await agentNameOf($, o.agentId) : undefined) ?? '',
    agentStatus: o.sessionId === me && o.agentId ? statuses.get(o.agentId) ?? '' : '',
    unreadable: o.unreadable,
  })
  const rows: LockView['rows'] = []
  for (const id of validIds()) {
    const snap = await snapshot($, resLayout(l, id))
    const holder = holderOf(snap, now)
    let mode = ''
    let canRelease = false
    if (holder && holder.sessionId === me) {
      const h = s.holds.get(holdKey({ sessionId: holder.sessionId, agentId: holder.agentId }, id))
      mode = !h ? '' : h.reservedUntil > 0 ? 'reserved, not used yet' : h.refs > 0 ? 'a command is running' : h.pinned ? 'taken with the tool or by a background job' : ''
      canRelease = Boolean(h && h.pinned && h.refs === 0 && h.token === holder.token)
    }
    rows.push({
      id, label: labelOf(id), isStale: staleNow(snap, now),
      holder: holder ? {
        ...(await ownerOf(holder)), hardware: holder.hardware, reason: holder.reason, shared: holder.shared, mode, canRelease,
        heldMinutes: Math.max(Math.round((now - holder.acquiredAt) / 60_000), 0), endsInMinutes: Math.round((holder.expectedEndAt - now) / 60_000),
      } : null,
      waiters: await Promise.all(queueOf(all.filter(w => w.resources.includes(id)), now).map(async w => ({
        ...(await ownerOf(w)), reason: w.reason, resources: w.resources, waitingMinutes: Math.max(Math.round((now - w.registeredAt) / 60_000), 0),
      }))),
    })
  }
  return { at: now, rows, legacy: legacy ? holderText(legacy, now) : '', error: '' }
}

const TOOL_DESCRIPTION =
  'Machine-wide leases for the hardware heavy local jobs compete for, shared by every Claude Code session on this computer. Resources: cpu, ram, gpu, vram, device (attached boards, phones, emulator USB) and one lock per physical disk (disk-<id>; aliases "disk:D:", "disk:/mnt/x", "disk" for the disk of the working directory, "disks", "all"). ' +
  'Benchmarks, GPU and training jobs, stress tests, emulators, flashing, disk-heavy copies and archives, and builds and full test suites are locked automatically by a hook around Bash and PowerShell: a foreground command takes what it needs and releases it when it ends, a background command keeps it until you release it, and a command whose resources are held by another owner waits a few seconds, then is refused with the holders named and its owner queued: the hardware is reserved for the owner when it frees, so retry the command later (a subagent should do other ready work meanwhile). ' +
  'Call this tool with action "acquire" (resources, reason, expectedMinutes) for a long run that spans several commands, or to queue for resources that are held: all of the resources are taken or none, and when none are taken the session is queued and told when all are free (do other ready work, do not poll). ' +
  'Action "release" (optional resources) frees what you took; locks are also released when the session ends and taken over if the holder stops responding. Action "status" shows every resource, its holder and waiters, the disks found and live load readings. ' +
  'Each agent owns its own locks; acquire with shareWithSubagents: true for a main-loop run that subagents carry out. The old "hardware" label still works and maps to resources.'

const TOOL_SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['acquire', 'release', 'status'], description: 'acquire before a long run or to queue, release when it is done, status to look.' },
    resources: { type: 'array', items: { type: 'string' }, description: 'acquire/release: resource ids or aliases: cpu, ram, gpu, vram, device, disk-<id>, "disk:D:", "disk" (disk of the working directory), "disks", "all". Release defaults to everything this agent took.' },
    hardware: { type: 'string', description: 'acquire: a short label of the run (shown to others); an old-style label without resources maps to resources.' },
    reason: { type: 'string', description: 'acquire: what the run is, a short sentence (shown to waiting sessions).' },
    expectedMinutes: { type: 'number', minimum: 1, description: `acquire: how long you expect to hold it, in minutes (default ${DEFAULT_EXPECTED_MIN}).` },
    shareWithSubagents: { type: 'boolean', description: 'acquire, main loop only: its subagents are covered by these locks too (default: each agent owns its own).' },
  },
  required: ['action'],
}

// ---- the command --------------------------------------------------------------------------------------------------

const commandText = async ($: EngineInterface, args: string, origin: string): Promise<string> => {
  const who: Who = { sessionId: await $.session.id(), agentId: '' }
  const [word = '', ...rest] = args.trim().split(/\s+/).filter(Boolean)
  const verb = word.toLowerCase()
  const l = await layout($)
  if (verb === 'release') {
    const out = await releaseFor($, who, rest)
    if (out.error) return `Nothing released: ${out.error}.`
    return out.released.length > 0 ? `Released ${out.released.join(', ')}.` : `Nothing released${out.problems.length > 0 ? `: ${out.problems.join('; ')}` : ''}.`
  }
  if (verb === 'break') {
    if (!TYPED_ORIGINS.has(origin)) return '/hwlock break is for the person at the keyboard: it was refused because it did not come from a typed prompt.'
    const r = rest.length > 0 ? resolveResources(rest, s.disks, await sessionCwd($), l.isWindows) : { ids: validIds(), unknown: [] as string[] }
    if (r.unknown.length > 0) return `Unknown resource(s): ${r.unknown.join(', ')}.`
    const cleared: string[] = []
    for (const id of r.ids) {
      const rl = resLayout(l, id)
      if (!(await exists($, rl.lock))) continue
      for (const h of [...s.holds.values()].filter(x => x.id === id)) s.holds.delete(holdKey(h.who, id))
      if (await releaseLock($, rl)) cleared.push(id)
    }
    if (rest.length === 0 && (await exists($, l.lock)) && (await releaseLock($, l))) cleared.push('the 0.1.x lock')
    stopHeartbeatIfIdle()
    setStatus($)
    return cleared.length > 0 ? `Cleared ${cleared.join(', ')}. Their holders learn on their next heartbeat that they lost them; a run already started is not stopped.` : 'Nothing was held; nothing to clear.'
  }
  if (verb === 'pane') return openPane($)
  if (verb !== '' && verb !== 'status') return `"${args.trim()}" is not a Hardware Lock command: use status, pane, release [resources] or break [resources].`
  await detectDisks($, l, true)
  const st = await statusOf($, who)
  const lines = ['Hardware Lock']
  for (const r of st.rows) {
    const mineHere = r.holder ? s.holds.has(holdKey({ sessionId: r.holder.sessionId, agentId: r.holder.agentId }, r.id)) && r.holder.sessionId === who.sessionId : false
    const holder = r.holder ? `${mineHere ? 'held by THIS session' : 'held'}: ${holderText(r.holder, st.now)}` : r.isStale ? 'free (a stale holder is present and will be taken over)' : 'free'
    lines.push(`${r.id.padEnd(9)} ${holder}`)
    for (const [i, w] of r.waiters.entries()) lines.push(`  waiter ${i + 1}: session ${w.sessionId}${w.agentId ? ` (agent ${w.agentId})` : ''} for ${w.resources.join(', ')}${w.reason ? ` (${w.reason})` : ''}${w.notifiedAt ? ', woken' : ''}`)
  }
  if (st.legacy) lines.push(`0.1.x lock held by ${holderText(st.legacy, st.now)}: it stands for every resource`)
  lines.push(`disks     ${s.disks.map(d => `${d.id} = ${d.label}`).join('; ')}${s.disksFailed ? ' (detection failed)' : ''}`)
  lines.push(`load      ${readingsLine(st.readings)} (advisory; notes appear below ${cfg.th.minFreeRamPercent}% free RAM, ${cfg.th.minFreeVramMiB} MiB free VRAM, above ${cfg.th.maxCpuPercent}% CPU)`)
  lines.push(`options   enforce=${cfg.enforce} lockBuilds=${cfg.builds ? 'on' : 'off'} rules=${cfg.rules.compiled.length}${cfg.invalid.length ? ` (${cfg.invalid.length} invalid ignored)` : ''}`)
  lines.push(`root      ${l.root}`)
  return lines.join('\n')
}

// ---- the shell guard ----------------------------------------------------------------------------------------------

/** A disk the detection has not listed yet (a letter it did not know): known by its id until the next detection. */
const placeholderDisk = (id: string): Disk => {
  const letter = /^disk-([A-Z])$/.exec(id)?.[1]
  return { id, label: letter ? `${letter}: (not detected yet)` : id, letters: letter ? [letter] : [], mounts: [], media: 'unknown media' }
}

/** What a command needs: nothing, a set of resources, or not known (the classification or the disk lookup failed). */
type Need =
  | { kind: 'none' }
  | { kind: 'needs'; ids: string[]; labels: string; buildOnly: boolean }
  | { kind: 'unclassified'; error: string }
  | { kind: 'unresolved'; error: string; labels: string }

/** The disk locks in the lock folder now: what sessions hold, under whatever ids their detections gave them. */
const diskLocksPresent = async ($: EngineInterface, l: Layout): Promise<string[]> => {
  try { return (await $.fs.list(l.locks)).filter(x => x.kind === 'dir' && (x.name === FALLBACK_DISK.id || x.name.startsWith('disk-'))).map(x => x.name) } catch { return [] }
}

/**
 * The disk ids a command needs. A letter no detection listed locks as its own disk, and the detection is run again (not
 * more than every 5 minutes). Sessions whose detection failed lock every disk as one (FALLBACK_DISK) while others lock
 * each disk: so a session without a detection also takes every disk lock present, and a session with one also takes the
 * one-for-all lock when it is present; all or none, as always.
 */
const disksFor = async ($: EngineInterface, l: Layout, command: string, cwd: string, withCwd: boolean): Promise<string[]> => {
  const disks = resolveDisks(command, cwd, s.disks, l.isWindows, withCwd)
  if (disks.length === 0) return disks
  const unknown = disks.filter(id => !s.disks.some(d => d.id === id) && id !== FALLBACK_DISK.id && id !== UNMAPPED_DISK_ID)
  if (unknown.length > 0) {
    for (const id of unknown) s.disks.push(placeholderDisk(id))
    const now = await $.clock.now()
    if (l.isWindows && !s.detection && now - s.lastDetect > REDETECT_MS) void detectDisks($, l, true)
  }
  const present = await diskLocksPresent($, l)
  const extra = s.disksFailed ? present.filter(id => id !== FALLBACK_DISK.id) : present.filter(id => id === FALLBACK_DISK.id)
  return [...new Set([...disks, ...extra])]
}

const needFor = async ($: EngineInterface, command: string): Promise<Need> => {
  let c: ReturnType<typeof classify>
  try { c = classify(command, cfg.rules, { builds: cfg.builds }) } catch (err) { return { kind: 'unclassified', error: messageOf(err) } }
  if (c.isExempt || (c.resources.length === 0 && !c.wantsDisk)) return { kind: 'none' }
  const labels = c.labels.join(', ')
  try {
    const l = await layout($)
    const disks = c.wantsDisk ? await disksFor($, l, command, await sessionCwd($), c.wantsCwdDisk) : []
    return { kind: 'needs', ids: sortIds([...c.resources, ...disks]), labels, buildOnly: c.buildOnly }
  } catch (err) {
    return { kind: 'unresolved', error: messageOf(err), labels }
  }
}

/** One hold a command uses, and whether it is to be pinned once the command has run (a background job keeps it). */
type Claim = { hold: Hold; pinAfter: boolean }

/** Counts the command on each hold it uses. A reservation made for this owner is used now: it is no longer one. Synchronous: call it where no release can interleave. */
const claimHolds = (who: Who, ids: readonly string[], background: boolean): Claim[] | null => {
  const holds = ids.map(id => coveringHold(who, id))
  if (holds.some(h => h === undefined)) return null
  return holds.filter((h): h is Hold => h !== undefined).map(h => {
    h.refs++
    const own = h.who.agentId === who.agentId
    if (own && h.reservedUntil > 0) { h.reservedUntil = 0; h.pinned = false }
    return { hold: h, pinAfter: background && own && !h.pinned }
  })
}

/** The command ended: its count is taken off each hold (pinned first when it ran as a background job), and a hold nobody uses is freed. */
const unclaim = ($: EngineInterface, claims: readonly Claim[], ran: boolean): Promise<unknown>[] => {
  const frees: Promise<unknown>[] = []
  for (const c of claims) {
    if (ran && c.pinAfter) c.hold.pinned = true
    c.hold.refs = Math.max(c.hold.refs - 1, 0)
    if (c.hold.refs === 0 && !c.hold.pinned && s.holds.get(holdKey(c.hold.who, c.hold.id)) === c.hold) frees.push(releaseHold($, c.hold, { kind: 'idle' }))
  }
  return frees
}

type ClaimResult = { ok: true; claims: Claim[] } | Refused

/** Takes what the command lacks and counts it on every hold it uses, all on the chain, so no release frees a hold in between. */
const claimOnChain = ($: EngineInterface, who: Who, ids: readonly string[], background: boolean, info: AcquireInfo): Promise<ClaimResult> => serial(async () => {
  const missing = ids.filter(id => !coveringHold(who, id))
  if (missing.length > 0) {
    const res = await acquireSetNow($, who, missing, info)
    if (!res.ok) return res
  }
  if (info.abandoned?.()) { giveBack($, who, missing); return busy() }
  const claims = claimHolds(who, ids, background)
  return claims ? { ok: true, claims } : { ok: false, held: [], error: 'a hold was lost while it was taken' }
})

/** The hook's own clock, read from `next`: what is left of its budget, and whether the dispatch was given up. */
type Budget = { left: () => number; aborted: () => boolean }

/**
 * The locks a command needs, for this command: at once when the owner holds them all, else taken on the chain within
 * what is left of the budget, waiting a little (never past the budget) while they are busy. Fail closed.
 */
const claimFor = async ($: EngineInterface, who: Who, ids: readonly string[], background: boolean, info: AcquireInfo, budget: Budget): Promise<ClaimResult> => {
  const now = claimHolds(who, ids, background)
  if (now) return { ok: true, claims: now }
  const attempt = async (): Promise<ClaimResult> => {
    const res = await within<ClaimResult>($, budget.left() - 1_500, abandoned => claimOnChain($, who, ids, background, { ...info, abandoned }),
      busy, message => ({ ok: false, held: [], error: message }),
      late => { if (late.ok) void Promise.all(unclaim($, late.claims, false)).catch(() => undefined) })
    if (res.ok && budget.aborted()) {
      // The dispatch was given up while this took the locks: nobody will use or release them.
      void Promise.all(unclaim($, res.claims, false)).catch(() => undefined)
      return busy()
    }
    return res
  }
  let res = await attempt()
  let waited = 0
  while (!res.ok && !res.error && waited < IN_HOOK_WAIT_MS && budget.left() > IN_HOOK_SAFE_MS) {
    await $.clock.sleep(IN_HOOK_POLL_MS)
    waited += IN_HOOK_POLL_MS
    res = await attempt()
  }
  return res
}

/** The refusal of a command whose locks were not had; the owner is queued for them unless queueing cannot help. */
const refusal = async ($: EngineInterface, who: Who, ids: readonly string[], labels: string, command: string, res: Refused, budget: Budget): Promise<string> => {
  if (res.error && res.error !== 'busy') return `${TAG} This command needs ${ids.join(', ')} but the lock could not be taken (${res.error}).`
  // A subagent whose own main loop holds it cannot be helped by queueing: the main loop has to share or release.
  const ownMain = who.agentId !== '' && res.held.some(h => h.holder && h.holder.sessionId === who.sessionId && h.holder.agentId === '')
  const agent = who.agentId !== ''
  const missing = sortIds(ids.filter(id => !coveringHold(who, id)))
  if (!ownMain) {
    try { await queueWithin($, await layout($), who, missing.length > 0 ? missing : [...ids], labels, command.slice(0, 120), await $.clock.now(), 0) } catch { /* the refusal stands */ }
  }
  if (res.error === 'busy') {
    return `${TAG} The hardware lock was busy and could not be checked in time for this command (it needs ${ids.join(', ')}). ${agent ? 'You are queued: do other ready work and retry this command later (hardware_lock status shows the queue).' : 'This session is queued for it (hardware_lock status shows the queue): do other ready work and retry the command later; do not run it another way.'}`
  }
  return denyHeld(`${labels}: ${ids.join(', ')}`, res.held, await $.clock.now(), { agent, queued: !ownMain, ownMain })
}

/** The advisory notes a command runs with: a loaded machine, and for a background job the lock it keeps. */
const notesFor = async ($: EngineInterface, who: Who, ids: readonly string[], buildOnly: boolean, claims: readonly Claim[], background: boolean): Promise<string[]> => {
  const notes: string[] = []
  if (!buildOnly) {
    try {
      const found = loadWarnings(await readNow($, await layout($), ids), [...ids], cfg.th)
      if (found.length > 0) notes.push(`${TAG} Load check before running (${ids.join(', ')}): ${found.join('; ')}. The run goes ahead; its timing or success may suffer.`)
    } catch { /* the check is advisory */ }
  }
  // The holds that are this owner's own: those it can release (a main loop's shared hold is the main loop's to release).
  const kept = claims.filter(c => c.hold.who.agentId === who.agentId).map(c => c.hold.id)
  if (background && kept.length > 0) {
    notes.push(`${TAG} This background command holds the hardware lock for ${kept.join(', ')} until you call hardware_lock with action "release" (or the session ends): release it when the job finishes.`)
  }
  return notes
}

/** The shell command a tool call runs, when it is a Bash or PowerShell call with a command. */
const shellCallOf = (e: { tool: unknown; agentId?: unknown }): { command: string; background: boolean; agentId: unknown } | null => {
  if (!SHELLS.has(String(e.tool))) return null
  const f = fieldsOf(e)
  const command = f.get('command')
  if (typeof command !== 'string') return null
  return { command, background: f.get('run_in_background') === true || isDetached(command), agentId: e.agentId }
}

/** Runs one start-up step; a failure is shown and the other steps still run. */
const step = async ($: EngineInterface, what: string, work: () => Promise<void>) => {
  try { await work() } catch (err) { toast($, `Hardware Lock could not ${what} (${messageOf(err)}).`, 15_000) }
}

export const register: Register = (on, options) => {
  // A second register in the same module (a reload): the old timers stop, and lock work still running gives back what it takes.
  s.heartbeat?.cancel(); s.poll?.cancel(); s.ticker?.cancel()
  generation++
  s = freshState()
  layoutCache = null
  agentNames.clear()
  stopPane()
  pane.busy = false
  registerPane(on)
  const enforce = String(options.enforce ?? 'deny')
  cfg.enforce = enforce === 'warn' || enforce === 'off' ? enforce : 'deny'
  cfg.builds = String(options.lockBuilds ?? 'on') !== 'off'
  const user = parseUserRules(String(options.resourcePatterns ?? ''))
  cfg.rules = compileRules(user.rules)
  cfg.invalid = user.invalid
  cfg.lockRoot = String(options.lockRoot ?? '').trim()
  cfg.th = {
    minFreeRamPercent: numberOption(options.minFreeRamPercent, 10),
    minFreeVramMiB: numberOption(options.minFreeVramMiB, 1024),
    maxCpuPercent: numberOption(options.maxCpuPercent, 90),
  }

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    s.ended = false
    s.cwd = e.cwd
    await step($, 'register its tool', async () => {
      const registered = await $.tool.register({ name: 'hardware_lock', description: TOOL_DESCRIPTION, inputSchema: TOOL_SCHEMA, isDeferred: false })
      if (registered && typeof registered.tool === 'string' && registered.tool) s.toolName = registered.tool
    })
    await step($, 'register /hwlock', async () => {
      await $.command.register({
        name: COMMAND,
        description: 'Hardware Lock: status shows every resource lock, its holder and waiters, the disks and the load; pane opens a live pane of who holds and waits for each lock, subagents included; release [resources] frees this session\'s locks; break [resources] force-clears locks held by OTHER sessions (user-only escape hatch)',
        argumentHint: '[status | pane | release [resources] | break [resources]]',
        immediate: true,
      })
    })
    await step($, 'start', async () => {
      const now = await $.clock.now()
      s.ticker?.cancel()
      tick(now)
      s.ticker = $.clock.every(POLL_MS, () => { void (async () => { await $.session.id(); tick(await $.clock.now()) })().catch(() => {}) })
    })
    await step($, 'start', async () => {
      const l = await layout($)
      const me = await $.session.id()
      const now = await $.clock.now()
      // The first disk detection runs in the background: until it is done a drive letter locks as its own disk.
      void detectDisks($, l, false)
      // A reload or resume of the same session: pick up what its main loop held or waited for.
      const who: Who = { sessionId: me, agentId: '' }
      let names: string[] = []
      try { names = (await $.fs.list(l.locks)).filter(x => x.kind === 'dir').map(x => x.name) } catch { /* no locks yet */ }
      for (const id of names) {
        const snap = await snapshot($, resLayout(l, id))
        if (snap.owner && snap.owner.sessionId === me && snap.owner.agentId === '' && holderOf(snap, now)) {
          s.holds.set(holdKey(who, id), { id, who, token: snap.owner.token, refs: 0, pinned: true, shared: snap.owner.shared, reservedUntil: 0 })
        }
      }
      if (s.holds.size > 0) ensureHeartbeat($)
      const list = await readWaitersSettled($, l, now)
      for (const w of list.kind === 'read' ? list.waiters : []) {
        if (w.sessionId === me && w.agentId === '' && !w.notifiedAt && w.resources.length > 0) {
          s.waits.set(ownerKeyOf(w), { who, resources: w.resources, hardware: w.hardware, reason: w.reason, registeredAt: w.registeredAt, agentName: w.agentName })
          startPoll($)
        }
      }
      if (l.rejected) toast($, `Hardware Lock ignored the lockRoot option "${l.rejected}": it must be an absolute local path. Using ${l.root}.`, 15_000)
    })
    setStatus($)
    // A reload while the pane stayed open: keep it up to date.
    try { if ((await $.ui.panes()).some(p => p.id === PANE)) startPane($) } catch { /* no surface */ }
    if (cfg.invalid.length) toast($, `Hardware Lock ignored ${cfg.invalid.length} invalid resourcePatterns entr${cfg.invalid.length === 1 ? 'y' : 'ies'}.`, 12_000)
    return r
  })

  // The end gets little time, so it does one rename per lock this session holds (each only if the record is its own, all
  // at once) and one file write per waiter entry, marking it dead; tombstones are swept by whoever comes next. Lock work
  // still running when it comes gives back what it takes (the generation moves on), and no timer starts again.
  on('session.end', async ($, e, next) => {
    const mine = [...s.holds.values()].filter(h => h.who.sessionId === e.sessionId)
    const waits = [...s.waits.values()]
    generation++
    s.ended = true
    s.heartbeat?.cancel(); s.heartbeat = null
    stopPoll()
    s.holds.clear()
    s.waits.clear()
    // A clear ends the conversation but not the process: its ticker goes on.
    if (e.reason !== 'clear') { s.ticker?.cancel(); s.ticker = null; stopPane() }
    try {
      const l = await layout($)
      await Promise.all(mine.map(async h => {
        const rl = resLayout(l, h.id)
        const owner = await readOwner($, rl.owner)
        if (owner && owner.token === h.token) await releaseLock($, rl, false, false)
      }))
      await Promise.all(waits.map(async w => {
        const path = waiterPath(l, ownerKeyOf(w.who))
        const file = (await exists($, path)) ? parseWaiter(String(await $.fs.read(path))) : null
        if (file) await writeWaiter($, l, { ...file, heartbeatAt: 0 })
      }))
    } catch { /* ending anyway; a lock left behind goes stale and is taken over */ }
    return next(e)
  })

  // The pane's Refresh and Release buttons. Release frees one lock this session took on purpose (with the tool, for a
  // background job, or reserved for it); a lock a running command uses is freed when that command ends.
  on('ui.press', { plugin: PLUGIN, requestId: PANE }, async ($, e, next) => {
    if (e.element === REFRESH_KEY) { void refreshPane($); return { element: e.element } }
    if (!e.element.startsWith(RELEASE_PREFIX)) return next(e)
    const [agentId = '', id = ''] = e.element.slice(RELEASE_PREFIX.length).split('|')
    const h = s.holds.get(holdKey({ sessionId: await $.session.id(), agentId }, id))
    if (h && h.pinned) {
      const outcome = await releaseHold($, h, { kind: 'on-purpose' })
      const text = outcome === 'released' ? `Released ${id} (Hardware Lock).` : outcome === 'deferred' ? `${id} is in use by a running command: it is released when that command ends (Hardware Lock).` : `Could not release ${id} (Hardware Lock).`
      toast($, text, 5000)
    } else {
      toast($, `${id} is not held by this session on purpose any more (Hardware Lock).`, 5000)
    }
    setStatus($)
    return { element: e.element }
  })

  on('ui.close', async ($, e, next) => {
    if (e.id === PANE) stopPane()
    return next(e)
  })

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) s.mainTurn = e.turnId
    return next(e)
  })

  // A subagent's turn is one run of its loop: when it completes, the subagent holds nothing and waits for nothing, whatever
  // it left running or queued. (turn.complete, not agent.report: engines before 2.1.335 have no agent.report and refuse
  // to load a module that hooks it.)
  on('turn.complete', ($, e, next) => {
    if (e.agentId === undefined) s.mainTurn = ''
    // Detached: the end is not held up by this session's chain of lock work, and the hook's budget is not spent on it.
    else void releaseAgent($, e.agentId).catch(() => { /* its locks go stale and are taken over */ })
    return next(e)
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    try { return { text: await commandText($, e.args, e.origin.kind) } } catch (err) { return { text: `Hardware Lock failed: ${messageOf(err)}` } }
  })

  on('tool.call', async ($, e, next) => {
    // The model's tool, answered here.
    if (String(e.tool) === s.toolName) {
      const input = toolInputOf(e)
      try {
        const who = await whoOf($, e.agentId)
        switch (input.action) {
          case 'acquire': return await acquire($, who, input, Math.max((next.budget?.remainingMs ?? 8_500) - 1_000, 500))
          case 'release': return await release($, who, input)
          case 'status': {
            const st = await statusOf($, who)
            return answer({
              resources: st.rows.map(r => rowView(r, who, st.now)),
              legacyLock: st.legacy ? holderView('all', st.legacy, st.now) : undefined,
              disks: s.disks.map(d => ({ id: d.id, label: d.label })), disksDetected: !s.disksFailed,
              load: readingsLine(st.readings),
            })
          }
          default: return answer({ error: 'action must be "acquire", "release" or "status"' })
        }
      } catch (err) {
        return answer({ error: `hardware lock failed: ${messageOf(err)}` })
      }
    }

    // Heavy-looking shell commands need what they compete for. Subagents hold their own locks unless the main loop shared its own.
    const call = cfg.enforce === 'off' ? null : shellCallOf(e)
    if (!call) return next(e)
    const need = await needFor($, call.command)
    const withContext = (ran: Awaited<ReturnType<typeof next>>, notes: string[]) =>
      ran.deny !== undefined || ran.isError === true || notes.length === 0 ? ran : { ...ran, context: [...(ran.context ?? []), ...notes] }
    switch (need.kind) {
      case 'none': return next(e)
      case 'unclassified':
        // Whether it is heavy is not known: it runs, and the model is told it ran without a lock.
        return withContext(await next(e), [`${TAG} The hardware lock could not classify this command (${need.error}); it ran without a lock. If it is a heavy hardware run, take the locks with hardware_lock first.`])
      case 'unresolved':
        if (cfg.enforce === 'warn') return withContext(await next(e), [warnUnlocked(need.labels)])
        return { deny: `${TAG} The hardware lock could not be checked (${need.error}); this command looks like ${need.labels || 'a heavy run'} and is not run without it.` }
      case 'needs': break
    }
    const { ids, labels, buildOnly } = need
    if (cfg.enforce === 'warn') return withContext(await next(e), [warnUnlocked(`${labels}: ${ids.join(', ')}`)])

    const who = await whoOf($, call.agentId)
    const info: AcquireInfo = { hardware: labels, reason: call.command.slice(0, 120), minutes: DEFAULT_EXPECTED_MIN, shared: false }
    // Every wait here counts against the hook's 10 s budget; a hook that overran it would let the command run unlocked.
    // So each take is given what is left minus a margin, and when there is none the command is refused (fail closed).
    const budget: Budget = { left: () => next.budget?.remainingMs ?? 0, aborted: () => next.signal?.aborted === true }
    let got: ClaimResult
    try {
      got = await claimFor($, who, ids, call.background, info, budget)
    } catch (err) {
      return { deny: `${TAG} The hardware lock could not be checked (${messageOf(err)}); this command needs ${ids.join(', ')}.` }
    }
    if (!got.ok) return { deny: await refusal($, who, ids, labels, call.command, got, budget) }
    const claims = got.claims
    const notes = await notesFor($, who, ids, buildOnly, claims, call.background)
    let ran = false
    try {
      const result = await next(e)
      ran = result.deny === undefined && result.isError !== true
      return withContext(result, ran ? notes : [])
    } finally {
      // A background job that did not run (refused, failed or thrown) keeps nothing: its holds are freed like a foreground command's.
      const frees = unclaim($, claims, ran)
      if (frees.length > 0) await settleWithin($, Promise.all(frees), (next.budget?.remainingMs ?? 0) - 1_500)
      setStatus($)
    }
  })
}

/** Frees everything a subagent holds and takes it out of the queue: it has ended. */
const releaseAgent = async ($: EngineInterface, agentId: string) => {
  const l = await layout($)
  for (const h of [...s.holds.values()].filter(x => x.who.agentId === agentId)) await releaseHold($, h, { kind: 'owner-gone' })
  for (const [key, w] of [...s.waits]) {
    if (w.who.agentId === agentId) await dequeue($, l, key, w)
  }
  if (s.waits.size === 0) stopPoll()
  setStatus($)
}
