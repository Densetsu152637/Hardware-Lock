// Pure logic of Hardware Lock: shapes, staleness, pattern matching and the texts the model reads. No engine calls.

export const TAG = '[Hardware Lock]'

/** The holder rewrites `heartbeatAt` this often. */
export const HEARTBEAT_MS = 30_000
/** A lock whose heartbeat is older than this is stale and may be taken over; the same bound applies to a waiter. */
export const STALE_MS = 2 * 60_000
/** A waiting session looks at the lock this often (a file read; no model tokens). */
export const POLL_MS = 15_000
/** The longest a session may say it will hold the lock; a longer `expectedMinutes` is cut to it. */
export const MAX_EXPECTED_MIN = 24 * 60
export const DEFAULT_EXPECTED_MIN = 30
/** A rename that fails while its source still exists (an indexer or scanner holding it on Windows) is tried this often. */
export const RENAME_TRIES = 3
export const RENAME_RETRY_MS = 150
/** A tombstone older than this is deleted by whoever sees it. */
export const TOMB_SWEEP_MS = 60_000
/** More than this since a session's last tick means the machine slept or stalled: staleness is not judged for STALE_MS. */
export const TICK_GAP_MS = 2 * POLL_MS

export type Owner = {
  sessionId: string
  hardware: string
  reason: string
  acquiredAt: number
  expectedEndAt: number
  heartbeatAt: number
  /** Random per acquisition: proves a record is this holder's and not a later one's. */
  token: string
}

export type Waiter = {
  sessionId: string
  hardware: string
  reason: string
  /** Queue order: the earliest live waiter is woken first. */
  registeredAt: number
  /** Refreshed at every poll while waiting; stops once the waiter has been woken, so it ages out unless it acquires. */
  heartbeatAt: number
  /** Set when this waiter was told the lock is free. */
  notifiedAt?: number
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const str = (v: unknown): v is string => typeof v === 'string'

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
      }
    }
  } catch { /* not JSON */ }
  return null
}

/** The holder of a lock directory whose owner.json is missing or unreadable and which is not stale yet. */
export const unknownOwner = (mtime: number | undefined, now: number): Owner => ({
  sessionId: '(unreadable)', hardware: 'unknown hardware', reason: 'owner not readable yet', acquiredAt: mtime ?? now,
  expectedEndAt: (mtime ?? now) + STALE_MS, heartbeatAt: mtime ?? now, token: '',
})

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
      }
    }
  } catch { /* not JSON */ }
  return null
}

/**
 * A lock is stale when its owner's heartbeat is older than STALE_MS. A lock directory with no readable owner is a
 * holder caught between creating the directory and writing `owner.json`, so it is stale only once the directory itself
 * is older than STALE_MS (`dirMtime`); with no time known it is not stale.
 */
export const isStale = (owner: Owner | null, dirMtime: number | undefined, now: number): boolean => {
  if (owner) return now - owner.heartbeatAt > STALE_MS
  return dirMtime !== undefined && now - dirMtime > STALE_MS
}

export const isLiveWaiter = (w: Waiter, now: number): boolean => now - w.heartbeatAt <= STALE_MS

/** Live waiters in queue order. */
export const queueOf = (waiters: readonly Waiter[], now: number): Waiter[] =>
  waiters.filter(w => isLiveWaiter(w, now)).sort((a, b) => a.registeredAt - b.registeredAt || a.sessionId.localeCompare(b.sessionId))

/** Whether `sessionId` is first in line: no live waiter ahead of it. */
export const isHead = (waiters: readonly Waiter[], sessionId: string, now: number): boolean => {
  const q = queueOf(waiters, now)
  return q.length === 0 || q[0]?.sessionId === sessionId
}

// ---- heavy-run patterns -----------------------------------------------------------------------------------------

/** Where a command starts: the line start or after ; & | (, past spaces, VAR=value prefixes and wrappers such as sudo, time, nohup, nice, env, timeout N. */
const AT = String.raw`(?:^|[;&|(\n])\s*(?:\w+=\S*\s+)*(?:(?:sudo|time|nohup|nice(?:\s+-n\s+\S+)?|env|timeout\s+\S+)\s+(?:\w+=\S*\s+)*)*`

