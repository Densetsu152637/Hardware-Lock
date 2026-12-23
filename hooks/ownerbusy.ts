import type { EngineInterface } from 'claude-code'

import { TAG, mkdirArgv, moveArgv, removeFileArgv } from './logic'
import type { Layout } from './logic'
import { exists, pause, presence, rand, readText, retry, run } from './io'

// The owner's switch "I'm using the PC": one record for the whole machine, in the lock folder every session shares. It is
// written by renaming a finished temp file onto it, so a reader sees the old record or the new one, and it is read again
// at every admission, so it binds every session at once and outlives all of them. The record is a plain file: whoever
// can write the lock folder can turn the switch, so the checks on who may turn it are a guard, not a wall.

/** The cores a heavy job may be sized to while the switch is on, when the person does not say. */
export const DEFAULT_BUSY_CORES = 4
/** The most cores the switch accepts as its limit. */
export const MAX_BUSY_CORES = 1024
/** The version of the record's fields. */
const RECORD_VERSION = 1
const JSON_INDENT = 2
/** A record that exists but cannot be read is read again this often, this many times: a replace is in flight. */
const READ_TRIES = 3
const READ_RETRY_MS = 40
/** A change is made again on a newer record at most this many times. */
const WRITE_TRIES = 4
const MINUTE_MS = 60_000
const MINUTES_PER_HOUR = 60

/** The switch as stored: whether it is on, since when (epoch ms), the core limit, whether graphics card leases are refused, and whether the person closed its widget. */
export type BusySwitch = { on: boolean; since: number; cores: number; gpuBlocked: boolean; widgetClosed: boolean }

/** One reading of the switch: `damaged` says its record exists and could not be understood, which counts as off. */
export type BusyRead = { sw: BusySwitch; damaged: boolean }

/** The switch before anybody set it. */
export const BUSY_OFF: Readonly<BusySwitch> = { on: false, since: 0, cores: DEFAULT_BUSY_CORES, gpuBlocked: true, widgetClosed: false }

/** The record's path under the lock folder. */
export const busyPath = (l: Layout): string => `${l.root}/owner-busy.json`

/** Whether `n` is a core limit the switch accepts. */
export const isCoreLimit = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= MAX_BUSY_CORES

/** The switch a record's text holds, or null when the text is not a record of this version. Pure. */
export const parseBusy = (text: string): BusySwitch | null => {
  try {
    const v: unknown = JSON.parse(text)
    if (typeof v !== 'object' || v === null) return null
    const f = new Map(Object.entries(v))
    const [on, since, cores, gpuBlocked] = [f.get('on'), f.get('since'), f.get('cores'), f.get('gpuBlocked')]
    if (f.get('v') !== RECORD_VERSION || typeof on !== 'boolean' || typeof since !== 'number' || !Number.isFinite(since) || !isCoreLimit(cores) || typeof gpuBlocked !== 'boolean') return null
    return { on, since, cores, gpuBlocked, widgetClosed: f.get('widgetClosed') === true }
  } catch { return null }
}

/**
 * Reads the switch. No record is off; one that cannot be read or understood is off and `damaged` (a read that fails is
 * tried again a few times first, since a replace may be in flight). Never throws.
 */
export async function readBusy($: EngineInterface, l: Layout): Promise<BusyRead> {
  const path = busyPath(l)
  if ((await presence($, path)) === false) return { sw: BUSY_OFF, damaged: false }
  for (let i = 0; i < READ_TRIES; i++) {
    const text = await readText($, path)
    const sw = text === null ? null : parseBusy(text)
    if (sw) return { sw, damaged: false }
    if (text !== null) break
    if (i < READ_TRIES - 1) await pause($, READ_RETRY_MS)
  }
  return (await presence($, path)) === false ? { sw: BUSY_OFF, damaged: false } : { sw: BUSY_OFF, damaged: true }
}

