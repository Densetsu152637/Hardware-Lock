import type { EngineInterface } from 'claude-code'

import { moveArgv, removeFileArgv } from './logic'
import type { Layout } from './logic'
import { GPU_QUERY, busyCoresOf, parseGpuQuery, parseMeminfo, parseProcStat } from './resources'
import type { Jiffies, Memory } from './resources'
import { listDir, pause, presence, rand, readText, run, runOut } from './io'
import { gpuId, vramId } from './capacity'
import type { Capacity } from './capacity'
import { leaseUsage } from './ledger'
import type { LiveReading, Usage } from './ledger'
import { scanLeases } from './leasefs'
import type { V2 } from './ledgerguard'
import { READ_SAMPLE_WINDOWS, diskLoads, parseDiskstats, parseWindowsSample } from './diskload'
import type { RawDisks } from './diskload'
import { advanceUse, mergeUse } from './diskuse'
import type { DiskUse } from './diskuse'
import { externalUsage, withoutExternal } from './external'
import { baselinesAfter, floorsAfter, isFresh, liveReading, parseSamples, probeOf } from './samples'
import type { Derived, Probe, Samples } from './samples'
import { READ_IDLE_MACOS, parseIoregIdle } from './idletime'
import { INPUT_EVERY_MS, INPUT_UNKNOWN, noteInput } from './owneractive'
import { withinContainer } from './cgroup'
import type { Ctx } from './state'

// Taking samples for the live clause, outside the guard: RAM, each GPU's memory and compute, and each disk's load from
// raw counters (deltas against the file's last reading, or a 1 s two-shot), written to `v2/samples.json` (tmp + rename,
// no guard, last writer wins) for every session.

const READ_TIMEOUT_MS = 5_000
const JSON_INDENT = 2
const PERCENT = 100
/** A raw disk reading in the file older than this gives no delta: a two-shot sample is taken instead. */
const RAW_MAX_AGE_MS = 120_000
/** The pause between the two readings of a two-shot sample. */
const TWO_SHOT_MS = 1_000

/** Reads the samples file; null when there is none or it is not one. Never throws. */
export async function readSamples($: EngineInterface, v: V2): Promise<Samples | null> {
  const text = await readText($, v.samples)
  return text === null ? null : parseSamples(text)
}

/**
 * What each disk did lately, up to sample `s`: the file's record and this session's joined, moved on by the sample's own
 * counters. An older version writes the file without the record; the counters it writes are cumulative,
 * so its samples still carry the record on.
 */
export const diskUseOf = (c: Ctx, s: Samples): DiskUse => (c.s.diskUse = advanceUse(mergeUse(c.s.diskUse, s.diskUse ?? {}, c.s.disks, s.peaks), s, c.s.disks))

/** What the host measured: RAM, busy cores, and the raw disk counters. */
type Host = { mem?: Memory; busyCores?: number; disks: RawDisks; /** The disks the host query listed, when it answered and parsed. */ listed?: string[]; /** Linux: /proc/stat now. */ jiffies?: Jiffies; /** Milliseconds since the last input; null: this system does not say; absent: the query failed. */ idleMs?: number | null }

/**
 * RAM, busy cores and the raw disk counters: one PowerShell call on Windows (CPU load × cores), /proc elsewhere
 * (/proc/stat jiffies, made busy cores by the caller from the delta to the last sample). A failed or unparsable answer,
 * or a null CPU load, leaves the value out: a failed sample, never a missing probe.
 */
