import type { EngineInterface, Register, Timer } from 'claude-code'

import {
  AGING_MS, QUEUE_SCAN, DEFAULT_EXPECTED_MIN, HEARTBEAT_MS, MAX_EXPECTED_MIN, POLL_MS, RENAME_RETRY_MS, RENAME_TRIES, STALE_MS, TAG, TICK_GAP_MS, TOMB_SWEEP_MS,
  denyHeld, freedNote, freedPrompt, holderText, isStale, layoutOf, mkdirArgv, moveArgv, ownerKeyOf, parseOwner, parseWaiter,
  queueOf, removeDirArgv, removeFileArgv, safeId, unknownOwner, waiterPath, warnUnlocked,
} from './logic'
import type { HeldView, Layout, Owner, Waiter, Who } from './logic'
import {
  BASE_RESOURCES, DETECT_LSBLK, DETECT_WINDOWS, FALLBACK_DISK, NVIDIA_SMI, READ_WINDOWS,
  NET_DISK_ID, classify, compileRules, isDetached, legacyResources, loadWarnings, parseLsblk, parseNvidiaSmi, parseProc, parseUserRules, parseWindowsDisks,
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

/** One lease this session holds, for one owner (the session's main loop or one of its subagents). */
type Hold = {
  id: string
  who: Who
  token: string
  /** Foreground commands using it now; an automatic hold is released when this drops to 0 and it is not pinned. */
  refs: number
  /** Taken with the tool, or kept for a background command: released only by release or the end of the session. */
  pinned: boolean
  /** The main loop's hold covers its subagents too. */
  shared: boolean
  /** A queued owner's set was taken for it: until then (epoch ms) it may use it, else it is released. 0: not a reservation. */
  reservedUntil: number
}

type Wait = { who: Who; resources: string[]; hardware: string; reason: string }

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
  /** Acquisitions of this session run one at a time, so parallel commands see each other's holds. */
  chain: Promise.resolve() as Promise<unknown>,
  toolName: TOOL,
  disks: [] as Disk[],
  disksFailed: false,
  lastDetect: 0,
  cwd: '',
  sys: null as { at: number; data: Readings } | null,
  gpu: null as { at: number; data: Readings } | null,
  /** A disk detection is running. */
  detecting: false,
})

let s = freshState()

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
const serial = <T>(work: () => Promise<T>): Promise<T> => {
  const turn = s.chain.then(work, work)
  s.chain = turn.catch(() => undefined)
  return turn
}
const numberOption = (v: unknown, fallback: number): number => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : fallback }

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

const exists = async ($: EngineInterface, path: string): Promise<boolean> => {
  try { return await $.fs.exists(path) } catch { return false }
}

/** Runs `argv`; a failure while `isLost` is false is taken as transient (a scanner holding the file) and retried. */
const retry = async ($: EngineInterface, argv: string[], isLost: () => Promise<boolean>): Promise<boolean> => {
  for (let i = 0; i < RENAME_TRIES; i++) {
    if (await run($, argv)) return true
    if (await isLost()) return false
    if (i < RENAME_TRIES - 1) { try { await $.clock.sleep(RENAME_RETRY_MS) } catch { /* the wait was cut short */ } }
  }
  return false
}

/** Renames the lock directory to `tomb`; false when it is gone or could not be moved. */
const moveLock = ($: EngineInterface, l: Layout, tomb: string, tries = true): Promise<boolean> =>
  tries
    ? retry($, moveArgv(l.lock, tomb, l.isWindows), async () => !(await exists($, l.lock)))
    : run($, moveArgv(l.lock, tomb, l.isWindows))

type Snapshot = { exists: boolean; owner: Owner | null; mtime?: number }

const readOwner = async ($: EngineInterface, path: string): Promise<Owner | null> => {
  try { return parseOwner(String(await $.fs.read(path))) } catch { return null }
}

const snapshot = async ($: EngineInterface, l: Layout): Promise<Snapshot> => {
  if (!(await exists($, l.lock))) return { exists: false, owner: null }
  const owner = await readOwner($, l.owner)
  let mtime: number | undefined
  try { mtime = (await $.fs.stat(l.lock)).mtimeMs } catch { /* directory vanished */ }
  return { exists: true, owner, mtime }
}

/**
 * Notes that this session is alive and running. A tick that arrives long after the last one means the machine slept
 * (every heartbeat on it looks old, the holders' own included): no lock is judged stale for STALE_MS after it.
 */
const tick = (now: number) => {
  if (s.lastTick > 0 && now - s.lastTick > TICK_GAP_MS) s.suspectUntil = now + STALE_MS
  s.lastTick = now
}

