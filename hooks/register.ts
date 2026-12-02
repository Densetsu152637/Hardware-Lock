import type { EngineInterface, Register, Timer } from 'claude-code'

import {
  DEFAULT_EXPECTED_MIN, DENY_NO_LOCK, FREED_NOTE, FREED_PROMPT, HEARTBEAT_MS, MAX_EXPECTED_MIN, POLL_MS, RENAME_RETRY_MS, RENAME_TRIES,
  STALE_MS, TAG, TICK_GAP_MS, TOMB_SWEEP_MS, WARN_NO_LOCK,
  holderText, isHead, isStale, layoutOf, matchHeavy, mkdirArgv, moveArgv, parseOwner, parsePatterns, parseWaiter,
  queueOf, removeDirArgv, removeFileArgv, safeId, unknownOwner, waiterPath,
} from './logic'
import type { Layout, Owner, Waiter } from './logic'

// Hardware Lock: one machine-wide lease for heavy local runs. The lease is a directory created exclusively, so exactly
// one session wins; the holder keeps a heartbeat in the directory, and a waiting session's own mod polls it and wakes
// its session when it frees. No session ever messages another.

const PLUGIN = 'hardware-lock'
/** The name the engine gives the tool, until `$.tool.register` says otherwise. */
const TOOL = `mcp__${PLUGIN}__hardware_lock`
const COMMAND = 'hwlock'
const SHELLS = new Set(['Bash', 'PowerShell'])
/** A waiter file this old is garbage from a session that is gone, and is removed when seen. */
const WAITER_GARBAGE_MS = 10 * STALE_MS
/** The origins `/hwlock break` accepts: the person's own prompt at the terminal, over Remote Control, or through an SDK host such as the desktop app. */
const TYPED_ORIGINS = new Set(['composer', 'bridge', 'sdk'])

const freshState = () => ({
  /** The token of the lock this session holds ('' while it holds none). */
  token: '',
  /** Bumped whenever the hold ends, so a heartbeat already in flight knows it must not write. */
  gen: 0,
  held: false,
  heartbeat: null as Timer | null,
  /** This session is queued and polling. */
  waiting: false,
  poll: null as Timer | null,
  ticker: null as Timer | null,
  /** When this session last ran a timer or looked at the lock; a long gap means the machine slept. */
  lastTick: 0,
  /** Until then no lock is judged stale: after a sleep every heartbeat looks old, the holders' own included. */
  suspectUntil: 0,
  mainTurn: '',
  /** The poll is running now: a slow poll never overlaps the next. */
  polling: false,
  toolName: TOOL,
})

let s = freshState()

const cfg = { enforce: 'deny' as 'deny' | 'warn' | 'off', patterns: [] as RegExp[], invalid: [] as string[], lockRoot: '' }

const toast = ($: EngineInterface, text: string, timeoutMs = 8000) => {
  try { $.ui.toast(text, { timeoutMs }) } catch { /* a surface without toasts */ }
}

const note = async ($: EngineInterface, text: string) => {
  try {
    await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
  } catch { /* the engine refused the row */ }
}

const rand = () => Math.floor(Math.random() * 1e9).toString(36)

// ---- the lock on disk ---------------------------------------------------------------------------------------------

let layoutCache: Layout | null = null

const layout = async ($: EngineInterface): Promise<Layout> => {
  if (layoutCache) return layoutCache
  const home = ((await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) || '').trim()
  if (!home && !cfg.lockRoot) throw new Error('no home directory (USERPROFILE and HOME are unset) and no lockRoot option')
  layoutCache = layoutOf(home, cfg.lockRoot)
  return layoutCache
}

