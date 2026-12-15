// Pure logic of Hardware Lock: shapes, staleness, pattern matching and the texts the model reads. No engine calls.

/** Prefix of every text this plugin shows the model. */
export const TAG = '[Hardware Lock]'

/** The holder rewrites `heartbeatAt` this often. */
export const HEARTBEAT_MS = 30_000
/** A lock whose heartbeat is older than this is stale and may be taken over; the same bound applies to a waiter. */
export const STALE_MS = 2 * 60_000
/** A waiting session looks at the lock this often (a file read; no model tokens). */
export const POLL_MS = 15_000
/** The longest a session may say it will hold the lock; a longer `expectedMinutes` is cut to it. */
export const MAX_EXPECTED_MIN = 24 * 60
/** The hold time assumed when a session gives no `expectedMinutes`. */
export const DEFAULT_EXPECTED_MIN = 30
/** A rename that fails while its source still exists (an indexer or scanner holding it on Windows) is tried this often. */
export const RENAME_TRIES = 3
/** Pause between those rename attempts, in milliseconds. */
export const RENAME_RETRY_MS = 150
/** A tombstone older than this is deleted by whoever sees it. */
export const TOMB_SWEEP_MS = 60_000
/** More than this since a session's last tick means the machine slept or stalled: staleness is not judged for STALE_MS. */
export const TICK_GAP_MS = 2 * POLL_MS
/** A waiter queued this long claims its place on all its resources even while it cannot run yet (anti-starvation). */
export const AGING_MS = 5 * 60_000
/** How many waiters of a resource are looked at when deciding who is next in line. */
export const QUEUE_SCAN = 8

/** The record of a lock holder (the contents of a lock's `owner.json`). */
export type Owner = {
  sessionId: string
  hardware: string
  reason: string
  acquiredAt: number
  expectedEndAt: number
  heartbeatAt: number
  /** Random per acquisition: proves a record is this holder's and not a later one's. */
  token: string
  /** The subagent that holds it ('' for the main loop of the session). */
  agentId: string
  /** Held by the main loop with shareWithSubagents: its subagents are covered by it. */
  shared: boolean
  /** What the holding subagent is (its name or task description, and type), for people looking at the locks. */
  agentName?: string
  /** A stand-in for a lock directory whose owner.json cannot be read (see unknownOwner): not a real session. */
  unreadable?: boolean
}