/** Whether a lock may be judged stale now: not for STALE_MS after a gap in this session's own ticks. */
const canJudge = (now: number): boolean => {
  tick(now)
  return now >= s.suspectUntil
}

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
      const back = await readOwner($, l.owner)
      if (back?.token === token) return { acquired: true, token }
      return { acquired: false, holder: back }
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

/** The 0.1.x single lock, while a session of that version holds it with a fresh heartbeat: it stands for every resource. Never written. */
const legacyHolder = async ($: EngineInterface, l: Layout): Promise<Owner | null> => {
  const snap = await snapshot($, l)
  return holderOf(snap, await $.clock.now())
}

// ---- waiters ----------------------------------------------------------------------------------------------------

const readWaiters = async ($: EngineInterface, l: Layout, now: number): Promise<Waiter[]> => {
  let names: string[] = []
  try { names = (await $.fs.list(l.waiters)).filter(e => e.kind === 'file' && e.name.endsWith('.json')).map(e => e.name) } catch { return [] }
  const out: Waiter[] = []
  for (const name of names) {
    try {
      const w = parseWaiter(String(await $.fs.read(`${l.waiters}/${name}`)))
      if (!w) continue
      if (now - w.heartbeatAt > WAITER_GARBAGE_MS) await run($, removeFileArgv(`${l.waiters}/${name}`, l.isWindows))
      else out.push(w)
    } catch { /* gone meanwhile */ }
  }
  return out
}

const writeWaiter = ($: EngineInterface, l: Layout, w: Waiter) => $.fs.write(waiterPath(l, ownerKeyOf(w)), JSON.stringify(w, null, 2))
const dropWaiter = async ($: EngineInterface, l: Layout, who: Who) => {
  const path = waiterPath(l, ownerKeyOf(who))
  if (await exists($, path)) await run($, removeFileArgv(path, l.isWindows))
}

// ---- disks and readings -------------------------------------------------------------------------------------------

/** Detects the physical disks (cached 12 hours in the store; `force` looks again). A failure leaves one lock for all disks. */
const loadDisks = async ($: EngineInterface, l: Layout, force: boolean): Promise<void> => {
  const now = await $.clock.now()
  s.lastDetect = now
  if (!force) {
    try {
      const cached = (await $.store.get('disks')) as { at?: number; disks?: Disk[]; failed?: boolean } | undefined
      if (cached && Array.isArray(cached.disks) && cached.disks.length > 0 && typeof cached.at === 'number' && now - cached.at < DISK_CACHE_MS) {
        s.disks = cached.disks
        s.disksFailed = cached.failed === true
        return
      }
    } catch { /* no store: detect */ }
  }
  const out = l.isWindows
    ? await runOut($, ['powershell', '-NoProfile', '-NonInteractive', '-Command', DETECT_WINDOWS], 20_000)
    : await runOut($, DETECT_LSBLK, 10_000)
  const found = out === null ? null : l.isWindows ? parseWindowsDisks(out) : parseLsblk(out)
  s.disksFailed = found === null
  s.disks = found ?? [FALLBACK_DISK]
  // Network shares have no physical disk to look at: one lock stands for all of them.
  if (found && l.isWindows && !found.some(d => d.id === NET_DISK_ID)) s.disks = [...found, { id: NET_DISK_ID, label: 'network drives and shares (one shared lock)', letters: [], mounts: [], media: 'network' }]
  try { await $.store.set('disks', { at: now, disks: s.disks, failed: s.disksFailed }) } catch { /* not cached */ }
  if (s.disksFailed) toast($, 'Hardware Lock could not detect the disks: all disk jobs share one lock (Hardware Lock).', 12_000)
}

const sessionCwd = async ($: EngineInterface): Promise<string> => {
  try { return await $.session.cwd() } catch { return s.cwd }
}

/** Live readings of what the needs touch, each cached 10 seconds; a reading that cannot be had is left out. */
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

const beat = async ($: EngineInterface) => {
  try {
    tick(await $.clock.now())
    const l = await layout($)
    const gone: Hold[] = []
    const expired: Hold[] = []
    const at = await $.clock.now()
    for (const h of [...s.holds.values()]) {
      if (h.reservedUntil > 0 && at > h.reservedUntil && h.refs === 0) { expired.push(h); continue }
      const rl = resLayout(l, h.id)
      const snap = await snapshot($, rl)
      if (s.holds.get(holdKey(h.who, h.id)) !== h) continue // released while this beat was reading
      if (!isMine(snap.owner, h.who, h.id)) { gone.push(h); continue }
      const mine = snap.owner as Owner
      const ok = await placeOwner($, rl, { ...mine, heartbeatAt: await $.clock.now() },
        async () => s.holds.get(holdKey(h.who, h.id)) === h && isMine(await readOwner($, rl.owner), h.who, h.id))
      if (!ok && s.holds.get(holdKey(h.who, h.id)) === h && !isMine((await snapshot($, rl)).owner, h.who, h.id)) gone.push(h)
    }
    if (gone.length > 0) await lost($, gone)
    for (const h of expired) await releaseHold($, h)
  } catch { /* the next beat tries again; a lock stale for 2 minutes is taken over by others */ }
}

