import type { EngineInterface, Register, Timer } from 'claude-code'

import {
  DEFAULT_EXPECTED_MIN, DENY_NO_LOCK, FREED_NOTE, FREED_PROMPT, HEARTBEAT_MS, MAX_EXPECTED_MIN, POLL_MS, STALE_MS, TAG, WARN_NO_LOCK,
  holderText, isHead, isStale, layoutOf, matchHeavy, mkdirArgv, moveArgv, parseOwner, parsePatterns, parseWaiter,
  queueOf, removeDirArgv, removeFileArgv, safeId, waiterPath,
} from './logic'
import type { Layout, Owner, Waiter } from './logic'

// Hardware Lock: one machine-wide lease for heavy local runs. The lease is a directory created exclusively, so exactly
// one session wins; the holder keeps a heartbeat in the directory, and a waiting session's own mod polls it and wakes
// its session when it frees. No session ever messages another.

const PLUGIN = 'hardware-lock'
export const TOOL = `mcp__${PLUGIN}__hardware_lock`
const COMMAND = 'hwlock'
const SHELLS = new Set(['Bash', 'PowerShell'])
/** A waiter file this old is garbage from a session that is gone, and is removed when seen. */
const WAITER_GARBAGE_MS = 10 * STALE_MS

const freshState = () => ({
  /** This session believes it holds the lock; the heartbeat checks the disk. */
  held: false,
  heartbeat: null as Timer | null,
  /** This session is queued and polling. */
  waiting: false,
  poll: null as Timer | null,
  mainTurn: '',
  /** The poll is running now: a slow poll never overlaps the next. */
  polling: false,
})

let s = freshState()

const cfg = { enforce: 'deny' as 'deny' | 'warn' | 'off', patterns: [] as RegExp[], invalid: [] as string[] }

const toast = ($: EngineInterface, text: string, timeoutMs = 8000) => {
  try { $.ui.toast(text, { timeoutMs }) } catch { /* a surface without toasts */ }
}

const note = async ($: EngineInterface, text: string) => {
  try {
    await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
  } catch { /* the engine refused the row */ }
}

// ---- the lock on disk ---------------------------------------------------------------------------------------------

let layoutCache: Layout | null = null

const layout = async ($: EngineInterface): Promise<Layout> => {
  if (layoutCache) return layoutCache
  const home = ((await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) || '').trim()
  if (!home) throw new Error('no home directory (USERPROFILE and HOME are unset)')
  layoutCache = layoutOf(home)
  return layoutCache
}

const run = async ($: EngineInterface, argv: string[]): Promise<boolean> => {
  try { return (await $.process.run(argv, { timeoutMs: 15_000 })).exitCode === 0 } catch { return false }
}

const exists = async ($: EngineInterface, path: string): Promise<boolean> => {
  try { return await $.fs.exists(path) } catch { return false }
}

type Snapshot = { exists: boolean; owner: Owner | null; mtime?: number }

const snapshot = async ($: EngineInterface, l: Layout): Promise<Snapshot> => {
  if (!(await exists($, l.lock))) return { exists: false, owner: null }
  let owner: Owner | null = null
  try { owner = parseOwner(String(await $.fs.read(l.owner))) } catch { /* no owner.json yet */ }
  let mtime: number | undefined
  try { mtime = (await $.fs.stat(l.lock)).mtimeMs } catch { /* directory vanished */ }
  return { exists: true, owner, mtime }
}

const staleNow = (snap: Snapshot, now: number) => snap.exists && isStale(snap.owner, snap.mtime, now)

/** The lock as it stands: held by whom, or free (absent or stale). */
const holderOf = (snap: Snapshot, now: number): Owner | null => (snap.exists && snap.owner && !staleNow(snap, now) ? snap.owner : null)

const writeOwner = async ($: EngineInterface, l: Layout, owner: Owner) => {
  await $.fs.write(l.owner, JSON.stringify(owner, null, 2))
}

/** Replaces owner.json atomically (a temporary file, then a rename), so a reader never sees half a heartbeat. */
const replaceOwner = async ($: EngineInterface, l: Layout, owner: Owner): Promise<boolean> => {
  const tmp = `${l.lock}/owner.tmp`
  await $.fs.write(tmp, JSON.stringify(owner, null, 2))
  return run($, moveArgv(tmp, l.owner, l.isWindows, true))
}

type Attempt = { acquired: true } | { acquired: false; holder: Owner | null; error?: string }

/**
 * Takes the lock if it is free or stale. `mkdir` fails when the directory exists, which makes creation exclusive across
 * processes. A stale lock is first moved to a unique tombstone name (a rename, which only one of several contenders can
 * win), checked once more there, and deleted; then the directory is created.
 */
