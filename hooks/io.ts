import type { EngineInterface } from 'claude-code'

import { RENAME_RETRY_MS, RENAME_TRIES } from './logic'

// Engine call wrappers that never throw, and the timing helpers that bound a wait by a hook's budget.

/** How long a toast answering a button stays. */
export const TOAST_BRIEF_MS = 5_000
/** How long an ordinary toast stays. */
export const TOAST_MS = 8_000
/** How long a warning toast stays. */
export const TOAST_WARN_MS = 12_000
/** How long a toast about a failure to start stays. */
export const TOAST_ERROR_MS = 15_000
/** A file command (mkdir, move, remove) is given this long. */
const RUN_TIMEOUT_MS = 15_000
/** Below this much time a take is not started at all: it is answered "busy" at once. */
const MIN_TAKE_MS = 500
/** Below this much time a wait for work in flight is not started at all. */
const MIN_SETTLE_MS = 300
const RAND_RANGE = 1e9
const RAND_RADIX = 36

/** Shows a toast for `timeoutMs`; nothing on a surface without toasts. Never throws. */
export function toast($: EngineInterface, text: string, timeoutMs = TOAST_MS) {
  try { $.ui.toast(text, { timeoutMs }) } catch { /* a surface without toasts */ }
}

/** Appends `text` to the transcript as a user row the model reads. Never throws: a refused row is dropped. */
export async function note($: EngineInterface, text: string) {
  try {
    await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
  } catch { /* the engine refused the row */ }
}

/** A short random token for unique file names (not for security). */
export const rand = () => Math.floor(Math.random() * RAND_RANGE).toString(RAND_RADIX)

/** The message of a thrown value: an Error's message, else the value as text. */
export const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** The fields of an object (an event, a stored value), read by name with no assumption about their types. */
export const fieldsOf = (e: object): ReadonlyMap<string, unknown> => new Map(Object.entries(e))

