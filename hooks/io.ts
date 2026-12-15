import type { EngineInterface } from 'claude-code'

import { RENAME_RETRY_MS, RENAME_TRIES } from './logic'

// Engine call wrappers that never throw, and the timing helpers that bound a wait by a hook's budget.

/** Shows a toast for `timeoutMs`; nothing on a surface without toasts. Never throws. */
export function toast($: EngineInterface, text: string, timeoutMs = 8000) {
  try { $.ui.toast(text, { timeoutMs }) } catch { /* a surface without toasts */ }
}

/** Appends `text` to the transcript as a user row the model reads. Never throws: a refused row is dropped. */
export async function note($: EngineInterface, text: string) {
  try {
    await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
  } catch { /* the engine refused the row */ }
}

/** A short random token for unique file names (not for security). */
export const rand = () => Math.floor(Math.random() * 1e9).toString(36)

/** The message of a thrown value: an Error's message, else the value as text. */
export const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** The fields of an object (an event, a stored value), read by name with no assumption about their types. */
export const fieldsOf = (e: object): ReadonlyMap<string, unknown> => new Map(Object.entries(e))

/** An option read as a number: `v` when it is a finite number of at least 0, else `fallback`. */
export const numberOption = (v: unknown, fallback: number): number => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : fallback }

/** The strings of a value from the model: an array's strings, a non-blank string alone, else none. */
export const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' && v.trim() ? [v] : [])

/** Sleeps `ms` on the engine's clock; a wait cut short returns early. Never throws. */
export async function pause($: EngineInterface, ms: number): Promise<void> {
  try { await $.clock.sleep(ms) } catch { /* the wait was cut short */ }
}

/** Runs `argv` (15 s at most). Returns true when it exited 0; false when it failed, timed out or could not start. Never throws. */
export async function run($: EngineInterface, argv: string[]): Promise<boolean> {
  try { return (await $.process.run(argv, { timeoutMs: 15_000 })).exitCode === 0 } catch { return false }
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

/**
 * Runs `work` (lock work on this session's chain) and waits for it at most `ms` (a hook's budget is its own time, the wait
 * for this session's chain included): on time out the answer is "busy", and a result that still arrives is handed to
 * `undo`. A rejection is answered with its message. Fail closed.
 */
export function within<T extends { ok: boolean }>(
  $: EngineInterface, ms: number, work: (abandoned: () => boolean) => Promise<T>, onBusy: () => T, onError: (message: string) => T, undo: (late: T) => void,
): Promise<T> {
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

/** Waits for `work` at most `ms` (not at all under 300 ms); what is not done by then goes on without the caller. Never rejects. */
export function settleWithin($: EngineInterface, work: Promise<unknown>, ms: number): Promise<void> {
  if (ms < 300) return Promise.resolve()
  return new Promise<void>(resolve => {
    const timer = $.clock.after(ms, () => resolve())
    work.then(() => { timer.cancel(); resolve() }, () => { timer.cancel(); resolve() })
  })
}

/** The hook's own clock, read from `next`: what is left of its budget, and whether the dispatch was given up. */
export type Budget = { left: () => number; aborted: () => boolean }