/** Heavy local runs: benchmarks, GPU and training, stress and soak, emulators, flashing. Fast test commands are not here. */
export const DEFAULT_PATTERNS: readonly string[] = [
  // benchmarks
  String.raw`\bcargo\s+(?:\+\S+\s+)?bench\b`,
  String.raw`--benchmark(?!-(?:disable|skip)\b)\b`,
  String.raw`\bhyperfine\b`,
  String.raw`\bcargo\s+(?:\+\S+\s+)?criterion\b`,
  String.raw`${AT}(?:(?:npx|yarn|bunx)\s+|pnpm\s+(?:exec\s+)?)?vitest\s+bench\b`,
  String.raw`\bgo\s+test\b.*-bench`,
  String.raw`\b(npm|pnpm|yarn|bun)\s+(run\s+)?bench(mark)?s?\b`,
  // GPU and training (nvidia-smi is a query, not a load)
  // a script is run, not mentioned: through an interpreter, or as ./script
  String.raw`(?:(?<![\w.-])python[\d.]*(?:\.exe)?|(?<![\w.-])py|\buv\s+run|\bpoetry\s+run(?:\s+python[\d.]*)?)\s+(?:-\S+\s+)*\S*train[\w-]*\.py\b`,
  String.raw`(?:^|[\s;&|(])\./\S*train[\w-]*\.py\b`,
  String.raw`\btorchrun\b`,
  String.raw`\baccelerate\s+launch\b`,
  String.raw`${AT}(?:sudo\s+)?deepspeed\b`,
  String.raw`\bnvidia-smi\s+(-lgc|-pl|-ac)\b`,
  // run as a command (at the start, or after ; & | or a subshell), not installed or read
  String.raw`${AT}(?:sudo\s+)?(?:\S*[\\/])?llama-bench(?:\.exe)?\b`,
  String.raw`${AT}(?:sudo\s+)?vllm\s+serve\b`,
  String.raw`\bdocker\s+(?:container\s+)?run\b[^;&|]*--gpus\b`,
  String.raw`\bpython[\d.]*(?:\.exe)?\s+-m\s+torch\.distributed\.(?:run|launch)\b`,
  // stress and soak
  // load generators run as commands, and stress/soak/load test scripts; not the English phrase
  String.raw`${AT}(?:sudo\s+)?(?:stress-ng|stress|locust|wrk|ab\s+-n|(?:k6|artillery)\s+run|vegeta\s+attack)(?![\w-])`,
  String.raw`\b(?:npm\s+run|pnpm(?:\s+run)?|yarn(?:\s+run)?|bun\s+run)\s+(?:stress|soak|load)[-:]?tests?\b`,
  String.raw`(?:(?<![\w.-])(?:python[\d.]*(?:\.exe)?|py|bash|sh|zsh|pwsh|powershell(?:\.exe)?|node|tsx|bun|uv\s+run)\s+(?:-\S+\s+)*|(?:^|[\s;&|(])\./)\S*(?:stress|soak|load)[-_]test\.(?:py|sh|ps1|js|ts)\b`,
  // emulators and simulators
  String.raw`\bemulator(\.exe)?\s+(-avd|@)`,
  String.raw`\bflutter\s+run\b`,
  String.raw`\bxcrun\s+simctl\s+boot\b`,
  // flashing attached devices
  String.raw`\bespflash\b`,
  String.raw`${AT}(?:sudo\s+)?(?:python[\d.]*(?:\.exe)?\s+(?:-m\s+)?)?esptool(?:\.py)?\b`,
  String.raw`\bavrdude\b`,
  String.raw`\bopenocd\b`,
  String.raw`\bdfu-util\b`,
  String.raw`\bprobe-rs\b`,
  String.raw`\bcargo\s+(?:\+\S+\s+)?flash\b`,
  String.raw`\bfastboot\s+flash\b`,
  String.raw`\bflash\s+\S*\.(bin|hex|elf|uf2|img)\b`,
]