/** Whether two readings hold the same switch. */
export const sameSwitch = (a: BusySwitch, b: BusySwitch): boolean =>
  a.on === b.on && a.since === b.since && a.cores === b.cores && a.gpuBlocked === b.gpuBlocked && a.widgetClosed === b.widgetClosed

/** A change of the switch: what it becomes from what it is at `at` (epoch ms). Pure, so it can be made again on a newer reading. */
export type BusyEdit = (cur: BusySwitch, at: number) => BusySwitch

/**
 * Changes the switch: reads it, applies `edit`, writes the result to a temp file beside the record, and reads the
 * record once more before renaming the file onto it. When another window changed it meanwhile the edit is made again
 * on what that window wrote, so neither undoes the other. An edit that changes nothing writes nothing.
 * @returns the switch as it stands after the change
 * @throws when the record could not be replaced, or kept changing under every try
 */
export async function changeBusy($: EngineInterface, l: Layout, edit: BusyEdit): Promise<BusySwitch> {
  if (!(await exists($, l.root))) await run($, mkdirArgv(l.root, l.isWindows))
  let seen = await readBusy($, l)
  for (let i = 0; i < WRITE_TRIES; i++) {
    const next = edit(seen.sw, await $.clock.now())
    if (!seen.damaged && sameSwitch(next, seen.sw)) return next
    const tmp = `${l.root}/owner-busy-${await $.clock.now()}-${rand()}.tmp`
    await $.fs.write(tmp, JSON.stringify({ v: RECORD_VERSION, ...next }, null, JSON_INDENT))
    const now = await readBusy($, l)
    if (now.damaged === seen.damaged && sameSwitch(now.sw, seen.sw)) {
      if (await retry($, moveArgv(tmp, busyPath(l), l.isWindows, true), async () => false)) return next
      await run($, removeFileArgv(tmp, l.isWindows))
      throw new Error('the switch could not be saved')
    }
    await run($, removeFileArgv(tmp, l.isWindows))
    seen = now
  }
  throw new Error('the switch kept changing under this change; try again')
}

// ---- words ----------------------------------------------------------------------------------------------------------

/** How long the switch has been on at `now` (or anything else, since `since`), for people: `14 min`, `2 h 05 min`. */
export const busyFor = (sw: Pick<BusySwitch, 'since'>, now: number): string => {
  const mins = Math.max(Math.round((now - sw.since) / MINUTE_MS), 0)
  return mins < MINUTES_PER_HOUR ? `${mins} min` : `${Math.floor(mins / MINUTES_PER_HOUR)} h ${String(mins % MINUTES_PER_HOUR).padStart(2, '0')} min`
}

/** The limits of a switch that is on, in a few words: `1 job · 4 cores · no GPU`. */
export const limitsText = (sw: BusySwitch): string => `1 job · ${sw.cores} core${sw.cores === 1 ? '' : 's'} · ${sw.gpuBlocked ? 'no GPU' : 'GPU allowed'}`

/** The text under the prompt while the switch is on. */
export const busyStatus = (sw: BusySwitch): string => `🧑 Owner is using the PC: ${limitsText(sw)}`

/** Why a graphics card lease is refused while the switch is on. */
export const GPU_REFUSED = 'graphics card leases are refused while the owner uses the PC'
/** Why a second heavy job is refused while the switch is on. */
export const ONE_AT_A_TIME = 'one heavy job at a time while the owner uses the PC, and this one has the place'

/** What every refusal says while the switch is on: who is at the machine, for how long, the limits, and what becomes of the job. */
export const busyNote = (sw: BusySwitch, now: number): string =>
  `${TAG} The owner is using the PC (switched on ${busyFor(sw, now)} ago): one heavy job at a time, sized to at most ${sw.cores} core${sw.cores === 1 ? '' : 's'}${sw.gpuBlocked ? ', and no graphics card lease' : ''}. `
  + 'A refused job is queued and has its turn when these limits allow it, or when the owner switches this off (/hwlock busy off); small commands are not held.'