const ensureHeartbeat = ($: EngineInterface) => {
  if (!s.heartbeat) s.heartbeat = $.clock.every(HEARTBEAT_MS, () => { void beat($) })
}

/** Frees one hold: forgotten first (a heartbeat in flight then abandons its write), then the lock directory is renamed away if the record is still its own. */
const releaseHoldNow = async ($: EngineInterface, h: Hold, full = true, tries = true): Promise<boolean> => {
  s.holds.delete(holdKey(h.who, h.id))
  stopHeartbeatIfIdle()
  const l = await layout($)
  const rl = resLayout(l, h.id)
  const owner = await readOwner($, rl.owner)
  if (!owner || owner.token !== h.token) return true
  return releaseLock($, rl, full, tries)
}

const releaseHold = ($: EngineInterface, h: Hold, full = true, tries = true): Promise<boolean> => serial(() => releaseHoldNow($, h, full, tries))

// ---- acquiring a set ----------------------------------------------------------------------------------------------

type SetResult = { ok: true; taken: string[] } | { ok: false; held: HeldView[]; error?: string }

/**
 * Takes every resource of `ids` for `who` or none: in the canonical order, so two sessions cannot wait on each other, and
 * with no hold-and-wait: when any is held by someone else, what was just taken is released again. A resource already
 * held by the owner (or covered by its main loop's shared hold) counts as held by the caller. A resource whose first live
 * waiter is another owner is not taken: that waiter is next in line for it.
 */
type AcquireInfo = { hardware: string; reason: string; minutes: number; shared: boolean; /** The caller gave up: what was taken is given back. */ abandoned?: () => boolean }

const acquireSet = ($: EngineInterface, who: Who, ids: readonly string[], info: AcquireInfo): Promise<SetResult> =>
  serial(() => acquireSetNow($, who, ids, info))

/**
 * acquireSet, but the caller waits at most `ms` (a hook's budget is wall time, the wait for this session's chain included):
 * on time out the answer is "busy" and the acquisition, if it still completes, is given back. Fail closed.
 */