const tryAcquire = async ($: EngineInterface, l: Layout, me: string, info: { hardware: string; reason: string; minutes: number }): Promise<Attempt> => {
  for (let round = 0; round < 3; round++) {
    const now = await $.clock.now()
    if (!l.isWindows) await run($, ['mkdir', '-p', l.root])
    if (await run($, mkdirArgv(l.lock, l.isWindows))) {
      const owner: Owner = { sessionId: me, hardware: info.hardware, reason: info.reason, acquiredAt: now, expectedEndAt: now + info.minutes * 60_000, heartbeatAt: now }
      try {
        await writeOwner($, l, owner)
      } catch (err) {
        await run($, removeDirArgv(l.lock, l.isWindows))
        return { acquired: false, holder: null, error: `could not write owner.json (${err instanceof Error ? err.message : String(err)})` }
      }
      return { acquired: true }
    }
    const snap = await snapshot($, l)
    if (!snap.exists) continue // removed between the failed mkdir and now: try again
    if (snap.owner?.sessionId === me && !staleNow(snap, now)) {
      // Already this session's: take the new description and end time.
      await writeOwner($, l, { ...snap.owner, hardware: info.hardware, reason: info.reason, expectedEndAt: now + info.minutes * 60_000, heartbeatAt: now })
      return { acquired: true }
    }
    if (!staleNow(snap, now)) return { acquired: false, holder: snap.owner }
    // Stale: clear it.
    const tomb = `${l.root}/stale-${safeId(me)}-${now}-${Math.floor(Math.random() * 1e9).toString(36)}`
    if (!(await run($, moveArgv(l.lock, tomb, l.isWindows)))) continue // someone else cleared it first
    let tombOwner: Owner | null = null
    try { tombOwner = parseOwner(String(await $.fs.read(`${tomb}/owner.json`))) } catch { /* none */ }
    if (tombOwner && snap.owner && tombOwner.sessionId !== snap.owner.sessionId && !isStale(tombOwner, undefined, await $.clock.now())) {
      // The directory swapped under us: what was moved is a fresh lock another session just took. Put it back.
      if (!(await exists($, l.lock))) await run($, moveArgv(tomb, l.lock, l.isWindows))
      return { acquired: false, holder: tombOwner }
    }
    await run($, removeDirArgv(tomb, l.isWindows))
  }
  return { acquired: false, holder: null, error: 'could not create the lock directory' }
}

