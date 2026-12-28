import { programCalls } from './programs'
import type { Shell } from './adjust'
import { COUNT_VARIABLES } from './linevars'
import { closingQuote, commentEnd, escapesNext, isAnsi, isInData } from './quoting'
import type { Owner, Waiter } from './records'

// Pure logic of Hardware Lock: staleness, the queue order, pattern matching, paths and the texts the model reads. No engine
// calls. The records on disk and their parsers live in records.ts.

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
/**
 * An aged waiter stops claiming when its owner has not asked again for this long: as long as a holder is assumed to run
 * when it does not say, so what was running when it asked last has normally ended by then. It stays in line, is told
 * once, and claims again, from its old place, as soon as it asks.
 */
export const CLAIM_LAPSE_MS = DEFAULT_EXPECTED_MIN * 60_000

/** Whether nobody has asked for this wait for CLAIM_LAPSE_MS. A waiter of a session before 0.4.12 does not say when it was asked for: it never lapses. */
export const hasLapsed = (w: { askedAt?: number }, now: number): boolean => w.askedAt !== undefined && now - w.askedAt > CLAIM_LAPSE_MS
/** How many waiters of a resource are looked at when deciding who is next in line. */
export const QUEUE_SCAN = 8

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
export const AT = String.raw`(?:^|[;&|(\n])\s*(?:\w+=\S*\s+)*(?:(?:do|then|else|sudo|time|nohup|nice(?:\s+-n\s+\S+)?|env|timeout(?:\s+-{1,2}[A-Za-z][\w-]*(?:=\S+)?(?:\s+\d+[smhd]?(?=\s+\d))?)*\s+\S+)\s+(?:\w+=\S*\s+)*)*`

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

// Commands that take a here-document as text: they publish or record it and run nothing.
const TEXT_TAKER = /^\s*(?:\w+=\S*\s+)*(?:gh\s+(?:issue|pr|release|api|gist)\b|git(?:\s+-[Cc]\s+\S+)*\s+(?:commit|tag|notes)\b)/
/** The quoted value of an option that holds words (a title, a message): no part of what the line runs. */
const WORDS_OPTION = /(\s(?:--title|--body|--message|--subject|--notes|-t|-m|-b)(?:=|\s+))(?:'[^']*'(?:\\'|'[^']*')*|"(?:\\.|[^"\\$`])*")/g
/** An interpreter that reads its program from the here-document: flags, then nothing or `-` and its arguments. */
const PROGRAM_ON_STDIN = /^\s*(?:\w+=\S*\s+)*(?:[^\s;&|()]*[\\/])?(python[\d.]*|py|node)(?:\.exe)?(?:\s+(?!-[A-Za-z]*[cmep]\b)--?[A-Za-z][\w-]*(?:=\S+)?)*(?:\s+-(?:\s+[^\s<>-][^\s<>]*)*)?\s*$/i
/** Commands whose unquoted arguments are words to print or to search for. */
const PRINTS = new RegExp(`(${AT}(?:echo|printf|grep|egrep|fgrep|rg|findstr|Write-Host|Write-Output|Select-String))(?=[ \\t])[^;&|\\n\`$()<>{}\\u0000]*?(?=[ \\t]*(?:2>(?:&1|/dev/null)[ \\t]*)?(?:$|;|\\n|&&|\\|\\||\\|[ \\t]*(?:head|tail|wc|sort|uniq)\\b[^|>;&\\n]*(?=$|;|\\n|&&|\\|\\|)))`, 'gi')
/** Somewhere output is run: nothing printed is then taken for data. */
const PIPED_INTO_RUN = /\|&?\s*(?:sudo\s+)?(?:[^\s|;&]*[\\/])?(?:bash|sh|zsh|dash|ksh|pwsh|powershell|cmd|python[\d.]*|py|node|perl|ruby|iex|Invoke-Expression|xargs|parallel|source)\b/i
/** How much of the text before a quote says whether it is run. */
const QUOTE_CONTEXT = 2_000

