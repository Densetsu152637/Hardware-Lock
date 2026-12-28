import type { EngineInterface } from 'claude-code'

import { removeFileArgv, safeId } from './logic'
import type { Lease } from './records'
import { listDir, readText, run } from './io'
import type { LeaseEntry } from './leasefs'
import type { Derived } from './samples'
import type { Ctx } from './state'
import type { V2 } from './ledgerguard'

// External holders: a program that is not a Claude session (Imperium's model runtime, a training daemon) holds hardware
// by writing a record into `v2/external/<id>.json`. The lock counts it as a lease for as long as the record's process
// runs, shows it by its label, and reclaims the record once that process is gone, so a crash never strands capacity.
// A record is written whole (a temp file renamed onto the final name), so it is never read half written.

/** The record of an external holder: `v2/external/<id>.json`. */
export type ExternalHolder = {
  v: 1
  /** The file's name without `.json`; also the lease id suffix. */
  id: string
  /** The process whose life the holding lasts; the holding ends when it does. */
  pid: number
  /** What shows in the status and the pane, such as `imperium runtime: qwen3-coder-30b resident`. */
  hardware: string
  reason: string
  /** Amount held per resource id, in the resource's unit. Every amount is above 0. */
  amounts: Record<string, number>
  acquiredAt: number
  /** The process's image name (`llama-server.exe`), checked with the pid so a reused pid is not the holder. Absent: the pid alone. */
  image?: string
  /** The process's start time, ms since the epoch, checked within START_SLACK_MS. Absent: not checked. */
  procStartedAt?: number
}

/** The name of an external lease, which is also what a scan calls its directory. */
export const EXTERNAL_PREFIX = 'external-'
/** A record bigger than this is not read. */
const MAX_RECORD_CHARS = 4096
const MAX_AMOUNT = 1e9
const MAX_PID = 2 ** 31
const MAX_RESOURCES = 16
const MAX_LABEL = 200
/** What an external lease's `expectedEndAt` is: this long after the scan that read it, so the pane never calls it overdue. */
const EXPECTED_MS = 60 * 60_000
/** How far a process's start time may be from the record's. */
const START_SLACK_MS = 10_000
/** A verified start time is trusted this long (reading it starts PowerShell on Windows). */
const VERIFIED_MS = 10 * 60_000
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const RESOURCE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const label = (v: unknown, fallback: string): string => (typeof v === 'string' && v.trim() ? v.trim().slice(0, MAX_LABEL) : fallback)

/** The amounts of a record: resource ids of lease-mode shape with a number above 0 and at most MAX_AMOUNT; null when any is not. */
const amountsOf = (v: unknown): Record<string, number> | null => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return null
  const entries = Object.entries(v)
  const ok = entries.length > 0 && entries.length <= MAX_RESOURCES
    && entries.every(([id, n]) => RESOURCE_PATTERN.test(id) && isFiniteNumber(n) && n > 0 && n <= MAX_AMOUNT)
  return ok ? Object.fromEntries(entries.map(([id, n]) => [id, Number(n)])) : null
}

/**
 * Reads the text of the record file `<fileId>.json`. Returns null when it is not a valid v1 record, or when its `id`
 * is not the file's name (two files can never share a lease id). Never throws.
 */
export const parseExternalHolder = (text: string, fileId: string): ExternalHolder | null => {
  if (text.length > MAX_RECORD_CHARS) return null
  const o = ((): Record<string, unknown> | null => {
    try {
      const v: unknown = JSON.parse(text)
      return v !== null && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : null
    } catch { return null }
  })()
  if (!o || o.v !== 1 || o.id !== fileId || !ID_PATTERN.test(fileId)) return null
  const { pid, acquiredAt } = o
  const amounts = amountsOf(o.amounts)
  if (!amounts || !isFiniteNumber(pid) || !Number.isInteger(pid) || pid <= 0 || pid >= MAX_PID || !isFiniteNumber(acquiredAt)) return null
  const { image, procStartedAt } = o
  const identity = {
    ...(typeof image === 'string' && image.trim() && image.length <= MAX_LABEL ? { image: image.trim() } : {}),
    ...(isFiniteNumber(procStartedAt) && procStartedAt > 0 ? { procStartedAt } : {}),
  }
  return { ...identity, v: 1, id: fileId, pid, hardware: label(o.hardware, `external holder ${fileId}`), reason: label(o.reason, 'held by a program outside Claude Code'), amounts, acquiredAt }
}