async function readHost(c: Ctx, $: EngineInterface, l: Layout, wantDisks: boolean): Promise<Host> {
  const cores = c.s.machine?.info.cores
  if (l.isWindows) {
    const text = await runOut($, ['powershell', '-NoProfile', '-NonInteractive', '-Command', READ_SAMPLE_WINDOWS], READ_TIMEOUT_MS)
    if (text === null) return { disks: {} }
    const got = parseWindowsSample(text)
    return { ...(got.mem ? { mem: got.mem } : {}), disks: got.disks, ...(got.parsed ? { listed: Object.keys(got.disks), idleMs: got.idleMs } : {}), ...(got.cpuPercent !== undefined && cores ? { busyCores: (got.cpuPercent * cores) / PERCENT } : {}) }
  }
  const meminfo = await readText($, '/proc/meminfo')
  const host = meminfo === null ? undefined : parseMeminfo(meminfo)
  const mem = host && await withinContainer($, host)
  // No /proc: macOS, which says when input came last. Linux has no cheap way every desktop answers: unknown.
  const idleMs = meminfo === null && c.cfg.ownerActive.on ? parseIoregIdle(await runOut($, [...READ_IDLE_MACOS], READ_TIMEOUT_MS)) : null
  const stat = await readText($, '/proc/stat')
  const jiffies = stat === null ? undefined : parseProcStat(stat)
  const stats = wantDisks ? await readText($, '/proc/diskstats') : null
  const disks = stats === null ? {} : parseDiskstats(stats, await $.clock.now(), c.s.disks.map(d => d.id))
  return { ...(mem ? { mem } : {}), disks, idleMs, ...(stats !== null ? { listed: Object.keys(disks) } : {}), ...(jiffies ? { jiffies } : {}) }
}

/** The GPUs' memory and compute now. */
async function readGpus($: EngineInterface): Promise<Pick<Derived, 'mem' | 'load'>> {
  const text = await runOut($, GPU_QUERY, READ_TIMEOUT_MS)
  const gpus = text === null ? [] : parseGpuQuery(text)
  return {
    mem: Object.fromEntries(gpus.map(g => [vramId(g.index), { used: g.usedMiB, total: g.totalMiB }])),
    load: Object.fromEntries(gpus.map(g => [gpuId(g.index), Math.min(Math.max(g.util, 0), PERCENT)])),
  }
}

/** Linux busy cores: the /proc/stat delta to the last sample's jiffies (at most RAW_MAX_AGE_MS old); none for a first sample. */
const linuxBusy = (prev: Samples | null, now: Jiffies | undefined, at: number, cores: number | undefined): number | undefined =>
  now && cores && prev?.cpuRaw && at - prev.at <= RAW_MAX_AGE_MS ? busyCoresOf(prev.cpuRaw, now, cores) : undefined

/** What a measurement found: the derived values, the raw disk counters read last, and when. */
type Measured = { derived: Derived; raw: RawDisks; rawAt: number; peaks: Samples['peaks']; listed?: string[]; cpuRaw?: Jiffies; /** When input came last (0: not known); absent: not asked, or the query failed. */ inputAt?: number }

/**
 * Measures what `probes` cover now. Disk load comes from the delta of a raw reading against the file's (at most
 * RAW_MAX_AGE_MS old), else from a second reading TWO_SHOT_MS later.
 */
async function measure(c: Ctx, $: EngineInterface, l: Layout, probes: ReadonlySet<Probe>, prev: Samples | null): Promise<Measured> {
  const wantDisks = probes.has('disk')
  const first: Host = probes.has('ram') || probes.has('cpu') || wantDisks ? await readHost(c, $, l, wantDisks) : { disks: {} }
  const firstAt = await $.clock.now()
  if (first.idleMs !== undefined) c.s.inputAskedAt = firstAt
  const usable = prev?.raw && prev.rawAt !== undefined && firstAt - prev.rawAt <= RAW_MAX_AGE_MS && firstAt - prev.rawAt >= TWO_SHOT_MS ? prev.raw : undefined
  let raw = first.disks
  let base = usable
  if (wantDisks && !base && Object.keys(first.disks).length > 0) {
    await pause($, TWO_SHOT_MS)
    base = first.disks
    raw = (await readHost(c, $, l, true)).disks
  }
  const now = await $.clock.now()
  const loads = wantDisks && base ? diskLoads(base, raw, c.s.disks, prev?.peaks ?? {}, now) : { load: {}, readShare: {}, peaks: prev?.peaks ?? {} }
  const gpus = probes.has('vram') || probes.has('gpu') ? await readGpus($) : { mem: {}, load: {} }
  const mem: Record<string, Memory> = { ...(first.mem ? { ram: first.mem } : {}), ...gpus.mem }
  const busy = first.busyCores ?? linuxBusy(prev, first.jiffies, firstAt, c.s.machine?.info.cores)
  const cpu: Record<string, number> = busy !== undefined ? { cpu: busy } : {}
  return {
    derived: { mem, load: { ...loads.load, ...gpus.load, ...cpu }, readShare: loads.readShare }, raw, rawAt: now, peaks: loads.peaks,
    ...(first.listed ? { listed: first.listed } : {}), ...(first.jiffies ? { cpuRaw: first.jiffies } : {}),
    ...(first.idleMs !== undefined ? { inputAt: first.idleMs === null ? INPUT_UNKNOWN : firstAt - first.idleMs } : {}),
  }
}