const releaseLock = async ($: EngineInterface, l: Layout): Promise<boolean> => {
  // Renamed first, so the lock is free at once and a half-deleted directory is never mistaken for a holder.
  const tomb = `${l.root}/stale-release-${await $.clock.now()}-${Math.floor(Math.random() * 1e9).toString(36)}`
  if (await run($, moveArgv(l.lock, tomb, l.isWindows))) {
    await run($, removeDirArgv(tomb, l.isWindows))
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

const stopHeartbeat = () => { s.heartbeat?.cancel(); s.heartbeat = null; s.held = false }
const stopPoll = () => { s.poll?.cancel(); s.poll = null; s.waiting = false }

const beat = async ($: EngineInterface) => {
  try {
    const l = await layout($)
    const me = await $.session.id()
    const snap = await snapshot($, l)
    if (!snap.owner || snap.owner.sessionId !== me) {
      // Lost (cleared with /hwlock break, or taken over after a stall): stop claiming it.
      stopHeartbeat()
      setStatus($)
      toast($, 'Hardware lock lost: it was cleared or taken over. Acquire it again before the heavy run (Hardware Lock).', 12_000)
      await note($, `${TAG} This session no longer holds the hardware lock (it was cleared or taken over). If a heavy hardware run is still ahead, acquire it again with hardware_lock before running.`)
      return
    }
    await replaceOwner($, l, { ...snap.owner, heartbeatAt: await $.clock.now() })
  } catch { /* the next beat tries again; a lock stale for 2 minutes is taken over by others */ }
}

const startHeartbeat = ($: EngineInterface) => {
  s.heartbeat?.cancel()
  s.held = true
  s.heartbeat = $.clock.every(HEARTBEAT_MS, () => { void beat($) })
}

const holdingText = (o: Owner) => `🔒 Hardware lock held: ${o.hardware || 'hardware'}`

/** Wake the waiting session: a note to a turn that is running, a prompt to one that is idle. */
const wake = async ($: EngineInterface) => {
  if (s.mainTurn) return note($, FREED_NOTE)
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
    if (holderOf(snap, now)?.sessionId === me) { await dropWaiter($, l, me); stopPoll(); return }
    const isFree = !holderOf(snap, now)
    if (isFree && isHead(all, me, now)) {
      // First in line and the lock is free: tell this session, once, and stop refreshing so the entry ages out if unused.
      await writeWaiter($, l, { ...mine, notifiedAt: now })
      stopPoll()
      setStatus($)
      toast($, 'The hardware lock is free (Hardware Lock).', 8000)
      await wake($)
      return
    }
    await writeWaiter($, l, { ...mine, heartbeatAt: now })
    const holder = holderOf(snap, now)
    if (holder) setStatus($, `⏳ Waiting for hardware lock: ${holder.hardware || 'hardware'} (held by ${holder.sessionId.slice(0, 8)})`)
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
  if (attempt.acquired) {
    await dropWaiter($, l, me)
    stopPoll()
    startHeartbeat($)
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
  if (snap.owner?.sessionId !== me) {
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
    isMine: holder?.sessionId === me,
    isStaleLock: staleNow(snap, now),
    view: answer({
      held: Boolean(holder),
      heldByThisSession: holder?.sessionId === me,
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

const commandText = async ($: EngineInterface, args: string): Promise<string> => {
  const word = args.trim().toLowerCase()
  const l = await layout($)
  if (word === 'release') {
    const out = JSON.parse(String((await release($)).result)) as { released: boolean; reason?: string }
    return out.released ? 'Released the hardware lock held by this session.' : `Nothing released: ${out.reason}.`
  }
  if (word === 'break') {
    const snap = await snapshot($, l)
    if (!snap.exists) return 'The hardware lock is not held; nothing to clear.'
    const who = snap.owner ? `session ${snap.owner.sessionId} (${snap.owner.hardware || 'hardware'})` : 'an unreadable holder'
    const me = await $.session.id()
    if (snap.owner?.sessionId === me) { stopHeartbeat(); setStatus($) }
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

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    try {
      await $.tool.register({ name: 'hardware_lock', description: TOOL_DESCRIPTION, inputSchema: TOOL_SCHEMA, isDeferred: false })
      await $.command.register({
        name: COMMAND,
        description: 'Hardware Lock: status shows the holder and waiters; release frees this session\'s lock; break force-clears a lock held by ANOTHER session (user-only escape hatch)',
        argumentHint: '[status | release | break]',
        immediate: true,
      })
      // A reload or resume of the same session: pick up what it held or waited for.
      const l = await layout($)
      const me = await $.session.id()
      const now = await $.clock.now()
      const snap = await snapshot($, l)
      if (holderOf(snap, now)?.sessionId === me) {
        startHeartbeat($)
        setStatus($, holdingText(snap.owner as Owner))
      } else if ((await readWaiters($, l, now)).some(w => w.sessionId === me && !w.notifiedAt)) {
        startPoll($)
      }
      if (cfg.invalid.length) toast($, `Hardware Lock ignored ${cfg.invalid.length} invalid heavyPatterns entr${cfg.invalid.length === 1 ? 'y' : 'ies'}.`, 12_000)
    } catch (err) {
      toast($, `Hardware Lock could not start (${err instanceof Error ? err.message : String(err)}).`, 15_000)
    }
    return r
  })

  on('session.end', async ($, e, next) => {
    try {
      stopHeartbeat()
      stopPoll()
      const l = await layout($)
      const snap = await snapshot($, l)
      if (snap.owner?.sessionId === e.sessionId) await releaseLock($, l)
      await dropWaiter($, l, e.sessionId)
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
    try { return { text: await commandText($, e.args) } } catch (err) { return { text: `Hardware Lock failed: ${err instanceof Error ? err.message : String(err)}` } }
  })

  // The model's tool, answered here.
  on('tool.call', { tool: TOOL }, async ($, e) => {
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
  })

  // Enforcement: heavy-looking shell commands need the lock. Subagents of this session count as the session.
  on('tool.call', async ($, e, next) => {
    if (cfg.enforce === 'off' || !SHELLS.has(String(e.tool))) return next(e)
    const command = (e as unknown as { command?: unknown }).command
    if (typeof command !== 'string') return next(e)
    const matched = matchHeavy(command, cfg.patterns)
    if (matched === undefined) return next(e)
    try {
      const l = await layout($)
      const snap = await snapshot($, l)
      const mine = holderOf(snap, await $.clock.now())?.sessionId === (await $.session.id())
      if (mine) return next(e)
    } catch { /* cannot tell: treat as not holding, so the check is not silently skipped */ }
    if (cfg.enforce === 'deny') return { deny: DENY_NO_LOCK(matched) }
    const ran = await next(e)
    if (ran.deny !== undefined || ran.isError === true) return ran
    return { ...ran, context: [...(ran.context ?? []), WARN_NO_LOCK(matched)] } as typeof ran
  })
}