/** The record of a session or subagent queued for one or more resources. */
export type Waiter = {
  sessionId: string
  hardware: string
  reason: string
  /** Queue order: the earliest live waiter is woken first. */
  registeredAt: number
  /** Refreshed at every poll while waiting; stops once the waiter has been woken, so it ages out unless it acquires. */
  heartbeatAt: number
  /** Set when this waiter was told the resources are free. */
  notifiedAt?: number
  /** The subagent that waits ('' for the main loop). */
  agentId: string
  /** The resources it waits for, all of them at once. */
  resources: string[]
  /** What the waiting subagent is (its name or task description, and type). */
  agentName?: string
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const str = (v: unknown): v is string => typeof v === 'string'

/**
 * Reads an `owner.json` text. Returns null when it is not JSON or lacks a string `sessionId` and numeric `heartbeatAt` and
 * `acquiredAt`; other fields that are missing or mistyped fall back to defaults. Never throws.
 */
export const parseOwner = (text: string): Owner | null => {
  try {
    const o = JSON.parse(text) as Partial<Owner> | null
    if (o && typeof o === 'object' && str(o.sessionId) && num(o.heartbeatAt) && num(o.acquiredAt)) {
      return {
        sessionId: o.sessionId,
        hardware: str(o.hardware) ? o.hardware : '',
        reason: str(o.reason) ? o.reason : '',
        acquiredAt: o.acquiredAt,
        expectedEndAt: num(o.expectedEndAt) ? o.expectedEndAt : o.acquiredAt,
        heartbeatAt: o.heartbeatAt,
        token: str(o.token) ? o.token : '',
        agentId: str(o.agentId) ? o.agentId : '',
        shared: o.shared === true,
        agentName: str(o.agentName) && o.agentName ? o.agentName : undefined,
      }
    }
  } catch { /* not JSON */ }
  return null
}

/** The holder of a lock directory whose owner.json is missing or unreadable and which is not stale yet. */
export const UNREADABLE_SESSION = '(unreadable)'

/** A stand-in Owner for an unreadable lock directory, timed from its `mtime` (or `now` when unknown) so it ages out like a real one. */
export const unknownOwner = (mtime: number | undefined, now: number): Owner => ({
  sessionId: UNREADABLE_SESSION, unreadable: true, hardware: 'unknown hardware', reason: 'owner not readable yet', acquiredAt: mtime ?? now,
  expectedEndAt: (mtime ?? now) + STALE_MS, heartbeatAt: mtime ?? now, token: '', agentId: '', shared: false,
})

/**
 * Reads a waiter file's text. Returns null when it is not JSON or lacks a string `sessionId` and numeric `registeredAt`
 * and `heartbeatAt`; other fields fall back to defaults. Never throws.
 */
export const parseWaiter = (text: string): Waiter | null => {
  try {
    const w = JSON.parse(text) as Partial<Waiter> | null
    if (w && typeof w === 'object' && str(w.sessionId) && num(w.registeredAt) && num(w.heartbeatAt)) {
      return {
        sessionId: w.sessionId,
        hardware: str(w.hardware) ? w.hardware : '',
        reason: str(w.reason) ? w.reason : '',
        registeredAt: w.registeredAt,
        heartbeatAt: w.heartbeatAt,
        notifiedAt: num(w.notifiedAt) ? w.notifiedAt : undefined,
        agentId: str(w.agentId) ? w.agentId : '',
        resources: Array.isArray(w.resources) ? w.resources.filter(str) : [],
        agentName: str(w.agentName) && w.agentName ? w.agentName : undefined,
      }
    }
  } catch { /* not JSON */ }
  return null
}

/** Whether a heartbeat is out of step with the clock by more than STALE_MS: too old, or so far ahead that it cannot be a live one. */
const isOffClock = (heartbeatAt: number, now: number): boolean => Math.abs(now - heartbeatAt) > STALE_MS

/**
 * A lock is stale when its owner's heartbeat is more than STALE_MS from now (a heartbeat in the future is a wrong clock
 * or a damaged record, and would otherwise never age out). A lock directory with no readable owner is a
 * holder caught between creating the directory and writing `owner.json`, so it is stale only once the directory itself
 * is older than STALE_MS (`dirMtime`); with no time known it is not stale.
 */
export const isStale = (owner: Owner | null, dirMtime: number | undefined, now: number): boolean => {
  if (owner) return isOffClock(owner.heartbeatAt, now)
  return dirMtime !== undefined && now - dirMtime > STALE_MS
}

/** Whether the waiter's heartbeat is within STALE_MS of `now`, so it still counts in the queue. */
export const isLiveWaiter = (w: Waiter, now: number): boolean => !isOffClock(w.heartbeatAt, now)

/** Code-unit order: the same in every process, whatever its locale. */
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/** Live waiters in queue order: earliest first, ties by session id then subagent id. */
export const queueOf = (waiters: readonly Waiter[], now: number): Waiter[] =>
  waiters.filter(w => isLiveWaiter(w, now)).sort((a, b) => a.registeredAt - b.registeredAt || byCodeUnit(a.sessionId, b.sessionId) || byCodeUnit(a.agentId, b.agentId))

// ---- heavy-run patterns -----------------------------------------------------------------------------------------

/** Where a command starts: the line start or after ; & | (, past spaces, VAR=value prefixes and wrappers such as sudo, time, nohup, nice, env, timeout N. */
export const AT = String.raw`(?:^|[;&|(\n])\s*(?:\w+=\S*\s+)*(?:(?:sudo|time|nohup|nice(?:\s+-n\s+\S+)?|env|timeout\s+\S+)\s+(?:\w+=\S*\s+)*)*`

// A line that writes its here-document to a file or prints it is data; one that names or pipes into a shell, an
// interpreter or an evaluator (or runs the text some other way) is a command. The name is a whole word that starts a
// token, optionally with a path in front (/bin/bash): not part of a file name or folder (run.sh, docs/python/x.md, ~/bash/x).
const INTERP = /(?:^|[\s;&|(])(?:[^\s;&|()]*[\\/])?(?:bash|sh|zsh|dash|ksh|pwsh|powershell|cmd|python[\d.]*|py|node|deno|perl|ruby|iex|Invoke-Expression|eval)(?:\.exe)?(?![\w.\\/-])/i
const WRITES = /\b(?:cat|tee)\b|>|Set-Content|Out-File|Add-Content/i
// Commands that read their text from standard input as data: git commit -F -, gh pr create --body-file -.
const STDIN_DATA = /(?:^|\s)(?:-F|--file|--body-file)(?:=|\s+)-(?=\s|$)/
/** A quoted string in these places is run, or names what runs: kept. */
const QUOTE_RUNS = [
  // a command word itself, past wrappers and VAR=value: "cargo" bench, & "C:\Program Files\x\tool.exe"
  new RegExp(`${AT}$`),
  // cmd /c "..." and /k "..."
  /(?:^|\s)\/[ck]\s*$/i,
  // eval "...", iex "...", Start-Process "...", -ArgumentList "...", bash <<< "..."
  /(?:^|[\s;&|(])(?:eval|iex|Invoke-Expression|Start-Process|<<<|-ArgumentList)\s*$/i,
  // a package manager's script name: npm run "build", pnpm exec "vitest"
  /(?:^|[\s;&|(])(?:npm|pnpm|yarn|bun)(?:\s+(?:run|exec|x))?\s+$/i,
  // an interpreter and its flags: bash -c "...", python -c '...', powershell -Command "...", python "script.py"
  /(?<![\w.-])(?:bash|sh|zsh|dash|ksh|pwsh|powershell|cmd|python[\d.]*|py|node|deno|perl|ruby)(?:\.exe)?(?:\s+-\S+)*\s*$/i,
]

/**
 * The command with prose removed, so that words in text do not look like a run. Removed: the body of a here-document or
 * PowerShell here-string whose line only writes it to a file or prints it, and the contents of quoted strings. Kept: a
 * body whose line names or pipes into a shell or interpreter (or an evaluator), a quoted string that is itself run
 * (QUOTE_RUNS, or a double-quoted string with a command substitution in it), and every command word. Anything not well
 * formed (an unclosed quote or heredoc) returns the text unchanged: matching the raw text is the safe side.
 */
export const stripProse = (command: string): string => {
  let text = command.replace(/\r\n/g, '\n')
  // Kept bodies sit behind a marker while quotes are processed, so quotes inside them are not parsed.
  const kept: string[] = []
  const hold = (body: string) => `\u0000${kept.push(body) - 1}\u0000`
  // Here-documents.
  for (let from = 0; ;) {
    const open = /(?<!<)<<(?!<)(-?)[ \t]*(['"]?)([A-Za-z_]\w*)\2/g
    open.lastIndex = from
    const m = open.exec(text)
    if (!m) break
    const bodyAt = text.indexOf('\n', m.index + m[0].length)
    if (bodyAt < 0) return command
    const lines = text.slice(bodyAt + 1).split('\n')
    const end = lines.findIndex(l => (m[1] ? l.trimStart() : l) === m[3])
    if (end < 0) return command
    const body = lines.slice(0, end + 1).join('\n')
    const header = text.slice(text.lastIndexOf('\n', m.index) + 1, bodyAt)
    const isData = (WRITES.test(header) || STDIN_DATA.test(header)) && !INTERP.test(header)
    const marker = isData ? '' : `${hold(body)}\n`
    text = text.slice(0, bodyAt + 1) + marker + text.slice(bodyAt + 1 + body.length + 1)
    from = bodyAt + 1 + marker.length
  }
  // PowerShell here-strings.
  for (let from = 0; ;) {
    const open = /@(['"])[ \t]*\n/g
    open.lastIndex = from
    const m = open.exec(text)
    if (!m) break
    const close = text.indexOf(`\n${m[1]}@`, m.index + m[0].length - 1)
    if (close < 0) return command
    const end = close + 3
    const lineEnd = text.indexOf('\n', end)
    const header = text.slice(text.lastIndexOf('\n', m.index) + 1, m.index) + text.slice(end, lineEnd < 0 ? text.length : lineEnd)
    const outside = text.slice(0, m.index) + text.slice(end)
    const isData = (WRITES.test(header) || /^\s*\$\w+\s*=\s*$/.test(text.slice(text.lastIndexOf('\n', m.index) + 1, m.index))) && !INTERP.test(outside)
    const marker = isData ? '' : hold(text.slice(m.index, end))
    text = text.slice(0, m.index) + marker + text.slice(end)
    from = m.index + marker.length
  }
  // Quoted strings.
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string
    if (c !== '"' && c !== "'") { out += c; continue }
    let j = i + 1
    // In a double-quoted string a backslash escapes the next character, except in a Windows path ("D:\\x\\"): there it separates.
    const escapes = c === '"' && !/^(?:[A-Za-z]:[\\/]|\\\\)/.test(text.slice(i + 1, i + 4))
    while (j < text.length && text[j] !== c) j += text[j] === '\\' && escapes ? 2 : 1
    if (j >= text.length) return command
    const inner = text.slice(i + 1, j)
    if (QUOTE_RUNS[0]?.test(out)) out += inner.replace(/\s+/g, '_') // a path with spaces stays one word
    else if (QUOTE_RUNS.slice(1).some(r => r.test(out)) || (c === '"' && /\$\(|`/.test(inner))) out += inner
    i = j
  }
  return out.replace(/\u0000(\d+)\u0000/g, (_, n: string) => kept[Number(n)] ?? '')
}

// ---- paths and commands -----------------------------------------------------------------------------------------

/** Whether the path is a drive-letter path (`C:\` or `C:/`) or a UNC path (`\\host`). */
export const isWindowsPath = (path: string): boolean => /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\')

const fwd = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')

/** The folders and files the lock state lives in, as `layoutOf` resolves them. */
export type Layout = { root: string; /** The folder of the per-resource locks. */ locks: string; /** The single lock of 0.1.x, read only. */ lock: string; owner: string; waiters: string; isWindows: boolean; /** A lockRoot option that was refused (not an absolute local path), so the default folder is used. */ rejected?: string }

/**
 * Paths under `<lockRoot>`, else `<home>/.claude/hardware-lock`, in forward slashes (the engine's file calls take them on
 * every platform). A lockRoot must be an absolute local path (`C:\\dir` or `C:/dir` on Windows, `/dir` elsewhere): a
 * relative path, `~`, a network (UNC) path, or on Windows one with a cmd metacharacter is refused and the default folder is used, with `rejected` naming it.
 */
export const layoutOf = (home: string, lockRoot = ''): Layout => {
  const asked = lockRoot.trim()
  const isWindows = isWindowsPath(home) || isWindowsPath(asked)
  // On Windows the folder is handed to `cmd /c`: a metacharacter in it (& | < > ^ % ! ") would run or rewrite part of the command line.
  const isLocal = isWindows ? /^[A-Za-z]:[\\/]/.test(asked) && !/[&|<>^%!"]/.test(asked) : /^\/(?!\/)/.test(asked)
  const root = asked && isLocal ? fwd(asked) : `${fwd(home)}/.claude/hardware-lock`
  return { root, locks: `${root}/locks`, lock: `${root}/lock`, owner: `${root}/lock/owner.json`, waiters: `${root}/waiters`, isWindows, ...(asked && !isLocal ? { rejected: asked } : {}) }
}

/** The path as the shell commands want it: backslashes on Windows. */
export const native = (path: string, isWindows: boolean): string => (isWindows ? path.replace(/\//g, '\\') : path)

/** The file of a waiter: one per owner (a session, or one of its subagents). */
export const waiterPath = (l: Layout, ownerKey: string): string => `${l.waiters}/${safeId(ownerKey)}.json`

/** Who holds or waits: the session, and the subagent in it ('' for the main loop). */
export type Who = { sessionId: string; agentId: string }
/** The key that names one holder or waiter: the session id, plus the subagent id when there is one. */
export const ownerKeyOf = (w: Who): string => (w.agentId ? `${w.sessionId}.${w.agentId}` : w.sessionId)
/** The id made safe as a file name: characters outside `A-Za-z0-9_-` become `_`, cut to 128 characters, never empty. */
export const safeId = (id: string): string => id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128) || '_'

/** Exclusive create: succeeds for exactly one of any number of concurrent callers, and fails if the path exists. */
export const mkdirArgv = (path: string, isWindows: boolean): string[] =>
  isWindows ? ['cmd', '/c', 'mkdir', native(path, true)] : ['mkdir', path]

/** Renames `from` to `to`; `overwrite` replaces an existing file (never use it for directories). */
export const moveArgv = (from: string, to: string, isWindows: boolean, overwrite = false): string[] =>
  isWindows
    ? ['cmd', '/c', 'move', ...(overwrite ? ['/y'] : []), native(from, true), native(to, true)]
    : ['mv', ...(overwrite ? ['-f'] : []), from, to]

/** The command line that deletes a directory with everything in it, without prompting. */
export const removeDirArgv = (path: string, isWindows: boolean): string[] =>
  isWindows ? ['cmd', '/c', 'rmdir', '/s', '/q', native(path, true)] : ['rm', '-rf', path]

/** The command line that deletes a file without prompting; a missing file is not an error on non-Windows. */
export const removeFileArgv = (path: string, isWindows: boolean): string[] =>
  isWindows ? ['cmd', '/c', 'del', '/f', '/q', native(path, true)] : ['rm', '-f', path]

// ---- texts ------------------------------------------------------------------------------------------------------

/** The local time of day of `ms` (epoch milliseconds) as `HH:MM`. */
export const clock = (ms: number): string => {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}`
}

/** A duration in milliseconds as `N min`, or `H h M min` from an hour up; rounded to the minute, negative as 0. */
export const minutes = (ms: number): string => {
  const m = Math.max(Math.round(ms / 60_000), 0)
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`
}

/** One sentence saying who holds the lock, for what, and when it should end (or that it is past its expected end). */
export const holderText = (o: Owner, now: number): string => {
  const left = o.expectedEndAt - now
  const end = left > 0 ? `expected to finish in about ${minutes(left)} (${clock(o.expectedEndAt)})` : `past its expected end (${clock(o.expectedEndAt)}) and still alive`
  return `${o.unreadable === true ? 'a session whose record is not readable yet' : `session ${o.sessionId}${o.agentId ? ` (agent ${o.agentId})` : ''}`} holds it for ${o.hardware || 'hardware'}${o.reason ? ` (${o.reason})` : ''}, ${end}`
}

/** A resource a command could not take: held by an owner, or next in line for a waiter that has not been given it yet. */
export type HeldView = { resource: string; holder: Owner | null; queuedFor?: Waiter }

/** The deny text of the hook: what the command needs, who has it, and what happens next for the caller. */
export const denyHeld = (labels: string, held: HeldView[], now: number, ctx: { agent: boolean; queued: boolean; ownMain: boolean }): string => {
  const who = (w: Waiter) => `session ${w.sessionId}${w.agentId ? ` (agent ${w.agentId})` : ''}`
  const parts = held.map(h => h.holder ? `${h.resource} is held: ${holderText(h.holder, now)}` : h.queuedFor ? `${h.resource} is next in line for ${who(h.queuedFor)}${h.queuedFor.reason ? ` (${h.queuedFor.reason})` : ''}` : `${h.resource} is not free`)
  const tail = ctx.ownMain
    ? ' It is held by your own main loop: ask it to acquire with shareWithSubagents (or to release it), then retry; the hardware_lock tool is the main loop\'s to call.'
    : ctx.agent && ctx.queued
      ? ' You are queued: do other ready work and retry this command later; it will run once the lock is reserved for you (check with hardware_lock status).'
      : ctx.queued
        ? ' This session is queued for it and is told when it is reserved for this session (hardware_lock status shows the queue): do other ready work meanwhile, do not poll, and do not run the command another way.'
        : ' Do other ready work meanwhile, or call the hardware_lock tool with action "acquire" for the resources to queue and be told when they are free. Do not poll, and do not run the command another way.'
  return `${TAG} This command needs exclusive use of hardware (${labels}), and ${parts.join('; ')}.${tail}`
}

/** The warning shown when a heavy command runs without the lock because enforcement is set to "warn". */
export const warnUnlocked = (labels: string): string =>
  `${TAG} This command needs exclusive use of hardware (${labels}), and the lock is not enforced (enforce is "warn"): it ran without taking the lock, so other sessions' measurements may be skewed.`

/** The prompt that wakes a waiting session: its resources are free and reserved for it for 2 minutes. */
export const freedPrompt = (resources: string[]): string =>
  `${TAG} The hardware you waited for (${resources.join(', ')}) is free and is now reserved for you for 2 minutes; you are no longer queued. Run your command (the reservation is used automatically and released when it ends), or call the hardware_lock tool with action "acquire" for the same resources to keep it for a longer run, and release it when the run is done. A reservation you do not use is released.`

/** The same notice as `freedPrompt`, worded as a note for a session that is busy and reaches the run later. */
export const freedNote = (resources: string[]): string =>
  `${TAG} The hardware you waited for (${resources.join(', ')}) is free and is now reserved for you for 2 minutes; you are no longer queued. When you reach the run that needs it, run the command (the reservation is used automatically) or call hardware_lock with action "acquire" to keep it for a longer run; a reservation you do not use is released.`