/** Writes the samples file whole: a temp file in `v2/tmp` renamed over it. Never throws. */
async function writeSamples($: EngineInterface, v: V2, s: Samples): Promise<void> {
  const tmp = `${v.tmp}/samples-${await $.clock.now()}-${rand()}.json`
  try { await $.fs.write(tmp, JSON.stringify(s, null, JSON_INDENT)) } catch { return }
  if (!(await run($, moveArgv(tmp, v.samples, v.isWindows, true)))) await run($, removeFileArgv(tmp, v.isWindows))
}

/** The full grants of the active leases per resource and their ids (a read, no reclaim). */
async function activeGrants(c: Ctx, $: EngineInterface, v: V2, caps: Readonly<Record<string, Capacity>>, now: number): Promise<{ grants: Usage; ids: string[]; external: Usage }> {
  const scan = await scanLeases(c, $, v, now, false)
  if (scan.kind === 'failed') return { grants: {}, ids: [], external: {} }
  const grants = scan.active.map(e => leaseUsage(e.lease, caps)).reduce<Usage>((sum, u) => {
    const out = { ...sum }
    for (const [id, n] of Object.entries(u)) out[id] = (out[id] ?? 0) + n
    return out
  }, {})
  return { grants, ids: scan.active.map(e => e.lease.leaseId), external: externalUsage(scan.active.map(e => e.lease)) }
}

/** The probes a measurement answered, from what it found. */
const answeredOf = (d: Derived): Probe[] =>
  [...new Set([...Object.keys(d.mem), ...Object.keys(d.load)].flatMap(id => probeOf(id) ?? []))]

/**
 * Takes a sample of what `probes` cover, outside the guard, and writes it for every session: the measurements (only
 * what was measured now), the baselines moved by them and the active grants, the raw disk counters and peaks, and the
 * probes that answered. The resources measured are remembered by this session. One that `isWorth` turns down is not
 * written (a peek turns down every one). Returns it.
 */
export async function takeSample(c: Ctx, $: EngineInterface, v: V2, probes: ReadonlySet<Probe>, caps: Readonly<Record<string, Capacity>>, isWorth: (s: Samples) => boolean = () => true): Promise<Samples> {
  const prev = await readSamples($, v)
  // The leases are listed before measuring: one committed after the listing counts in full on top of the reading, never
  // subtracted from a reading that may not hold its use yet.
  const active = await activeGrants(c, $, v, caps, await $.clock.now())
  const m = await measure(c, $, v.base, probes, prev)
  const now = await $.clock.now()
  const answered = answeredOf(m.derived)
  for (const p of answered) c.s.probesWorked.add(p)
  for (const id of [...Object.keys(m.derived.mem), ...Object.keys(m.derived.load)]) c.s.measuredIds.add(id)
  // A resident model an external holder declares is a grant, not outside use: the baseline and the idle floor see the machine without it.
  const outside = withoutExternal(m.derived, active.external)
  const ownGrants = Object.fromEntries(Object.entries(active.grants).map(([id, n]) => [id, Math.max(n - (active.external[id] ?? 0), 0)]))
  const released = (prev?.leaseIds ?? []).filter(id => !active.ids.includes(id))
  const fresh: Samples = {
    at: now, derived: m.derived, baseline: baselinesAfter(prev?.baseline ?? {}, outside, ownGrants, prev?.floor ?? {}), floor: floorsAfter(prev?.floor ?? {}, outside, ownGrants), probes: answered, leaseIds: active.ids, released,
    ...(prev ? { prevAt: prev.at } : {}), ...(Object.keys(m.raw).length > 0 ? { raw: m.raw, rawAt: m.rawAt } : prev?.raw ? { raw: prev.raw, rawAt: prev.rawAt } : {}),
    ...(m.peaks ? { peaks: m.peaks } : {}), ...(m.listed ?? prev?.listed ? { listed: m.listed ?? prev?.listed } : {}), ...(m.cpuRaw ? { cpuRaw: m.cpuRaw } : {}),
    ...(m.inputAt ?? prev?.inputAt) !== undefined ? { inputAt: m.inputAt ?? prev?.inputAt } : {},
  }
  const kept: Samples = { ...fresh, diskUse: diskUseOf(c, { ...fresh, ...(prev?.diskUse ? { diskUse: prev.diskUse } : {}) }) }
  noteInput(c, m.inputAt !== undefined ? kept : prev)
  if (isWorth(kept)) await writeSamples($, v, kept)
  return kept
}