/** The command substitutions of a text (`$(...)`, and in Bash backticks), the only parts of it a shell runs; null when one is open. */
const substitutions = (text: string, shell: Shell = 'Bash'): string | null => {
  const found: string[] = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] === (shell === 'PowerShell' ? '`' : '\\')) { i++; continue }
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1)
      if (end < 0) return null
      found.push(text.slice(i, end + 1))
      i = end
    } else if (text.startsWith('$(', i)) {
      let depth = 0, j = i + 1
      for (; j < text.length; j++) {
        if (text[j] === '(') depth++
        else if (text[j] === ')' && --depth === 0) break
      }
      if (j >= text.length) return null
      const part = text.slice(i, j + 1)
      // A quoted, escaped or commented `)`, or a `case` arm, may not be where the substitution ends.
      if (/["'\\#]|\bcase\b/.test(part)) return null
      found.push(part)
      i = j
    }
  }
  return found.join(' ')
}

/** What may run what a program on standard input printed or wrote. */
const RUNS_OUTPUT = /(?<![\w.-])(?:bash|sh|zsh|dash|ksh|pwsh|powershell|cmd|iex|Invoke-Expression|eval|source|ssh|wsl)(?:\.exe)?(?![\w.-])|<\(|\.\/|(?:^|[;&|\n])[ \t]*\.[ \t]|\bwhile\s+read\b/i
/** An interpreter given a script file, which the program may have written. */
const RUNS_SCRIPT = /(?<![\w.-])(?:python[\d.]*|py|node|deno|perl|ruby)(?:\.exe)?(?:[ \t]+-[\w-]+)*[ \t]+[^\s;&|<>-][^\s;&|<>]*\.(?:py|js|mjs|cjs|ts|pl|rb)\b/i
/** A command word the text does not name: a variable, a substitution or an absolute path. */
const RUNS_UNNAMED = /(?:^|[;&|\n]|\b(?:do|then|else)\b)[ \t]*["']?(?:\$\(|\$\{?\w+\}?(?![\w:}]*[ \t]*\+?=)|[\\/]|[A-Za-z]:[\\/])/
/** The command that reads the here-document, at the end of the text before the `<<`. */
const OWN_PROGRAM = /[^\s;&|()$"'`]*(?<![\w.-])(?:python[\d.]*|py|node)(?:\.exe)?(?![\w.-])[^;&|()\n]*$/i
/** A quoted word of a test run, or the value of HWLOCK_GPU or of a job count's variable: it says what runs, so it is kept. */
const TEST_WORD = /^[\w:.,=+\/\\ -]+$/
const TEST_CONTEXT = new RegExp(String.raw`(?:(?<![\w-])cargo(?:\.exe)?\s[^;&|\n]*|[\\/]deps[\\/][^;&|\n]*\s|\b(?:HWLOCK_GPU|${COUNT_VARIABLES})[ \t]*=[ \t]*)$`)

/** An interpreter given its program as an argument: `python -c "..."`, `node -e '...'`. */
const PROGRAM_IN_ARGUMENT = /(?:^|[\s;&|(\\/])(python[\d.]*|py|node)(?:\.exe)?(?:\s+-{1,2}[A-Za-z][\w-]*(?:=\S+)?)*?\s+(?:-c|-e|--eval)\s*$/i

/**
 * What counts of a program given as an argument, between the line's `before` and `after`: the command lines it starts, or
 * null for all of its text when that cannot be told, or when the line may run what the program prints or writes.
 */
const argumentRuns = (before: string, after: string, body: string, quote: string): string | null => {
  const program = PROGRAM_IN_ARGUMENT.exec(before)?.[1]
  if (program === undefined || (quote === '"' && /[$`]/.test(body))) return null
  const around = `${before.replace(OWN_PROGRAM, '')}\n${after}`
  if ([RUNS_OUTPUT, RUNS_SCRIPT, RUNS_UNNAMED].some(r => r.test(around)) || PIPED_INTO_RUN.test(after)) return null
  const text = quote === '"' ? body.replace(/\\(["\\])/g, '$1') : body
  return programCalls(text, program.toLowerCase() === 'node' ? 'node' : 'python', stripProse)?.map(call => `\n${call}\n`).join('') ?? null
}

/** The line of a test runner: its quoted arguments are file names, patterns and flag values that say what it runs. */
const RUNNER_CONTEXT = /(?<![\w-])(?:(?:node|tsx)(?:\.exe|\.cmd)?\s(?:[^;&|\n]*\s)?--test(?![\w-])|jest(?:\.cmd)?(?![\w.-])|vitest\s+run|playwright\s+test|deno\s+test|-m\s+unittest)(?:[^;&|\n]*)[\s=]$/i

/**
 * What of the body of a here-document counts, when the line's `before` and `after` the `<<` say who reads it: null for all
 * of it (it is run, or it cannot be told), else only the given text. `isQuoted`: the shell expands nothing in the body.
 */
const heredocRuns = (before: string, after: string, body: string, isQuoted: boolean, around: string): string | null => {
  const header = `${before}${after}`.replace(WORDS_OPTION, '$1""')
  const owner = before.split(/&&|[;|(]|(?<![<>])&(?![\d>])/).pop() ?? ''
  const isRun = INTERP.test(header)
  if (!isRun && (TEXT_TAKER.test(owner) || WRITES.test(header) || STDIN_DATA.test(header))) return isQuoted ? '' : substitutions(body)
  const program = PROGRAM_ON_STDIN.exec(owner)
  if (!program || [RUNS_OUTPUT, RUNS_SCRIPT, RUNS_UNNAMED].some(r => r.test(around)) || INTERP.test(after) || PIPED_INTO_RUN.test(after) || (!isQuoted && /\$\(|`/.test(body))) return null
  const lines = body.split('\n').slice(0, -1).join('\n')
  const calls = programCalls(lines, (program[1] as string).toLowerCase() === 'node' ? 'node' : 'python', stripProse)
  return calls === null ? null : calls.join('\n')
}

/**
 * The command with prose removed, so that words in text do not look like a run. Removed: the body of a here-document or
 * PowerShell here-string whose line only writes it to a file or prints it, and the contents of quoted strings. Kept: a
 * body whose line names or pipes into a shell or interpreter (or an evaluator), a quoted string that is itself run
 * (QUOTE_RUNS, or a double-quoted string with a command substitution in it), and every command word. Comments are
 * removed too. Quotes follow `shell`'s rules, and the quoted and unquoted parts of one word are read alike. Anything
 * not well formed (an unclosed quote or heredoc) returns the text unchanged: matching the raw text is the safe side.
 */
export const stripProse = (command: string, shell: Shell = 'Bash'): string => {
  let text = command.replace(/\r\n/g, '\n')
  // PowerShell reads typographic quotes as quotes, so they are read as the plain ones.
  if (shell === 'PowerShell') text = text.replace(/[\u2018-\u201B]/g, "'").replace(/[\u201C-\u201E]/g, '"')
  // Kept bodies sit behind a marker while quotes are processed, so quotes inside them are not parsed.
  const kept: string[] = []
  const hold = (body: string) => `\u0000${kept.push(body) - 1}\u0000`
  // Here-documents.
  for (let from = 0; ;) {
    const open = /(?<!<)<<(?!<)(-?)[ \t]*(\\?)(['"]?)([A-Za-z_]\w*)\3/g
    open.lastIndex = from
    const m = open.exec(text)
    if (!m) break
    if (isInData(text, m.index, shell)) { from = m.index + 2; continue }
    const bodyAt = text.indexOf('\n', m.index + m[0].length)
    if (bodyAt < 0) return command
    const lines = text.slice(bodyAt + 1).split('\n')
    const end = lines.findIndex(l => (m[1] ? l.trimStart() : l) === m[4])
    if (end < 0) return command
    const body = lines.slice(0, end + 1).join('\n')
    const header = text.slice(text.lastIndexOf('\n', m.index) + 1, bodyAt)
    const at = m.index - (text.lastIndexOf('\n', m.index) + 1)
    // The lines around the here-document: before it, the rest of its line, and after its end.
    const around = `${text.slice(0, m.index).replace(OWN_PROGRAM, '')}\n${header.slice(at + m[0].length)}\n${text.slice(bodyAt + 1 + body.length)}`
    const before = text.slice(text.lastIndexOf('\n', m.index) + 1, m.index)
    const runs = heredocRuns(before, header.slice(at + m[0].length), body, (m[2] || m[3]) !== '', around)
    const marker = runs === '' ? '' : `${hold(runs ?? body)}\n`
    text = text.slice(0, bodyAt + 1) + marker + text.slice(bodyAt + 1 + body.length + 1)
    from = bodyAt + 1 + marker.length
  }
  // PowerShell here-strings.
  for (let from = 0; ;) {
    const open = /@(['"])[ \t]*\n/g
    open.lastIndex = from
    const m = open.exec(text)
    if (!m) break
    if (isInData(text, m.index, shell)) { from = m.index + 2; continue }
    const close = text.indexOf(`\n${m[1]}@`, m.index + m[0].length - 1)
    if (close < 0) return command
    const end = close + 3
    const lineEnd = text.indexOf('\n', end)
    const header = text.slice(text.lastIndexOf('\n', m.index) + 1, m.index) + text.slice(end, lineEnd < 0 ? text.length : lineEnd)
    const outside = text.slice(0, m.index) + text.slice(end)
    const before = text.slice(text.lastIndexOf('\n', m.index) + 1, m.index)
    // As for a here-document: a commit or a pull request takes it as text, whatever its title or message names.
    const owner = before.replace(WORDS_OPTION, '$1""').split(/&&|[;|(]|(?<![<>])&(?![\d>])/).pop() ?? ''
    const isTaken = TEXT_TAKER.test(owner) || STDIN_DATA.test(header)
    const isData = (isTaken || WRITES.test(header) || /^\s*\$\w+\s*=\s*$/.test(before)) && !INTERP.test(outside.replace(WORDS_OPTION, '$1""'))
    // In @"..."@ a $(...) still runs.
    const ran = m[1] === '"' ? substitutions(text.slice(m.index + 2, close), 'PowerShell') : ''
    const marker = !isData ? hold(text.slice(m.index, end)) : ran === '' ? '' : hold(ran ?? text.slice(m.index, end))
    text = text.slice(0, m.index) + marker + text.slice(end)
    from = m.index + marker.length
  }
  // Quoted strings and comments.
  let out = ''
  // A quote with a word stuck to it ('it's) reads as a slip of the pen: nothing printed is then taken for data.
  let isOdd = false
  // The text before the first quote of the word being read: it says whether the whole word is run ('a'\''b' is one word).
  let wordContext: string | null = null
  let inTicks = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string
    // Escaped, a quote or a # is a plain character.
    if (escapesNext(text, i, shell)) { out += c + text[++i]; continue }
    const comment = commentEnd(text, i, shell, inTicks)
    if (comment > i) { i = comment - 1; wordContext = null; continue }
    if (c !== '"' && c !== "'") {
      // The $ of $'...' and $"..." is part of the quote.
      if (c === '$' && shell === 'Bash' && /["']/.test(text[i + 1] ?? '') && text[i - 1] !== '$') continue
      if (c === '`' && shell === 'Bash') inTicks = !inTicks
      if (/[\s;&|<>()]/.test(c)) wordContext = null
      out += c
      continue
    }
    const j = closingQuote(text, i, shell)
    if (j < 0) return command
    const written = text.slice(i + 1, j)
    // In $'...' an escaped line break is one: what follows it starts a command of the script.
    const inner = isAnsi(text, i, shell) ? written.replace(/\\(.)/g, (_, e: string) => (e === 'n' ? '\n' : e === 't' ? '\t' : e)) : written
    const context: string = wordContext ?? out.slice(-QUOTE_CONTEXT)
    wordContext = context
    const substitutes = c === '"' && (shell === 'PowerShell' ? /\$\(/ : /\$\(|`/).test(inner)
    if (QUOTE_RUNS[0]?.test(context)) out += inner.replace(/\s+/g, '_') // a path with spaces stays one word
    // A test runner's quoted argument, kept as one word with nothing in it that would start a command of its own.
    else if (!/\$\(|`/.test(inner) && RUNNER_CONTEXT.test(context)) out += inner.replace(/[^\w.\\/:*?[\]{},=@+$-]+/g, '_')
    else if (QUOTE_RUNS.slice(1).some(r => r.test(context))) out += argumentRuns(context, text.slice(j + 1), inner, c) ?? inner
    else if (substitutes) out += substitutions(inner, shell) ?? inner
    else if (TEST_WORD.test(inner) && TEST_CONTEXT.test(context)) out += inner.replace(/\s+/g, '_')
    else if (/\w/.test(text[j + 1] ?? '')) isOdd = true
    i = j
  }
  if (!isOdd && !PIPED_INTO_RUN.test(out)) out = out.replace(PRINTS, '$1')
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
export type HeldView = { resource: string; holder: Owner | null; queuedFor?: Waiter; /** Lease mode: why it does not fit, when no holder alone explains it (measured use, a share too large). */ note?: string }

/** The other way of a refused, queued owner: said by the shell guard. */
export const OR_WAIT = 'When nothing else is left to do, call hardware_lock with action "wait" (no resources needed): it returns with the lease held, then run the command and release.'

/** The deny text of the hook: what the command needs, who has it, and what happens next for the caller. */
export const denyHeld = (labels: string, held: HeldView[], now: number, ctx: { agent: boolean; queued: boolean; ownMain: boolean; leases?: boolean; /** What the caller's own leases mean for it; with `blocks` nothing else is to be awaited. */ own?: { blocks: boolean; text: string } }): string => {
  const who = (w: Waiter) => `session ${w.sessionId}${w.agentId ? ` (agent ${w.agentId})` : ''}`
  const parts = held.map(h => h.holder ? `${h.resource} is held: ${holderText(h.holder, now)}${h.note ? ` (${h.note})` : ''}` : h.queuedFor ? `${h.resource} is next in line for ${who(h.queuedFor)}${h.queuedFor.reason ? ` (${h.queuedFor.reason})` : ''}` : h.note ? `${h.resource}: ${h.note}` : `${h.resource} is not free`)
  const tail = ctx.own?.blocks ? '' : ctx.ownMain
    ? ' It is held by your own main loop: ask it to acquire with shareWithSubagents (or to release it), then retry; the hardware_lock tool is the main loop\'s to call.'
    : ctx.agent && ctx.queued
      ? ` You are queued: do other ready work and retry this command later; it will run once the lock is reserved for you (check with hardware_lock status). ${OR_WAIT}`
      : ctx.queued
        ? ` This session is queued for it and is told when it is reserved for this session (hardware_lock status shows the queue): do other ready work meanwhile, do not poll, and do not run the command another way. ${OR_WAIT}`
        : ' Do other ready work meanwhile, or call the hardware_lock tool with action "acquire" for the resources to queue and be told when they are free. Do not poll, and do not run the command another way.'
  return `${TAG} This command needs ${ctx.leases ? 'a share of' : 'exclusive use of'} hardware (${labels}), and ${parts.join('; ')}.${tail}${ctx.own?.text ?? ''}`
}

/** The warning shown when a heavy command runs without the lock because enforcement is set to "warn". */
export const warnUnlocked = (labels: string): string =>
  `${TAG} This command needs exclusive use of hardware (${labels}), and the lock is not enforced (enforce is "warn"): it ran without taking the lock, so other sessions' measurements may be skewed.`

/** The prompt that wakes a waiting session: its resources are free and reserved for it for 2 minutes. */
export const freedPrompt = (resources: string[]): string =>
  `${TAG} The hardware you waited for (${resources.join(', ')}) is free and is now reserved for you for 2 minutes; you are no longer queued. Run your command (the reservation is used automatically and released when it ends), or call the hardware_lock tool with action "acquire" for the same resources to keep it for a longer run, and release it when the run is done. A reservation you do not use is released.`

/** Tells an owner, once, that its wait claims nothing any more (see CLAIM_LAPSE_MS). */
export const lapsedPrompt = (resources: string[]): string =>
  `${TAG} You are still in line for ${resources.join(', ')}, but nothing was asked for it for ${CLAIM_LAPSE_MS / 60_000} minutes, so no hardware is held back for you any more: smaller jobs may go first. You will still be told when it is free for you. If you need it, run the command or call hardware_lock with action "acquire" again: your place in line and its claim come back at once. If you do not, call it with action "release" to leave the line.`

/** The same notice as `freedPrompt`, worded as a note for a session that is busy and reaches the run later. */
export const freedNote = (resources: string[]): string =>
  `${TAG} The hardware you waited for (${resources.join(', ')}) is free and is now reserved for you for 2 minutes; you are no longer queued. When you reach the run that needs it, run the command (the reservation is used automatically) or call hardware_lock with action "acquire" to keep it for a longer run; a reservation you do not use is released.`