/** The patterns of the option: split on newlines and semicolons, blanks dropped; an empty option is the built-in set. */
export const parsePatterns = (option: string): { patterns: RegExp[]; invalid: string[] } => {
  const texts = option.split(/[\r\n;]+/).map(t => t.trim()).filter(Boolean)
  const source = texts.length > 0 ? texts : [...DEFAULT_PATTERNS]
  const patterns: RegExp[] = []
  const invalid: string[] = []
  for (const text of source) {
    try { patterns.push(new RegExp(text, 'i')) } catch { invalid.push(text) }
  }
  return { patterns, invalid }
}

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
    while (j < text.length && text[j] !== c) j += text[j] === '\\' && c === '"' ? 2 : 1
    if (j >= text.length) return command
    const inner = text.slice(i + 1, j)
    if (QUOTE_RUNS[0]?.test(out)) out += inner.replace(/\s+/g, '_') // a path with spaces stays one word
    else if (QUOTE_RUNS.slice(1).some(r => r.test(out)) || (c === '"' && /\$\(|`/.test(inner))) out += inner
    i = j
  }
  return out.replace(/\u0000(\d+)\u0000/g, (_, n: string) => kept[Number(n)] ?? '')
}

/** The first pattern the command matches (prose removed first), as its source, or undefined. */
export const matchHeavy = (command: string, patterns: readonly RegExp[]): string | undefined => {
  const text = stripProse(command)
  return patterns.find(p => p.test(text))?.source
}

// ---- paths and commands -----------------------------------------------------------------------------------------

export const isWindowsPath = (path: string): boolean => /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\')

const fwd = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')

export type Layout = { root: string; lock: string; owner: string; waiters: string; isWindows: boolean; /** A lockRoot option that was refused (not an absolute local path), so the default folder is used. */ rejected?: string }

/**
 * Paths under `<lockRoot>`, else `<home>/.claude/hardware-lock`, in forward slashes (the engine's file calls take them on
 * every platform). A lockRoot must be an absolute local path (`C:\\dir` or `C:/dir` on Windows, `/dir` elsewhere): a
 * relative path, `~`, or a network (UNC) path is refused and the default folder is used, with `rejected` naming it.
 */
export const layoutOf = (home: string, lockRoot = ''): Layout => {
  const asked = lockRoot.trim()
  const isWindows = isWindowsPath(home) || isWindowsPath(asked)
  const isLocal = isWindows ? /^[A-Za-z]:[\\/]/.test(asked) : /^\/(?!\/)/.test(asked)
  const root = asked && isLocal ? fwd(asked) : `${fwd(home)}/.claude/hardware-lock`
  return { root, lock: `${root}/lock`, owner: `${root}/lock/owner.json`, waiters: `${root}/waiters`, isWindows, ...(asked && !isLocal ? { rejected: asked } : {}) }
}

/** The path as the shell commands want it: backslashes on Windows. */
export const native = (path: string, isWindows: boolean): string => (isWindows ? path.replace(/\//g, '\\') : path)

export const waiterPath = (l: Layout, sessionId: string): string => `${l.waiters}/${safeId(sessionId)}.json`
export const safeId = (id: string): string => id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128) || '_'

/** Exclusive create: succeeds for exactly one of any number of concurrent callers, and fails if the path exists. */
export const mkdirArgv = (path: string, isWindows: boolean): string[] =>
  isWindows ? ['cmd', '/c', 'mkdir', native(path, true)] : ['mkdir', path]

/** Renames `from` to `to`; `overwrite` replaces an existing file (never use it for directories). */
export const moveArgv = (from: string, to: string, isWindows: boolean, overwrite = false): string[] =>
  isWindows
    ? ['cmd', '/c', 'move', ...(overwrite ? ['/y'] : []), native(from, true), native(to, true)]
    : ['mv', ...(overwrite ? ['-f'] : []), from, to]

export const removeDirArgv = (path: string, isWindows: boolean): string[] =>
  isWindows ? ['cmd', '/c', 'rmdir', '/s', '/q', native(path, true)] : ['rm', '-rf', path]

export const removeFileArgv = (path: string, isWindows: boolean): string[] =>
  isWindows ? ['cmd', '/c', 'del', '/f', '/q', native(path, true)] : ['rm', '-f', path]

// ---- texts ------------------------------------------------------------------------------------------------------

export const clock = (ms: number): string => {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}`
}

export const minutes = (ms: number): string => {
  const m = Math.max(Math.round(ms / 60_000), 0)
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`
}

export const holderText = (o: Owner, now: number): string => {
  const left = o.expectedEndAt - now
  const end = left > 0 ? `expected to finish in about ${minutes(left)} (${clock(o.expectedEndAt)})` : `past its expected end (${clock(o.expectedEndAt)}) and still alive`
  return `session ${o.sessionId} holds it for ${o.hardware || 'hardware'}${o.reason ? ` (${o.reason})` : ''}, ${end}`
}

export const DENY_NO_LOCK = (matched: string, holder?: Owner | null, now = 0): string =>
  `${TAG} This command looks like a heavy hardware run (matched ${matched}), and this session does not hold the hardware lock` +
  (holder
    ? `; it is held by ${holder.sessionId.startsWith('(') ? 'a session whose record is not readable yet' : `session ${holder.sessionId}`} for ${holder.hardware || 'hardware'}` +
      `${holder.expectedEndAt > now ? ` until about ${clock(holder.expectedEndAt)}` : `, past its expected end (${clock(holder.expectedEndAt)}) and still alive`}. `
    : '. ') +
  'Call the hardware_lock tool with action "acquire" (hardware: what you will load, reason, expectedMinutes) and run the command only once it returns acquired: true. ' +
  'If it says another session holds the lock, do other ready work meanwhile; you are queued and will be told when the lock frees. Call action "release" when the run is done.'

export const WARN_NO_LOCK = (matched: string): string =>
  `${TAG} This command looks like a heavy hardware run (matched ${matched}) and this session does not hold the hardware lock. ` +
  'Acquire it first with the hardware_lock tool (action "acquire") and release it when done, so concurrent sessions do not skew each other\'s measurements.'

export const FREED_PROMPT =
  `${TAG} The hardware lock you waited for is free, and this session is no longer queued. Acquire it now with the hardware_lock tool (action "acquire") and continue the run you were holding for; ` +
  'if it returns acquired: false because another session took it first, you are queued again and will be told when it frees, so keep working on other ready tasks. Release it when the run is done.'

export const FREED_NOTE =
  `${TAG} The hardware lock you waited for is now free, and this session is no longer queued. When you reach the run that needs it, call hardware_lock with action "acquire" (if it is taken by then you are queued again); release it when the run is done.`