/** The live clause's inputs for a request: a fresh reading per measured resource, those waiting for one, and those judged on the ledger alone (no probe). */
export type LiveInputs = {
  live: Record<string, LiveReading>; waiting: string[]; ledgerOnly: string[]
  /** When the readings in `live` were taken: the decision judges their age again inside the guard. */
  at?: number
  /** The leases active when they were taken: only their grants are subtracted from a load's reading. */
  leaseIds?: string[]
  /** What each disk did lately, up to these readings. */
  use: DiskUse
}

/** The live clause's total and margin of a measured resource. */
export const boundOf = (c: Ctx, id: string, cap: Capacity, mem: Memory | undefined) => {
  const kind = probeOf(id)
  if (kind === 'ram') { const total = mem?.total ?? cap.total ?? cap.cap; return { total, margin: (total * c.cfg.th.minFreeRamPercent) / PERCENT, ...(cap.reserve !== undefined ? { reserve: cap.reserve } : {}) } }
  if (kind === 'vram') return { total: mem?.total ?? cap.total ?? cap.cap, margin: c.cfg.th.minFreeVramMiB }
  if (kind === 'cpu') return { total: cap.total ?? cap.cap, margin: 0, noise: c.cfg.cpuMarginCores }
  return { total: cap.total ?? cap.cap, margin: 0 }
}

/**
 * Whether no probe can measure `id` on this machine, so it is judged on the ledger alone: RAM on a system with neither
 * PowerShell nor /proc/meminfo; a disk that is no detected physical disk, that a host query that answered did not list,
 * or on a system without /proc/diskstats. A GPU with a capacity was listed by nvidia-smi, so its probe exists. A failed
 * or slow sample never makes a probe unavailable: the job waits for a reading. Never throws.
 */
export async function probeUnavailable(c: Ctx, $: EngineInterface, l: Layout, id: string, s: Samples | null): Promise<boolean> {
  const kind = probeOf(id)
  if (kind === 'ram') return !l.isWindows && (await presence($, '/proc/meminfo')) === false
  if (kind === 'cpu') return !l.isWindows && (await presence($, '/proc/stat')) === false
  if (kind !== 'disk') return false
  if (!c.s.disks.some(d => d.id === id && d.media !== 'network')) return true
  if (s?.listed && !s.listed.includes(id)) return true
  return !l.isWindows && (await presence($, '/proc/diskstats')) === false
}

/**
 * The live readings for the measured resources of a request: from the samples file when it is at most READING_GATE_MS
 * old, else from a sample taken now (outside the guard). A resource whose probe exists but has no fresh reading waits
 * ('waiting for a reading'); one no probe can measure here is judged on the ledger alone. With `write` false (a peek)
 * the sample is not kept for others. Never throws.
 */