/** The lease an external holder counts as: held by no session, so no session can release it, heartbeat it or restore it. */
export const externalLease = (h: ExternalHolder, now: number): Lease => ({
  v: 2, leaseId: `${EXTERNAL_PREFIX}${h.id}`, sessionId: `external:${h.id}`, agentId: '', hardware: h.hardware, reason: h.reason,
  class: 'external', amounts: h.amounts, exclusive: [], kind: 'external', reservedUntil: 0, shared: false,
  acquiredAt: h.acquiredAt, expectedEndAt: now + EXPECTED_MS, heartbeatAt: now, token: `external-pid-${h.pid}`,
})

/** What the process table says of a pid: its image name and, where known, its start time (ms). */
type Seen = { image: string; startedAt?: number }

/** The file name of a path, without a trailing `.exe`, lower case: how two image names are compared. */
const baseName = (image: string): string => (image.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.exe$/, '')

/** Whether the image of a process is the record's: equal names, or one a prefix of the other (`ps` cuts names to 15 characters). */
const sameImage = (seen: string, declared: string): boolean => {
  const a = baseName(seen), b = baseName(declared)
  return a !== '' && b !== '' && (a.startsWith(b) || b.startsWith(a))
}

/** `[[dd-]hh:]mm:ss` (ps etime) in seconds, or null. */
const etimeSeconds = (text: string): number | null => {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text.trim())
  return m ? Number(m[1] ?? 0) * 86_400 + Number(m[2] ?? 0) * 3_600 + Number(m[3]) * 60 + Number(m[4]) : null
}

/**
 * What `pid` is now: its image and start time; false when no such process; null when that could not be told (the check
 * did not run), which keeps the holder (a wrong reclaim would admit a job on top of a model that is really there).
 * Windows reads the image from `tasklist` (cheap); the start time only when `withStart`. Never throws.
 */