const acquireWithin = ($: EngineInterface, who: Who, ids: readonly string[], info: AcquireInfo, ms: number): Promise<SetResult> => {
  if (ms < 500) return Promise.resolve({ ok: false, held: [], error: 'busy' })
  return new Promise<SetResult>(resolve => {
    let over = false
    const timer = $.clock.after(ms, () => { over = true; resolve({ ok: false, held: [], error: 'busy' }) })
    acquireSet($, who, ids, { ...info, abandoned: () => over }).then(
      r => { if (!over) { timer.cancel(); resolve(r) } },
      () => { if (!over) { timer.cancel(); resolve({ ok: false, held: [], error: 'failed' }) } },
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
 * disk-1 and waits for gpu, W waits for cpu and disk-1).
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

const acquireSetNow = async ($: EngineInterface, who: Who, ids: readonly string[], info: AcquireInfo): Promise<SetResult> => {
  const l = await layout($)
  const t0 = await $.clock.now()
  await sweepTombs($, l, t0)
  const wanted = sortIds(ids)
  const legacy = await legacyHolder($, l)
  if (legacy) return { ok: false, held: wanted.map(resource => ({ resource, holder: legacy })) }
  const waiters = await readWaiters($, l, t0)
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
      if (!own) {
        const hold: Hold = { id, who, token: attempt.token, refs: 0, pinned: false, shared: info.shared, reservedUntil: 0 }
        s.holds.set(holdKey(who, id), hold)
        taken.push(hold)
      }
    } else if (attempt.error) {
      error = attempt.error
    } else {
      held.push({ resource: id, holder: attempt.holder ?? unknownOwner(undefined, await $.clock.now()) })
    }
  }
  if (info.abandoned?.() && !error) error = 'abandoned'
  if (held.length > 0 || error) {
    for (const h of taken) await releaseHoldNow($, h)
    return { ok: false, held, error }
  }
  if (taken.length > 0) ensureHeartbeat($)
  return { ok: true, taken: taken.map(h => h.id) }
}

/** Puts an owner in line for a set (keeping its place if it is queued already) and starts polling for it. */
const queueOwner = async ($: EngineInterface, l: Layout, who: Who, ids: string[], hardware: string, reason: string, now: number): Promise<void> => {
  const key = ownerKeyOf(who)
  const existing = (await readWaiters($, l, now)).find(w => ownerKeyOf(w) === key)
  await writeWaiter($, l, { sessionId: who.sessionId, agentId: who.agentId, hardware, reason, resources: ids, registeredAt: existing?.registeredAt ?? now, heartbeatAt: now, agentName: await agentNameOf($, who.agentId) })
  s.waits.set(key, { who, resources: ids, hardware, reason })
  startPoll($)
  setStatus($)
}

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

const pollOnce = async ($: EngineInterface) => {
  if (s.polling || s.waits.size === 0) return
  s.polling = true
  try {
    const l = await layout($)
    const now = await $.clock.now()
    tick(now)
    const all = await readWaiters($, l, now)
    const legacy = await legacyHolder($, l)
    for (const [key, wait] of [...s.waits]) {
      const mine = all.find(w => ownerKeyOf(w) === key)
      if (!mine) { s.waits.delete(key); continue } // dequeued (acquired, or the file was removed)
      let free = legacy === null
      for (const id of wait.resources) {
        if (!free) break
        if (coveringHold(wait.who, id)) continue
        free = holderOf(await snapshot($, resLayout(l, id)), now) === null
      }
      if (free && (await isHeadOfAll($, l, all, mine, now))) {
        // First in line for all of it and all of it is free: take it for this owner, as a reservation, then tell it.
        if (wait.who.agentId && !(await agentRunning($, wait.who.agentId))) {
          // The subagent ended: nothing to reserve for.
          s.waits.delete(key)
          await dropWaiter($, l, wait.who)
          continue
        }
        const got = await acquireSet($, wait.who, wait.resources, { hardware: wait.hardware, reason: wait.reason, minutes: DEFAULT_EXPECTED_MIN, shared: false })
        if (got.ok && wait.who.agentId && (!s.waits.has(key) || !(await agentRunning($, wait.who.agentId)))) {
          // It ended while its set was being taken: give it back.
          for (const id of wait.resources) { const h = s.holds.get(holdKey(wait.who, id)); if (h) await releaseHold($, h) }
          s.waits.delete(key)
          await dropWaiter($, l, wait.who)
          continue
        }
        if (got.ok) {
          for (const id of wait.resources) {
            const h = s.holds.get(holdKey(wait.who, id))
            if (h) { h.pinned = true; h.reservedUntil = now + STALE_MS }
          }
          s.waits.delete(key)
          await dropWaiter($, l, wait.who)
          toast($, `The hardware lock is free (${wait.resources.join(', ')}) and reserved for you (Hardware Lock).`, 8000)
          await deliver($, wait)
          continue
        }
      }
      await writeWaiter($, l, { ...mine, heartbeatAt: now })
    }
    if (s.waits.size === 0) stopPoll()
    setStatus($)
    await sweepTombs($, l, now)
  } catch { /* the next poll tries again */ } finally {
    s.polling = false
  }
}

const startPoll = ($: EngineInterface) => {
  if (!s.poll) s.poll = $.clock.every(POLL_MS, () => { void pollOnce($) })
}

// ---- the tool -----------------------------------------------------------------------------------------------------

type ToolInput = {
  action?: unknown; resources?: unknown; hardware?: unknown; reason?: unknown; expectedMinutes?: unknown; shareWithSubagents?: unknown
}

const answer = (value: Record<string, unknown>) => ({ result: JSON.stringify(value) })

const whoOf = async ($: EngineInterface, e: { agentId?: unknown }): Promise<Who> =>
  ({ sessionId: await $.session.id(), agentId: typeof e.agentId === 'string' ? e.agentId : '' })

const holderView = (resource: string, o: Owner, now: number) => ({
  resource, sessionId: o.sessionId, agentId: o.agentId || undefined, hardware: o.hardware, reason: o.reason,
  expectedEndAt: new Date(o.expectedEndAt).toISOString(), expectedMinutesLeft: Math.max(Math.round((o.expectedEndAt - now) / 60_000), 0),
})

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' && v.trim() ? [v] : [])

const validIds = (): string[] => [...BASE_RESOURCES, ...s.disks.map(d => d.id)]

/** The resource ids a call names: `resources` (ids and aliases), else the 0.1.x `hardware` label. */
const wanted = async ($: EngineInterface, input: ToolInput): Promise<{ ids: string[]; unknown: string[] }> => {
  const l = await layout($)
  const cwd = await sessionCwd($)
  const named = strings(input.resources)
  const tokens = named.length > 0 ? named : typeof input.hardware === 'string' && input.hardware.trim() ? legacyResources(input.hardware) : []
  return resolveResources(tokens, s.disks, cwd, l.isWindows)
}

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
  const res = await acquireWithin($, who, want.ids, { hardware, reason, minutes, shared }, ms)
  const now = await $.clock.now()
  tick(now)
  if (res.ok) {
    for (const id of want.ids) {
      const h = coveringHold(who, id)
      if (h && h.who.agentId === who.agentId) { h.pinned = true; h.reservedUntil = 0; h.shared = h.shared || shared }
    }
    // The queue entry goes when what it waited for is now held; acquiring something else leaves it in line.
    const waiting = (await readWaiters($, l, now)).find(w => ownerKeyOf(w) === ownerKeyOf(who))
    if (waiting && waiting.resources.every(r => want.ids.includes(r))) {
      s.waits.delete(ownerKeyOf(who))
      await dropWaiter($, l, who)
    }
    if (s.waits.size === 0) stopPoll()
    setStatus($)
    const warnings = loadWarnings(await readNow($, l, want.ids), want.ids, cfg.th)
    return answer({
      acquired: true, resources: want.ids, expectedMinutes: minutes,
      sharedWithSubagents: shared || undefined,
      loadWarnings: warnings.length > 0 ? warnings : undefined,
      note: 'Release it with action "release" as soon as the run is done; it is also released when this session ends.',
    })
  }
  if (res.error === 'busy') {
    // Other lock work of this session held it up: queue the owner as a refused command would be, so it is told when it is reserved.
    await queueOwner($, l, who, want.ids, hardware, reason, now)
    return answer({ acquired: false, queued: true, error: 'busy', note: 'The lock could not be checked in time (other locks are being taken). Nothing was taken and this owner is queued: it will be told when all of the resources are reserved for it; do other ready work meanwhile.' })
  }
  if (res.error) return answer({ acquired: false, error: res.error, note: 'The lock could not be created: do not wait for it; tell the user.' })
  const key = ownerKeyOf(who)
  await queueOwner($, l, who, want.ids, hardware, reason, now)
  const ahead = queueOf((await readWaiters($, l, now)).filter(w => w.resources.some(r => want.ids.includes(r))), now).findIndex(w => ownerKeyOf(w) === key)
  return answer({
    acquired: false,
    holders: res.held.map(h => h.holder ? holderView(h.resource, h.holder, now) : { resource: h.resource, queuedFor: { sessionId: h.queuedFor?.sessionId, agentId: h.queuedFor?.agentId || undefined, reason: h.queuedFor?.reason } }),
    queued: true,
    waitersAhead: Math.max(ahead, 0),
    note: 'Nothing was taken (all of the resources or none). Do other ready work meanwhile. This session is queued and will be told when all of them are free; do not poll and do not run the heavy command.',
  })
}