export async function liveFor(c: Ctx, $: EngineInterface, v: V2, ids: readonly string[], caps: Readonly<Record<string, Capacity>>, write = true): Promise<LiveInputs> {
  const measured = ids.filter(id => probeOf(id) !== undefined && !(caps[id]?.mutex ?? true))
  if (measured.length === 0) return { live: {}, waiting: [], ledgerOnly: [], use: {} }
  const probes = new Set(measured.flatMap(id => probeOf(id) ?? []))
  const now = await $.clock.now()
  const known = await readSamples($, v)
  noteInput(c, known)
  // A file an older version wrote says nothing of the last input: measured again now and then where cores or RAM are asked.
  const asksInput = c.cfg.ownerActive.on && known?.inputAt === undefined && (probes.has('cpu') || probes.has('ram')) && now - c.s.inputAskedAt >= INPUT_EVERY_MS
  const none = new Set<string>()
  for (const id of measured) if (await probeUnavailable(c, $, v.base, id, known)) none.add(id)
  const covered = (s: Samples | null) => s !== null && isFresh(s.at, now) && measured.every(id => s.derived.mem[id] !== undefined || s.derived.load[id] !== undefined || none.has(id))
  // Asked for the input alone, a good reading is kept until a sample as good is there; a failure waits its minute too.
  const isGood = covered(known)
  if (asksInput) c.s.inputAskedAt = now
  const isAsGood = (x: Samples | null) => !isGood || covered(x)
  const taken = isGood && !asksInput ? null : await takeSample(c, $, v, probes, caps, x => write && isAsGood(x)).catch(() => null)
  const isKept = isGood && (taken === null || !isAsGood(taken))
  const s = isKept ? known : taken
  for (const id of measured) if (!none.has(id) && s && (await probeUnavailable(c, $, v.base, id, s))) none.add(id)
  const out: LiveInputs = { live: {}, waiting: [], ledgerOnly: [], use: s ? diskUseOf(c, s) : {}, ...(s ? { at: s.at, leaseIds: s.leaseIds ?? [] } : {}) }
  const at = isKept ? now : await $.clock.now()
  for (const id of measured) {
    const cap = caps[id]
    const reading = s && cap && isFresh(s.at, at) ? liveReading(s, id, boundOf(c, id, cap, s.derived.mem[id])) : undefined
    if (reading) out.live[id] = reading
    else if (none.has(id)) out.ledgerOnly.push(id)
    else out.waiting.push(id)
  }
  return out
}

/** For a status a person asked for: reads when input came last, when no sample is fresh. Never throws. */
export async function refreshInput(c: Ctx, $: EngineInterface, v: V2, caps: Readonly<Record<string, Capacity>>): Promise<void> {
  if (c.cfg.lockModel !== 'leases' || !c.cfg.ownerActive.on) return
  const s = await readSamples($, v)
  const isGood = s !== null && isFresh(s.at, await $.clock.now())
  if (isGood && s.inputAt !== undefined) return
  await takeSample(c, $, v, new Set<Probe>(['cpu', 'ram']), caps, x => !isGood && readsMachine(x)).catch(() => undefined)
}

/** Whether a sample read cores and RAM. */
const readsMachine = (s: Samples): boolean => s.derived.load.cpu !== undefined && s.derived.mem.ram !== undefined

/** Clears the outside baselines in the samples file (no guard: last writer wins); false when there is no file. Never throws. */
export async function resetBaseline($: EngineInterface, v: V2): Promise<boolean> {
  const s = await readSamples($, v)
  if (!s) return false
  await writeSamples($, v, { ...s, baseline: {}, floor: {} })
  return true
}

/** How often the sampler looks, and how old the file must be before it samples. */
export const SAMPLE_EVERY_MS = 8_000
const SAMPLE_STALE_MS = 6_000

/** One sampler tick: when the file is older than SAMPLE_STALE_MS and some lease or waiter exists on the machine, samples every probe. */
async function sampleTick(c: Ctx, $: EngineInterface, v: V2, caps: Readonly<Record<string, Capacity>>) {
  const now = await $.clock.now()
  const s = await readSamples($, v)
  if (s && now - s.at < SAMPLE_STALE_MS) { diskUseOf(c, s); return }
  const leases = (await listDir($, v.leases)) ?? []
  const waiters = (await listDir($, v.base.waiters)) ?? []
  if (leases.length === 0 && !waiters.some(w => w.name.endsWith('.json'))) return
  await takeSample(c, $, v, new Set<Probe>(['cpu', 'ram', 'vram', 'gpu', 'disk']), caps)
}

/** Starts the machine-wide sampler of this session (lease mode), unless it runs or the session ended; `caps` gives the bounds. */
export function startSampler(c: Ctx, $: EngineInterface, v: V2, caps: Readonly<Record<string, Capacity>>) {
  if (c.s.sampler || c.s.ended) return
  c.s.sampler = $.clock.every(SAMPLE_EVERY_MS, () => { void sampleTick(c, $, v, caps).catch(() => undefined) })
}

/** Stops the sampler. */
export const stopSampler = (c: Ctx) => { c.s.sampler?.cancel(); c.s.sampler = null }