export async function seenPid($: EngineInterface, pid: number, isWindows: boolean, withStart: boolean): Promise<Seen | false | null> {
  try {
    if (isWindows) {
      const done = await $.process.run(['tasklist', '/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { timeoutMs: 10_000 })
      if (done.exitCode !== 0) return null
      const row = new RegExp(`^"([^"]*)","${pid}"`, 'm').exec(done.stdout)
      if (!row) return false
      const image = row[1] ?? ''
      if (!withStart) return { image }
      const ps = await $.process.run(['powershell', '-NoProfile', '-Command', `[DateTimeOffset]::new((Get-Process -Id ${pid}).StartTime).ToUnixTimeMilliseconds()`], { timeoutMs: 10_000 })
      const at = Number(ps.stdout.trim())
      return ps.exitCode === 0 && Number.isFinite(at) ? { image, startedAt: at } : { image }
    }
    const done = await $.process.run(['ps', '-p', String(pid), '-o', 'comm=', '-o', 'etime='], { timeoutMs: 10_000 })
    if (done.exitCode === 1) return false
    if (done.exitCode !== 0) return null
    const m = /^\s*(.*\S)\s+(\S+)\s*$/.exec(done.stdout.trim().split('\n')[0] ?? '')
    const secs = m ? etimeSeconds(m[2] ?? '') : null
    return m ? { image: m[1] ?? '', ...(secs === null ? {} : { startedAt: (await $.clock.now()) - secs * 1000 }) } : null
  } catch { return null }
}

/**
 * Whether the holder's process still is the one that declared the holding: false when the pid is gone, runs another image,
 * or started at another time; null when that could not be told. A start time already verified is not read again for a while.
 */
async function holderAlive(c: Ctx, $: EngineInterface, v: V2, h: ExternalHolder, now: number): Promise<boolean | null> {
  const key = `${h.id}:${h.pid}:${h.procStartedAt ?? 0}`
  const verified = (c.s.externalChecked.get(key) ?? -VERIFIED_MS) + VERIFIED_MS > now
  const withStart = h.procStartedAt !== undefined && (!v.isWindows || !verified)
  const seen = await seenPid($, h.pid, v.isWindows, withStart)
  if (seen === null) return null
  if (seen === false) return false
  if (h.image !== undefined && !sameImage(seen.image, h.image)) return false
  if (h.procStartedAt !== undefined && seen.startedAt !== undefined) {
    if (Math.abs(seen.startedAt - h.procStartedAt) > START_SLACK_MS) return false
    c.s.externalChecked.set(key, now)
  } else if (withStart && v.isWindows) {
    // The start time could not be read (access denied): the image alone is trusted for a while, not PowerShell run every scan.
    c.s.externalChecked.set(key, now)
  }
  return true
}

/** One record file as a scan found it: the holder, or nothing to count (not a record, or its process is gone: `gone`). */
type Read = { kind: 'holder'; holder: ExternalHolder } | { kind: 'gone'; id: string } | { kind: 'skip' }

async function readOne(c: Ctx, $: EngineInterface, v: V2, fileName: string, now: number): Promise<Read> {
  const fileId = fileName.slice(0, -'.json'.length)
  const text = await readText($, `${v.external}/${fileName}`)
  const holder = text === null ? null : parseExternalHolder(text, fileId)
  if (!holder) return { kind: 'skip' }
  return (await holderAlive(c, $, v, holder, now)) === false ? { kind: 'gone', id: holder.id } : { kind: 'holder', holder }
}

/** Deletes the record of external holder `id`. True when it is gone. Never throws. */
export async function removeExternal($: EngineInterface, v: V2, id: string): Promise<boolean> {
  return run($, removeFileArgv(`${v.external}/${safeId(id)}.json`, v.isWindows))
}

/**
 * The external holders whose process runs, as lease entries named `external-<id>`. A record whose process is gone is
 * deleted when `reclaim` is set (inside the guard only). Records that are not valid are ignored, never deleted. Never throws.
 */
export async function scanExternal(c: Ctx, $: EngineInterface, v: V2, now: number, reclaim: boolean): Promise<LeaseEntry[]> {
  const listed = await listDir($, v.external)
  if (!listed) return []
  const files = listed.filter(e => e.kind === 'file' && e.name.endsWith('.json')).map(e => e.name).sort()
  const reads: Read[] = []
  for (const f of files) reads.push(await readOne(c, $, v, f, now))
  const gone = reads.flatMap(r => (r.kind === 'gone' ? [r.id] : []))
  if (reclaim) for (const id of gone) await removeExternal($, v, id)
  return reads.flatMap(r => (r.kind === 'holder' ? [{ name: `${EXTERNAL_PREFIX}${r.holder.id}`, lease: externalLease(r.holder, now) }] : []))
}

/** What external leases hold of each resource, summed. */
export const externalUsage = (leases: readonly Lease[]): Record<string, number> =>
  leases.filter(l => l.kind === 'external').reduce<Record<string, number>>((sum, l) => {
    const out = { ...sum }
    for (const [id, n] of Object.entries(l.amounts)) out[id] = (out[id] ?? 0) + n
    return out
  }, {})

/**
 * A sample's readings with what external holders hold taken out, for the outside baseline and idle floor: a resident
 * model is not outside use, it is a grant, and counting it in both would hold the same memory out twice.
 */
export const withoutExternal = (d: Derived, ext: Readonly<Record<string, number>>): Derived => ({
  ...d,
  mem: Object.fromEntries(Object.entries(d.mem).map(([id, m]) => [id, { ...m, used: Math.max(m.used - (ext[id] ?? 0), 0) }])),
  load: Object.fromEntries(Object.entries(d.load).map(([id, n]) => [id, Math.max(n - (ext[id] ?? 0), 0)])),
})