const release = async ($: EngineInterface, who: Who, input: ToolInput) => {
  const named = strings(input.resources)
  // The main loop frees its subagents' locks too; a subagent frees only its own.
  const mine = [...s.holds.values()].filter(h => (who.agentId ? ownerKeyOf(h.who) === ownerKeyOf(who) : h.who.sessionId === who.sessionId))
  let targets = mine.filter(h => h.pinned)
  const problems: string[] = []
  if (named.length > 0) {
    const r = resolveResources(named, s.disks, await sessionCwd($), (await layout($)).isWindows)
    if (r.unknown.length > 0) return answer({ released: [], error: `unknown resource(s): ${r.unknown.join(', ')}`, resources: validIds() })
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
    if (await releaseHold($, h)) released.push(h.id)
    else problems.push(`${h.id}: could not remove the lock directory`)
  }
  setStatus($)
  return answer({ released, problems: problems.length > 0 ? problems : undefined, note: released.length === 0 && problems.length === 0 ? 'This owner holds nothing it took explicitly.' : undefined })
}

type ResourceRow = { id: string; label: string; holder: Owner | null; isStale: boolean; waiters: Waiter[] }

const statusOf = async ($: EngineInterface, who: Who) => {
  const l = await layout($)
  const now = await $.clock.now()
  const all = await readWaiters($, l, now)
  const legacy = await legacyHolder($, l)
  const rows: ResourceRow[] = []
  const labelOf = (id: string) => s.disks.find(d => d.id === id)?.label ?? id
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
      try { v = await paneView($) } catch (err) { v = { at: await $.clock.now(), rows: [], legacy: '', error: err instanceof Error ? err.message : String(err) } }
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
  const all = await readWaiters($, l, now)
  const legacy = await legacyHolder($, l)
  // Where this session's subagents stand; another session's are not ours to ask about.
  const statuses = new Map<string, string>()
  try { for (const a of await $.agent.list()) statuses.set(a.id, a.status) } catch { /* no agent list */ }
  const ownerOf = async (o: { sessionId: string; agentId: string; agentName?: string }): Promise<PaneOwner> => ({
    sessionId: o.sessionId, isThisSession: o.sessionId === me, agentId: o.agentId,
    agentName: o.agentName ?? (o.sessionId === me ? await agentNameOf($, o.agentId) : undefined) ?? '',
    agentStatus: o.sessionId === me && o.agentId ? statuses.get(o.agentId) ?? '' : '',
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
      id, label: s.disks.find(d => d.id === id)?.label ?? id, isStale: staleNow(snap, now),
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
    const out = JSON.parse(String((await release($, who, { resources: rest })).result)) as { released: string[]; problems?: string[]; note?: string }
    return out.released.length > 0 ? `Released ${out.released.join(', ')}.` : `Nothing released${out.problems ? `: ${out.problems.join('; ')}` : ''}.`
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
  await loadDisks($, l, true)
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

// ---- module -------------------------------------------------------------------------------------------------------

/** A disk the detection has not listed yet (a letter it did not know): known by its id until the next detection. */
const placeholderDisk = (id: string): Disk => {
  const letter = /^disk-([A-Z])$/.exec(id)?.[1]
  return { id, label: letter ? `${letter}: (not detected yet)` : id, letters: letter ? [letter] : [], mounts: [], media: 'unknown media' }
}

/** What a command needs: the resource ids, and what it was classified as. */
const needFor = async ($: EngineInterface, command: string, cwd: string): Promise<{ ids: string[]; labels: string; buildOnly: boolean }> => {
  const c = classify(command, cfg.rules, { builds: cfg.builds })
  if (c.isExempt || (c.resources.length === 0 && !c.wantsDisk)) return { ids: [], labels: '', buildOnly: false }
  const l = await layout($)
  const disks = c.wantsDisk ? resolveDisks(command, cwd, s.disks, l.isWindows, c.wantsCwdDisk) : []
  const unknown = disks.filter(id => !s.disks.some(d => d.id === id) && id !== 'disk')
  if (unknown.length > 0) {
    // A drive letter no detection listed: it locks as its own disk, and the detection is run again (not more than every 5 minutes).
    for (const id of unknown) s.disks.push(placeholderDisk(id))
    if (l.isWindows && !s.detecting && (await $.clock.now()) - s.lastDetect > REDETECT_MS) {
      s.detecting = true
      void loadDisks($, l, true).catch(() => undefined).finally(() => { s.detecting = false })
    }
  }
  return { ids: sortIds([...c.resources, ...disks]), labels: c.labels.join(', '), buildOnly: c.buildOnly }
}

/** Frees everything a subagent holds and takes it out of the queue: it has ended. */
const releaseAgent = async ($: EngineInterface, agentId: string) => {
  const l = await layout($)
  for (const h of [...s.holds.values()].filter(x => x.who.agentId === agentId)) await releaseHold($, h)
  for (const [key, w] of [...s.waits]) {
    if (w.who.agentId !== agentId) continue
    s.waits.delete(key)
    await dropWaiter($, l, w.who)
  }
  if (s.waits.size === 0) stopPoll()
  setStatus($)
}

export const register: Register = (on, options) => {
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
    try {
      s.cwd = e.cwd
      const registered = await $.tool.register({ name: 'hardware_lock', description: TOOL_DESCRIPTION, inputSchema: TOOL_SCHEMA, isDeferred: false })
      if (registered && typeof registered.tool === 'string' && registered.tool) s.toolName = registered.tool
      await $.command.register({
        name: COMMAND,
        description: 'Hardware Lock: status shows every resource lock, its holder and waiters, the disks and the load; pane opens a live pane of who holds and waits for each lock, subagents included; release [resources] frees this session\'s locks; break [resources] force-clears locks held by OTHER sessions (user-only escape hatch)',
        argumentHint: '[status | pane | release [resources] | break [resources]]',
        immediate: true,
      })
      const l = await layout($)
      const me = await $.session.id()
      const now = await $.clock.now()
      s.ticker?.cancel()
      tick(now)
      s.ticker = $.clock.every(POLL_MS, () => { void (async () => { await $.session.id(); tick(await $.clock.now()) })().catch(() => {}) })
      // The first disk detection runs in the background: until it is done a drive letter locks as its own disk.
      s.detecting = true
      void loadDisks($, l, false).catch(() => undefined).finally(() => { s.detecting = false })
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
      for (const w of await readWaiters($, l, now)) {
        if (w.sessionId === me && w.agentId === '' && !w.notifiedAt && w.resources.length > 0) {
          s.waits.set(ownerKeyOf(w), { who, resources: w.resources, hardware: w.hardware, reason: w.reason })
          startPoll($)
        }
      }
      setStatus($)
      // A reload while the pane stayed open: keep it up to date.
      try { if ((await $.ui.panes()).some(p => p.id === PANE)) startPane($) } catch { /* no surface */ }
      if (cfg.invalid.length) toast($, `Hardware Lock ignored ${cfg.invalid.length} invalid resourcePatterns entr${cfg.invalid.length === 1 ? 'y' : 'ies'}.`, 12_000)
      if (l.rejected) toast($, `Hardware Lock ignored the lockRoot option "${l.rejected}": it must be an absolute local path. Using ${l.root}.`, 15_000)
    } catch (err) {
      toast($, `Hardware Lock could not start (${err instanceof Error ? err.message : String(err)}).`, 15_000)
    }
    return r
  })

  // The end gets little time, so it does one rename per lock this session holds (each only if the record is its own, all
  // at once) and one file write per waiter entry, marking it dead; tombstones are swept by whoever comes next.
  on('session.end', async ($, e, next) => {
    const mine = [...s.holds.values()].filter(h => h.who.sessionId === e.sessionId)
    const waits = [...s.waits.values()]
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

  // A subagent that has ended holds nothing and waits for nothing, whatever it left running or queued.
  on('agent.report', async ($, e, next) => {
    // Detached: the report is not held up by this session's chain of lock work, and the hook's budget is not spent on it.
    void releaseAgent($, e.agentId).catch(() => { /* its locks go stale and are taken over */ })
    return next(e)
  })

  // The pane's Refresh and Release buttons. Release frees one lock this session took on purpose (with the tool, for a
  // background job, or reserved for it); a lock a running command uses is freed when that command ends.
  on('ui.press', { plugin: PLUGIN, requestId: PANE }, async ($, e, next) => {
    if (e.element === REFRESH_KEY) { void refreshPane($); return { element: e.element } }
    if (!e.element.startsWith(RELEASE_PREFIX)) return next(e)
    const [agentId = '', id = ''] = e.element.slice(RELEASE_PREFIX.length).split('|')
    const h = s.holds.get(holdKey({ sessionId: await $.session.id(), agentId }, id))
    if (h && h.pinned && h.refs === 0) {
      const ok = await releaseHold($, h)
      toast($, ok ? `Released ${id} (Hardware Lock).` : `Could not release ${id} (Hardware Lock).`, 5000)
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

  on('turn.complete', ($, e, next) => {
    if (e.agentId === undefined) s.mainTurn = ''
    return next(e)
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    try { return { text: await commandText($, e.args, e.origin.kind) } } catch (err) { return { text: `Hardware Lock failed: ${err instanceof Error ? err.message : String(err)}` } }
  })

  on('tool.call', async ($, e, next) => {
    // The model's tool, answered here.
    if (String(e.tool) === s.toolName) {
      const input = e as unknown as ToolInput
      try {
        const who = await whoOf($, e as { agentId?: unknown })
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
        return answer({ error: `hardware lock failed: ${err instanceof Error ? err.message : String(err)}` })
      }
    }

    // Heavy-looking shell commands need what they compete for. Subagents hold their own locks unless the main loop shared its own.
    if (cfg.enforce === 'off' || !SHELLS.has(String(e.tool))) return next(e)
    const input = e as unknown as { command?: unknown; run_in_background?: unknown; agentId?: unknown }
    if (typeof input.command !== 'string') return next(e)
    const command = input.command
    let ids: string[] = []
    let labels = ''
    let buildOnly = false
    try {
      const need = await needFor($, command, await sessionCwd($))
      ids = need.ids
      labels = need.labels
      buildOnly = need.buildOnly
    } catch { return next(e) /* cannot classify: a hook that fails does not block */ }
    if (ids.length === 0) return next(e)

    const withContext = (ran: Awaited<ReturnType<typeof next>>, notes: string[]) =>
      ran.deny !== undefined || ran.isError === true || notes.length === 0 ? ran : ({ ...ran, context: [...(ran.context ?? []), ...notes] } as typeof ran)

    if (cfg.enforce === 'warn') return withContext(await next(e), [warnUnlocked(`${labels}: ${ids.join(', ')}`)])

    const who = await whoOf($, input)
    const background = input.run_in_background === true || isDetached(command)
    const missing = ids.filter(id => !coveringHold(who, id))
    const info = { hardware: labels, reason: command.slice(0, 120), minutes: DEFAULT_EXPECTED_MIN, shared: false }
    if (missing.length > 0) {
      // Every wait here counts against the hook's 10 s budget; a hook that overran it would let the command run unlocked.
      // So each take is given what is left minus a margin, and when there is none the command is refused (fail closed).
      const left = () => (next.budget?.remainingMs ?? 0) - 1_500
      const attempt = async (): Promise<SetResult> => {
        const res = await acquireWithin($, who, missing, info, left())
        if (res.ok && next.signal?.aborted) {
          // The dispatch was given up while this took the locks: nobody will use or release them.
          for (const id of res.taken) { const h = s.holds.get(holdKey(who, id)); if (h && h.refs === 0 && !h.pinned) void releaseHold($, h).catch(() => undefined) }
          return { ok: false, held: [], error: 'busy' }
        }
        return res
      }
      let res: SetResult
      try {
        res = await attempt()
        // Busy: wait a little (never past the budget), then refuse and queue.
        let waited = 0
        while (!res.ok && !res.error && waited < IN_HOOK_WAIT_MS && (next.budget?.remainingMs ?? 0) > IN_HOOK_SAFE_MS) {
          await $.clock.sleep(IN_HOOK_POLL_MS)
          waited += IN_HOOK_POLL_MS
          res = await attempt()
        }
      } catch (err) {
        return { deny: `${TAG} The hardware lock could not be checked (${err instanceof Error ? err.message : String(err)}); this command needs ${ids.join(', ')}.` }
      }
      if (!res.ok) {
        if (res.error && res.error !== 'busy') return { deny: `${TAG} This command needs ${ids.join(', ')} but the lock could not be taken (${res.error}).` }
        // A subagent whose own main loop holds it cannot be helped by queueing: the main loop has to share or release.
        const ownMain = who.agentId !== '' && res.held.some(h => h.holder && h.holder.sessionId === who.sessionId && h.holder.agentId === '')
        const agent = who.agentId !== ''
        if (!ownMain) {
          try { await queueOwner($, await layout($), who, sortIds(missing), labels, command.slice(0, 120), await $.clock.now()) } catch { /* the refusal stands */ }
        }
        if (res.error === 'busy') {
          return { deny: `${TAG} The hardware lock was busy and could not be checked in time for this command (it needs ${ids.join(', ')}). ${agent ? 'You are queued: do other ready work and retry this command later (hardware_lock status shows the queue).' : 'This session is queued for it (hardware_lock status shows the queue): do other ready work and retry the command later; do not run it another way.'}` }
        }
        return { deny: denyHeld(`${labels}: ${ids.join(', ')}`, res.held, await $.clock.now(), { agent, queued: !ownMain, ownMain }) }
      }
    }
    // What this command uses is counted, so a hold shared with a parallel command is released only by the last of them.
    // A reservation made for this owner is used now; after a foreground command it is released like any automatic hold.
    const used = ids.map(id => s.holds.get(holdKey(who, id))).filter((h): h is Hold => h !== undefined)
    for (const h of used) {
      h.refs++
      if (h.reservedUntil > 0) { h.reservedUntil = 0; h.pinned = background }
      else if (background) h.pinned = true
    }
    const notes: string[] = []
    if (!buildOnly) {
      try {
        const l = await layout($)
        const found = loadWarnings(await readNow($, l, ids), ids, cfg.th)
        if (found.length > 0) notes.push(`${TAG} Load check before running (${ids.join(', ')}): ${found.join('; ')}. The run goes ahead; its timing or success may suffer.`)
      } catch { /* the check is advisory */ }
    }
    if (background && used.length > 0) {
      notes.push(`${TAG} This background command holds the hardware lock for ${used.map(h => h.id).join(', ')} until you call hardware_lock with action "release" (or the session ends): release it when the job finishes.`)
    }
    try {
      return withContext(await next(e), notes)
    } finally {
      const frees: Promise<unknown>[] = []
      for (const h of used) {
        h.refs--
        if (h.refs <= 0 && !h.pinned && s.holds.get(holdKey(h.who, h.id)) === h) frees.push(releaseHold($, h))
      }
      if (frees.length > 0) await settleWithin($, Promise.all(frees), (next.budget?.remainingMs ?? 0) - 1_500)
      setStatus($)
    }
  })
}