const run = async ($: EngineInterface, argv: string[]): Promise<boolean> => {
  try { return (await $.process.run(argv, { timeoutMs: 15_000 })).exitCode === 0 } catch { return false }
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

/**
 * Whether `owner` is this session's hold: its session, and (for a record with a token) the token this session holds. A
 * record of this session left behind by a write that outlived a release carries a token it no longer holds.
 */
const isMine = (owner: Owner | null | undefined, me: string): boolean =>
  owner !== null && owner !== undefined && owner.sessionId === me && (owner.token === '' ? s.token === '' : owner.token === s.token)

/**
 * Puts `owner` in `lock/owner.json`: written to a temporary file under the root (outside the lock directory, so a write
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
 * Takes the lock if it is free or stale. `mkdir` fails when the directory exists, which makes creation exclusive across
 * processes. The owner record, with a fresh token, is renamed in from outside the directory and read back: the lock is
 * this session's only if the token read is its own. A stale lock is first renamed to a unique tombstone (only one
 * contender wins a rename) and examined there; a tombstone that turns out to be a live lock is put back.
 */
const tryAcquire = async ($: EngineInterface, l: Layout, me: string, info: { hardware: string; reason: string; minutes: number }): Promise<Attempt> => {
  await sweepTombs($, l, await $.clock.now())
  for (let round = 0; round < 4; round++) {
    const now = await $.clock.now()
    if (!l.isWindows) await run($, ['mkdir', '-p', l.root])
    if (await run($, mkdirArgv(l.lock, l.isWindows))) {
      const token = `${now.toString(36)}-${rand()}${rand()}`
      const owner: Owner = { sessionId: me, hardware: info.hardware, reason: info.reason, acquiredAt: now, expectedEndAt: now + info.minutes * 60_000, heartbeatAt: now, token }
      let made: number | undefined
      try { made = (await $.fs.stat(l.lock)).mtimeMs } catch { /* no time to compare: leave the directory alone */ }
      if (!(await placeOwner($, l, owner))) {
        // The directory vanished before the record went in (try again), or the record cannot be placed: do not leave our
        // own empty directory standing as a lock nobody holds. It is ours only if it is still the directory this mkdir
        // made (same modification time as right after it); one another session created since is left alone.
        const there = await readOwner($, l.owner)
        let nowMtime: number | undefined
        try { nowMtime = (await $.fs.stat(l.lock)).mtimeMs } catch { /* gone */ }
        if (nowMtime !== undefined && nowMtime === made && (!there || there.token === token)) await moveLock($, l, `${l.root}/stale-${safeId(me)}-${now}-${rand()}`)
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
    if (!stale && cur && isMine(cur, me)) {
      // Already this session's: take the new description and end time.
      const refreshed: Owner = { ...cur, hardware: info.hardware, reason: info.reason, expectedEndAt: now + info.minutes * 60_000, heartbeatAt: now }
      if (await placeOwner($, l, refreshed)) return { acquired: true, token: cur.token }
      continue
    }
    if (!stale) return { acquired: false, holder: holderOf(snap, now) }
    // Stale: clear it.
    const tomb = `${l.root}/stale-${safeId(me)}-${now}-${rand()}`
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

/** Frees the lock by renaming it away at once (a half-deleted directory is never mistaken for a holder); `full` deletes it too. */
const releaseLock = async ($: EngineInterface, l: Layout, full = true, tries = true): Promise<boolean> => {
  const tomb = `${l.root}/stale-release-${await $.clock.now()}-${rand()}`
  if (await moveLock($, l, tomb, tries)) {
    if (full) await run($, removeDirArgv(tomb, l.isWindows))
    return true
  }
  return !(await exists($, l.lock))
}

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

const writeWaiter = ($: EngineInterface, l: Layout, w: Waiter) => $.fs.write(waiterPath(l, w.sessionId), JSON.stringify(w, null, 2))
const dropWaiter = async ($: EngineInterface, l: Layout, sessionId: string) => {
  const path = waiterPath(l, sessionId)
  if (await exists($, path)) await run($, removeFileArgv(path, l.isWindows))
}

// ---- status, heartbeat and waiting -------------------------------------------------------------------------------

const setStatus = ($: EngineInterface, text?: string) => {
  try { $.ui.status(text) } catch { /* no status line on this surface */ }
}

/** Ends this session's claim: its heartbeat stops, and one already in flight is told to abandon its write. */
const stopHeartbeat = () => { s.heartbeat?.cancel(); s.heartbeat = null; s.held = false; s.token = ''; s.gen++ }
const stopPoll = () => { s.poll?.cancel(); s.poll = null; s.waiting = false }

/** The lock this session believed it held is gone or another's: stop claiming it, and tell the model. */
const lost = async ($: EngineInterface) => {
  stopHeartbeat()
  setStatus($)
  toast($, 'Hardware lock lost: it was cleared or taken over. Acquire it again before the heavy run (Hardware Lock).', 12_000)
  await note($, `${TAG} This session no longer holds the hardware lock (it was cleared or taken over). If a heavy hardware run is still ahead, acquire it again with hardware_lock before running.`)
}

const beat = async ($: EngineInterface) => {
  const gen = s.gen
  try {
    tick(await $.clock.now())
    const l = await layout($)
    const me = await $.session.id()
    const snap = await snapshot($, l)
    if (gen !== s.gen) return // released while this beat was reading
    if (!isMine(snap.owner, me) || !s.token) return await lost($)
    const mine = snap.owner as Owner
    const ok = await placeOwner($, l, { ...mine, heartbeatAt: await $.clock.now() }, async () => gen === s.gen && isMine(await readOwner($, l.owner), me))
    if (!ok && gen === s.gen && !isMine((await snapshot($, l)).owner, me)) await lost($)
  } catch { /* the next beat tries again; a lock stale for 2 minutes is taken over by others */ }
}

const startHeartbeat = ($: EngineInterface, token: string) => {
  s.heartbeat?.cancel()
  s.held = true
  s.token = token
  s.heartbeat = $.clock.every(HEARTBEAT_MS, () => { void beat($) })
}

const holdingText = (o: Owner) => `🔒 Hardware lock held: ${o.hardware || 'hardware'}`

/** Wake the waiting session: a note to a turn that is running, a prompt to one that is idle (or that ended meanwhile). */
const wake = async ($: EngineInterface) => {
  if (s.mainTurn) {
    await note($, FREED_NOTE)
    // The turn may have ended while the note was being stored, and then nothing reads it until the next prompt.
    if (!s.mainTurn) { try { await $.prompt.submit({ text: FREED_PROMPT }) } catch { /* the note stands */ } }
    return
  }
  try { await $.prompt.submit({ text: FREED_PROMPT }) } catch { await note($, FREED_NOTE) }
}

const pollOnce = async ($: EngineInterface) => {
  if (s.polling || !s.waiting) return
  s.polling = true
  try {
    const l = await layout($)
    const me = await $.session.id()
    const now = await $.clock.now()
    const all = await readWaiters($, l, now)
    const mine = all.find(w => w.sessionId === me)
    if (!mine) { stopPoll(); setStatus($); return } // dequeued (acquired, or the file was removed)
    const snap = await snapshot($, l)
    const holder = holderOf(snap, now)
    tick(now)
    if (isMine(holder, me)) { await dropWaiter($, l, me); stopPoll(); return }
    if (!holder && isHead(all, me, now)) {
      // First in line and the lock is free: tell this session, once, and stop refreshing so the entry ages out if unused.
      await writeWaiter($, l, { ...mine, notifiedAt: now })
      stopPoll()
      setStatus($)
      toast($, 'The hardware lock is free (Hardware Lock).', 8000)
      await wake($)
      return
    }
    await writeWaiter($, l, { ...mine, heartbeatAt: now })
    if (holder) setStatus($, `⏳ Waiting for hardware lock: ${holder.hardware || 'hardware'} (held by ${holder.sessionId.slice(0, 8)})`)
    await sweepTombs($, l, now)
  } catch { /* the next poll tries again */ } finally {
    s.polling = false
  }
}

const startPoll = ($: EngineInterface) => {
  s.poll?.cancel()
  s.waiting = true
  s.poll = $.clock.every(POLL_MS, () => { void pollOnce($) })
}

// ---- the tool -----------------------------------------------------------------------------------------------------

type ToolInput = { action?: unknown; hardware?: unknown; reason?: unknown; expectedMinutes?: unknown }

const answer = (value: Record<string, unknown>) => ({ result: JSON.stringify(value) })

const holderView = (o: Owner, now: number) => ({
  sessionId: o.sessionId, hardware: o.hardware, reason: o.reason,
  expectedEndAt: new Date(o.expectedEndAt).toISOString(), expectedMinutesLeft: Math.max(Math.round((o.expectedEndAt - now) / 60_000), 0),
})

const acquire = async ($: EngineInterface, input: ToolInput) => {
  const l = await layout($)
  const me = await $.session.id()
  const hardware = (typeof input.hardware === 'string' && input.hardware.trim()) || 'hardware'
  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  const asked = Number(input.expectedMinutes)
  const minutes = Number.isFinite(asked) && asked > 0 ? Math.min(asked, MAX_EXPECTED_MIN) : DEFAULT_EXPECTED_MIN
  const attempt = await tryAcquire($, l, me, { hardware, reason, minutes })
  const now = await $.clock.now()
  tick(now)
  if (attempt.acquired) {
    await dropWaiter($, l, me)
    stopPoll()
    startHeartbeat($, attempt.token)
    setStatus($, `🔒 Hardware lock held: ${hardware}`)
    return answer({ acquired: true, hardware, expectedMinutes: minutes, note: 'Release it with action "release" as soon as the run is done; it is also released when this session ends.' })
  }
  if (attempt.error) return answer({ acquired: false, error: attempt.error, note: 'The lock could not be created: do not wait for it; tell the user.' })
  const holder = attempt.holder
  const existing = (await readWaiters($, l, now)).find(w => w.sessionId === me)
  await writeWaiter($, l, { sessionId: me, hardware, reason, registeredAt: existing?.registeredAt ?? now, heartbeatAt: now })
  startPoll($)
  const ahead = queueOf(await readWaiters($, l, now), now).findIndex(w => w.sessionId === me)
  if (holder) setStatus($, `⏳ Waiting for hardware lock: ${holder.hardware || 'hardware'}`)
  return answer({
    acquired: false,
    holder: holder ? holderView(holder, now) : undefined,
    queued: true,
    waitersAhead: Math.max(ahead, 0),
    note: 'Do other ready work meanwhile. This session is queued and will be told when the lock frees; do not poll and do not run the heavy command.',
  })
}

const release = async ($: EngineInterface) => {
  const l = await layout($)
  const me = await $.session.id()
  const snap = await snapshot($, l)
  if (!snap.exists) { stopHeartbeat(); setStatus($); return answer({ released: false, reason: 'the lock is not held by anyone' }) }
  if (!isMine(snap.owner, me)) {
    const now = await $.clock.now()
    return answer({ released: false, reason: 'this session does not hold the lock', holder: snap.owner ? holderView(snap.owner, now) : undefined })
  }
  stopHeartbeat()
  const ok = await releaseLock($, l)
  setStatus($)
  return answer(ok ? { released: true } : { released: false, reason: 'could not remove the lock directory' })
}

const statusOf = async ($: EngineInterface) => {
  const l = await layout($)
  const me = await $.session.id()
  const now = await $.clock.now()
  const snap = await snapshot($, l)
  const holder = holderOf(snap, now)
  const waiters = queueOf(await readWaiters($, l, now), now)
  return {
    me, now, holder, waiters,
    isMine: isMine(holder, me),
    isStaleLock: staleNow(snap, now),
    view: answer({
      held: Boolean(holder),
      heldByThisSession: isMine(holder, me),
      holder: holder ? holderView(holder, now) : undefined,
      staleLockPresent: staleNow(snap, now) || undefined,
      waiters: waiters.map(w => ({ sessionId: w.sessionId, hardware: w.hardware, reason: w.reason, waitingMinutes: Math.round((now - w.registeredAt) / 60_000) })),
    }),
  }
}

const TOOL_DESCRIPTION =
  'A machine-wide lease for heavy local hardware runs, shared by every Claude Code session on this computer: benchmarks, GPU or training jobs, ' +
  'stress or soak tests, emulators, flashing or attached devices. Call it with action "acquire" BEFORE starting such a run, and only start the run when it returns acquired: true. ' +
  'If it returns acquired: false, another session is using the hardware: do other ready work instead, do not poll, and do not start the run; this session is queued and is told when the lock frees. ' +
  'Call it with action "release" as soon as the run is done (the lock is also released when the session ends, and is taken over if its holder stops responding). ' +
  'Action "status" shows who holds it and who waits. Ordinary fast tests and builds do not need it.'

const TOOL_SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['acquire', 'release', 'status'], description: 'acquire before a heavy run, release when it is done, status to look.' },
    hardware: { type: 'string', description: 'acquire: what the run loads, a few words (for example "GPU", "Android emulator", "benchmarks").' },
    reason: { type: 'string', description: 'acquire: what the run is, a short sentence (shown to waiting sessions).' },
    expectedMinutes: { type: 'number', minimum: 1, description: `acquire: how long you expect to hold it, in minutes (default ${DEFAULT_EXPECTED_MIN}).` },
  },
  required: ['action'],
}

// ---- module -------------------------------------------------------------------------------------------------------

const commandText = async ($: EngineInterface, args: string, origin: string): Promise<string> => {
  const word = args.trim().toLowerCase()
  const l = await layout($)
  if (word === 'release') {
    const out = JSON.parse(String((await release($)).result)) as { released: boolean; reason?: string }
    return out.released ? 'Released the hardware lock held by this session.' : `Nothing released: ${out.reason}.`
  }
  if (word === 'break') {
    if (!TYPED_ORIGINS.has(origin)) return '/hwlock break is for the person at the keyboard: it was refused because it did not come from a typed prompt.'
    const snap = await snapshot($, l)
    if (!snap.exists) return 'The hardware lock is not held; nothing to clear.'
    const who = snap.owner ? `session ${snap.owner.sessionId} (${snap.owner.hardware || 'hardware'})` : 'an unreadable holder'
    if (isMine(snap.owner, await $.session.id())) { stopHeartbeat(); setStatus($) }
    const ok = await releaseLock($, l)
    return ok ? `Cleared the hardware lock held by ${who}. It learns on its next heartbeat that it lost it.` : 'Could not remove the lock directory.'
  }
  if (word !== '' && word !== 'status') return `"${args.trim()}" is not a Hardware Lock command: use status, release or break.`
  const st = await statusOf($)
  const lines = ['Hardware Lock']
  if (!st.holder) lines.push(st.isStaleLock ? 'lock      free (a stale holder is present and will be taken over)' : 'lock      free')
  else lines.push(`lock      ${st.isMine ? 'held by THIS session' : 'held'}: ${holderText(st.holder, st.now)}`)
  if (st.waiters.length === 0) lines.push('waiters   none')
  for (const [i, w] of st.waiters.entries()) {
    lines.push(`waiter ${i + 1}  session ${w.sessionId}${w.sessionId === st.me ? ' (this session)' : ''}: ${w.hardware || 'hardware'}${w.reason ? ` (${w.reason})` : ''}${w.notifiedAt ? ', woken' : ''}`)
  }
  lines.push(`options   enforce=${cfg.enforce} patterns=${cfg.patterns.length}${cfg.invalid.length ? ` (${cfg.invalid.length} invalid ignored)` : ''}`)
  lines.push(`root      ${l.root}`)
  return lines.join('\n')
}

export const register: Register = (on, options) => {
  s = freshState()
  layoutCache = null
  const enforce = String(options.enforce ?? 'deny')
  cfg.enforce = enforce === 'warn' || enforce === 'off' ? enforce : 'deny'
  const parsed = parsePatterns(String(options.heavyPatterns ?? ''))
  cfg.patterns = parsed.patterns
  cfg.invalid = parsed.invalid
  cfg.lockRoot = String(options.lockRoot ?? '').trim()

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    try {
      const registered = await $.tool.register({ name: 'hardware_lock', description: TOOL_DESCRIPTION, inputSchema: TOOL_SCHEMA, isDeferred: false })
      if (registered && typeof registered.tool === 'string' && registered.tool) s.toolName = registered.tool
      await $.command.register({
        name: COMMAND,
        description: 'Hardware Lock: status shows the holder and waiters; release frees this session\'s lock; break force-clears a lock held by ANOTHER session (user-only escape hatch)',
        argumentHint: '[status | release | break]',
        immediate: true,
      })
      const l = await layout($)
      const me = await $.session.id()
      const now = await $.clock.now()
      s.ticker?.cancel()
      tick(now)
      s.ticker = $.clock.every(POLL_MS, () => { void (async () => { await $.session.id(); tick(await $.clock.now()) })().catch(() => {}) })
      // A reload or resume of the same session: pick up what it held or waited for.
      const snap = await snapshot($, l)
      if (snap.owner && snap.owner.sessionId === me && holderOf(snap, now)) {
        startHeartbeat($, snap.owner.token)
        setStatus($, holdingText(snap.owner))
      } else if ((await readWaiters($, l, now)).some(w => w.sessionId === me && !w.notifiedAt)) {
        startPoll($)
      }
      if (cfg.invalid.length) toast($, `Hardware Lock ignored ${cfg.invalid.length} invalid heavyPatterns entr${cfg.invalid.length === 1 ? 'y' : 'ies'}.`, 12_000)
      if (l.rejected) toast($, `Hardware Lock ignored the lockRoot option "${l.rejected}": it must be an absolute local path. Using ${l.root}.`, 15_000)
    } catch (err) {
      toast($, `Hardware Lock could not start (${err instanceof Error ? err.message : String(err)}).`, 15_000)
    }
    return r
  })

  // The end gets little time, so it does one rename (the lock directory to a tombstone, if the record is this session's)
  // and one file write: a waiter entry is marked dead, and tombstones are swept by whoever comes next.
  on('session.end', async ($, e, next) => {
    const token = s.token
    stopHeartbeat()
    stopPoll()
    // A clear ends the conversation but not the process: its ticker goes on.
    if (e.reason !== 'clear') { s.ticker?.cancel(); s.ticker = null }
    try {
      const l = await layout($)
      const owner = await readOwner($, l.owner)
      if (owner && owner.sessionId === e.sessionId && (token === '' || owner.token === token)) await releaseLock($, l, false, false)
      const path = waiterPath(l, e.sessionId)
      const w = (await exists($, path)) ? parseWaiter(String(await $.fs.read(path))) : null
      if (w) await writeWaiter($, l, { ...w, heartbeatAt: 0 })
    } catch { /* ending anyway; a lock left behind goes stale and is taken over */ }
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
        switch (input.action) {
          case 'acquire': return await acquire($, input)
          case 'release': return await release($)
          case 'status': return (await statusOf($)).view
          default: return answer({ error: 'action must be "acquire", "release" or "status"' })
        }
      } catch (err) {
        return answer({ error: `hardware lock failed: ${err instanceof Error ? err.message : String(err)}` })
      }
    }
    // Enforcement: heavy-looking shell commands need the lock. Subagents of this session count as the session.
    if (cfg.enforce === 'off' || !SHELLS.has(String(e.tool))) return next(e)
    const command = (e as unknown as { command?: unknown }).command
    if (typeof command !== 'string') return next(e)
    const matched = matchHeavy(command, cfg.patterns)
    if (matched === undefined) return next(e)
    let holder: Owner | null = null
    let at = 0
    try {
      const l = await layout($)
      const snap = await snapshot($, l)
      at = await $.clock.now()
      holder = holderOf(snap, at)
      if (isMine(holder, await $.session.id())) return next(e)
    } catch { /* cannot tell: treat as not holding, so the check is not silently skipped */ }
    if (cfg.enforce === 'deny') return { deny: DENY_NO_LOCK(matched, holder, at) }
    const ran = await next(e)
    if (ran.deny !== undefined || ran.isError === true) return ran
    return { ...ran, context: [...(ran.context ?? []), WARN_NO_LOCK(matched)] } as typeof ran
  })
}