/** An option read as a number: `v` when it is a finite number of at least 0, else `fallback`. */
export const numberOption = (v: unknown, fallback: number): number => {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

/** The strings of a value from the model: an array's strings, a non-blank string alone, else none. */
export const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' && v.trim() ? [v] : [])

/** Sleeps `ms` on the engine's clock; a wait cut short returns early. Never throws. */
export async function pause($: EngineInterface, ms: number): Promise<void> {
  try { await $.clock.sleep(ms) } catch { /* the wait was cut short */ }
}

/** Runs `argv` (15 s at most). Returns true when it exited 0; false when it failed, timed out or could not start. Never throws. */
export async function run($: EngineInterface, argv: string[]): Promise<boolean> {
  try { return (await $.process.run(argv, { timeoutMs: RUN_TIMEOUT_MS })).exitCode === 0 } catch { return false }
}

/** Runs `argv` for at most `timeoutMs`. Returns its standard output when it exited 0, else null. Never throws. */
export async function runOut($: EngineInterface, argv: string[], timeoutMs: number): Promise<string | null> {
  try {
    const done = await $.process.run(argv, { timeoutMs })
    return done.exitCode === 0 ? done.stdout : null
  } catch { return null }
}

/** Whether `path` exists; null when that could not be told. Never throws. */
export async function presence($: EngineInterface, path: string): Promise<boolean | null> {
  try { return await $.fs.exists(path) } catch { return null }
}

/** Whether `path` exists; false when that could not be told. Never throws. */
export async function exists($: EngineInterface, path: string): Promise<boolean> {
  return (await presence($, path)) === true
}

/** The text of the file at `path`, or null when it could not be read. Never throws. */
export async function readText($: EngineInterface, path: string): Promise<string | null> {
  try { return String(await $.fs.read(path)) } catch { return null }
}

/** The modification time of `path`, or undefined when it could not be had (it vanished). Never throws. */
export async function mtimeOf($: EngineInterface, path: string): Promise<number | undefined> {
  try { return (await $.fs.stat(path)).mtimeMs } catch { return undefined }
}

/** The entries of the folder at `path`, or null when it could not be listed. Never throws. */
export async function listDir($: EngineInterface, path: string): Promise<{ name: string; kind: string }[] | null> {
  try { return await $.fs.list(path) } catch { return null }
}

/**
 * Runs `argv`; a failure while `isLost` is false is taken as transient (a scanner holding the file) and retried, up to
 * RENAME_TRIES runs in all. Returns whether a run succeeded. Never throws.
 */
export async function retry($: EngineInterface, argv: string[], isLost: () => Promise<boolean>): Promise<boolean> {
  for (let i = 0; i < RENAME_TRIES; i++) {
    if (await run($, argv)) return true
    if (await isLost()) return false
    if (i < RENAME_TRIES - 1) await pause($, RENAME_RETRY_MS)
  }
  return false
}

/** What `within` answers when the work is not done in time or fails, and what becomes of a result that comes too late. */
export type WithinAnswers<T> = { busy: () => T; error: (message: string) => T; late: (result: T) => void }

/**
 * Runs `work` (lock work on this session's chain) and waits for it at most `ms` (a hook's budget is its own time, the wait
 * for this session's chain included): on time out the answer is `on.busy`, and a result that still arrives is handed to
 * `on.late`. A rejection is answered with `on.error` of its message. Fail closed. Never rejects.
 */
export function within<T extends { ok: boolean }>($: EngineInterface, ms: number, work: (abandoned: () => boolean) => Promise<T>, on: WithinAnswers<T>): Promise<T> {
  if (ms < MIN_TAKE_MS) return Promise.resolve(on.busy())
  return new Promise<T>(resolve => {
    let over = false
    const timer = $.clock.after(ms, () => { over = true; resolve(on.busy()) })
    work(() => over).then(
      r => { if (!over) { timer.cancel(); resolve(r) } else on.late(r) },
      (err: unknown) => { if (!over) { timer.cancel(); resolve(on.error(messageOf(err))) } },
    )
  })
}

/** Waits for `work` at most `ms` (not at all under 300 ms); what is not done by then goes on without the caller. Never rejects. */
export function settleWithin($: EngineInterface, work: Promise<unknown>, ms: number): Promise<void> {
  if (ms < MIN_SETTLE_MS) return Promise.resolve()
  return new Promise<void>(resolve => {
    const timer = $.clock.after(ms, () => resolve())
    work.then(() => { timer.cancel(); resolve() }, () => { timer.cancel(); resolve() })
  })
}

/**
 * The longest one dispatch of a hook waits on lock work, its own `$` calls included and `next(e)` not. The waits were
 * designed for the 10 s hook budget of earlier hosts; current hosts report 20 minutes or more, and do not count `$` calls.
 * Callers leave a margin of it for the hook's own answer.
 */
export const HOOK_CAP_MS = 10_000

/**
 * What a hook may still wait: `left` is the smaller of the host's remaining budget and what is left of HOOK_CAP_MS;
 * `beneath` runs `next(e)` without counting it; `aborted` says whether the dispatch was given up.
 */
export type Budget = { left: () => Promise<number>; beneath: <T>(run: () => Promise<T>) => Promise<T>; aborted: () => boolean }

/** What this file reads of a hook's `next`. */
type HookNext = { budget?: { remainingMs: number }; signal?: { aborted: boolean } }

/** The one place `next.budget` is read. Call it when the dispatch starts: HOOK_CAP_MS counts from then. */
export async function hookBudget($: EngineInterface, next: HookNext): Promise<Budget> {
  const start = await $.clock.now()
  let excluded = 0
  return {
    left: async () => {
      const own = HOOK_CAP_MS - ((await $.clock.now()) - start - excluded)
      return Math.min(next.budget?.remainingMs ?? own, own)
    },
    beneath: async run => {
      const from = await $.clock.now()
      try { return await run() } finally { excluded += (await $.clock.now()) - from }
    },
    aborted: () => next.signal?.aborted === true,
  }
}
