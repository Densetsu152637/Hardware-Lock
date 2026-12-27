import type { Disk, Memory } from './resources'
import { parseWindowsMemory } from './resources'
import { READ_IDLE_WINDOWS } from './owneractive'

// Disk load from raw counters (docs/semaphores.md section 4): Windows' raw PhysicalDisk perf data and Linux's
// /proc/diskstats, deltas between two readings, busy share for HDD, SATA SSD and unknown media, throughput share of the
// learned peak for NVMe and SCM. Locale-independent: raw counters, no counter paths. Pure.

/** One disk's raw counters: cumulative idle or busy seconds and bytes, with the time bases they are measured against (s). */
export type RawDisk = { ti: number; idle?: number; busy?: number; tb: number; read: number; write: number }

/** The raw counters of every disk at one moment, by resource id. */
export type RawDisks = Record<string, RawDisk>

/** A disk's peak throughput (bytes/s) and when it was seen. */
export type Peak = { bps: number; at: number }

/** Windows: the time since the last input, memory, CPU load and every physical disk's raw perf counters in one PowerShell call (one start-up); only the properties used are asked for, which is faster. */
export const READ_SAMPLE_WINDOWS =
  READ_IDLE_WINDOWS +
  '$o = Get-CimInstance Win32_OperatingSystem -Property FreePhysicalMemory, TotalVisibleMemorySize; $c = (Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter \'Name=\'\'_Total\'\'\' -Property PercentProcessorTime).PercentProcessorTime; ' +
  '$l = $(if ($null -eq $c) { (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average } else { $null }); ' +
  '$d = @(Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk -Property Name, PercentIdleTime, DiskReadBytesPersec, DiskWriteBytesPersec, Timestamp_Sys100NS, Timestamp_PerfTime, Frequency_PerfTime | Where-Object { $_.Name -ne \'_Total\' } | ForEach-Object { [pscustomobject]@{ ' +
  'name = [string]$_.Name; idle = [double]$_.PercentIdleTime; read = [double]$_.DiskReadBytesPersec; write = [double]$_.DiskWriteBytesPersec; ' +
  'sys = [double]$_.Timestamp_Sys100NS; perf = [double]$_.Timestamp_PerfTime; freq = [double]$_.Frequency_PerfTime } }); ' +
  '[pscustomobject]@{ ramFreeKb = [int64]$o.FreePhysicalMemory; ramTotalKb = [int64]$o.TotalVisibleMemorySize; cpu = $(if ($null -ne $c) { [double]$c } else { $null }); load = $(if ($null -ne $l) { [double]$l } else { $null }); idleMs = $i; disks = $d } | ConvertTo-Json -Compress -Depth 4'

const HUNDRED_NS_PER_S = 1e7
const SECTOR_BYTES = 512
const MS_PER_S = 1000
const PERCENT = 100
/** A peak loses 1 % a day, so an old burst does not keep every later sample looking light. */
const PEAK_DECAY_PER_DAY = 0.99
const DAY_MS = 86_400_000
/** Two readings closer than this give no delta. */
export const MIN_DELTA_S = 1
/** Prior peaks *(est.)* in bytes/s, used until a higher one is seen. */
const PRIOR_PEAK = { nvme: 2_000e6, ssd: 450e6, unknown: 150e6 }

/** A number field of an object. */
const numberIn = (o: ReadonlyMap<string, unknown>, k: string): number | undefined => {
  const v = o.get(k)
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

/** The disk id of a Windows PhysicalDisk instance name: `1 D: E:` is disk-1. */
const windowsDiskId = (name: string): string | undefined => {
  const n = /^(\d+)(?:\s|$)/.exec(name.trim())?.[1]
  return n === undefined ? undefined : `disk-${n}`
}

/** Parses READ_SAMPLE_WINDOWS output: memory, CPU load (percent: `% Processor Time`, else LoadPercentage; absent when both are null) and the raw counters of each disk. Never throws. */
export const parseWindowsSample = (stdout: string): { mem?: Memory; disks: RawDisks; cpuPercent?: number; /** Milliseconds since the last input; null: not known. */ idleMs: number | null; /** The JSON parsed: a failed parse is a failed sample, never 'no disks'. */ parsed: boolean } => {
  const mem = parseWindowsMemory(stdout)
  try {
    const o: unknown = JSON.parse(stdout.trim())
    const top = o !== null && typeof o === 'object' ? new Map(Object.entries(o)) : new Map<string, unknown>()
    // `% Processor Time` first; LoadPercentage only where the counter is absent on this machine; neither: a failed sample.
    const cpu = [top.get('cpu'), top.get('load')].find((n): n is number => typeof n === 'number' && Number.isFinite(n))
    const cpuPercent = cpu !== undefined ? { cpuPercent: cpu } : {}
    const list = o !== null && typeof o === 'object' ? new Map(Object.entries(o)).get('disks') : undefined
    const items = Array.isArray(list) ? list : list !== null && typeof list === 'object' ? [list] : []
    const disks: RawDisks = Object.fromEntries(items.flatMap((item: unknown) => {
      if (item === null || typeof item !== 'object') return []
      const f = new Map(Object.entries(item))
      const name = f.get('name'), idle = numberIn(f, 'idle'), read = numberIn(f, 'read'), write = numberIn(f, 'write')
      const sys = numberIn(f, 'sys'), perf = numberIn(f, 'perf'), freq = numberIn(f, 'freq')
      const id = typeof name === 'string' ? windowsDiskId(name) : undefined
      if (!id || idle === undefined || read === undefined || write === undefined || sys === undefined || perf === undefined || !freq) return []
      return [[id, { ti: sys / HUNDRED_NS_PER_S, idle: idle / HUNDRED_NS_PER_S, tb: perf / freq, read, write }]]
    }))
    return { ...(mem ? { mem } : {}), disks, ...cpuPercent, idleMs: numberIn(top, 'idleMs') ?? null, parsed: true }
  } catch { return { ...(mem ? { mem } : {}), disks: {}, idleMs: null, parsed: false } }
}

/** Parses /proc/diskstats at `nowMs`: each whole disk's busy time (field 13, io_ticks) and bytes read and written (sectors × 512). */
export const parseDiskstats = (text: string, nowMs: number, ids: readonly string[]): RawDisks => Object.fromEntries(text.split('\n').flatMap(line => {
  const f = line.trim().split(/\s+/)
  const id = `disk-${f[2] ?? ''}`
  if (f.length < 13 || !ids.includes(id)) return []
  const t = nowMs / MS_PER_S
  return [[id, { ti: t, busy: Number(f[12]) / MS_PER_S, tb: t, read: Number(f[5]) * SECTOR_BYTES, write: Number(f[9]) * SECTOR_BYTES }]]
}))

/** Whether a disk is measured by throughput (NVMe, SCM), where busy share saturates long before the device does. */
export const byThroughput = (d: Disk | undefined): boolean => d !== undefined && (d.bus === 'NVMe' || d.media === 'SCM' || /^disk-nvme/.test(d.id))

/** The prior peak of a disk until one is measured. */
export const priorPeak = (d: Disk | undefined): number => (byThroughput(d) ? PRIOR_PEAK.nvme : d?.media === 'SSD' ? PRIOR_PEAK.ssd : PRIOR_PEAK.unknown)

/** A peak decayed 1 % per day since it was seen. */
export const decayedPeak = (p: Peak, now: number): number => p.bps * PEAK_DECAY_PER_DAY ** (Math.max(now - p.at, 0) / DAY_MS)

/** What one disk did between two readings: its load (0-100), its busy share (0-100, also where throughput is the load), bytes/s, and the read share of its bytes. */
export type DiskDelta = { load: number; busy: number; bps: number; readShare?: number }

/** One disk's delta: busy share (or throughput share of `peak` for NVMe and SCM); undefined when the readings are too close or odd. */
export const diskDelta = (prev: RawDisk, cur: RawDisk, d: Disk | undefined, peak: number): DiskDelta | undefined => {
  const dt = cur.ti - prev.ti
  const db = cur.tb - prev.tb
  if (dt < MIN_DELTA_S || db < MIN_DELTA_S) return undefined
  const bytesR = Math.max(cur.read - prev.read, 0), bytesW = Math.max(cur.write - prev.write, 0)
  const bps = (bytesR + bytesW) / db
  const busyFrac = cur.idle !== undefined && prev.idle !== undefined ? 1 - (cur.idle - prev.idle) / dt : cur.busy !== undefined && prev.busy !== undefined ? (cur.busy - prev.busy) / dt : undefined
  if (busyFrac === undefined) return undefined
  const share = byThroughput(d) ? bps / peak : busyFrac
  const total = bytesR + bytesW
  return { load: Math.min(Math.max(share * PERCENT, 0), PERCENT), busy: Math.min(Math.max(busyFrac * PERCENT, 0), PERCENT), bps, ...(total > 0 ? { readShare: bytesR / total } : {}) }
}

/** The loads, read shares and peaks of every disk measured twice: each delta, and each peak raised to the throughput seen. */
export const diskLoads = (prev: RawDisks, cur: RawDisks, disks: readonly Disk[], peaks: Readonly<Record<string, Peak>>, now: number): { load: Record<string, number>; readShare: Record<string, number>; peaks: Record<string, Peak> } => {
  const out = { load: {} as Record<string, number>, readShare: {} as Record<string, number>, peaks: { ...peaks } }
  for (const [id, c] of Object.entries(cur)) {
    const p = prev[id]
    if (!p) continue
    const disk = disks.find(x => x.id === id)
    const known = peaks[id]
    const peak = Math.max(known ? decayedPeak(known, now) : 0, priorPeak(disk))
    const delta = diskDelta(p, c, disk, peak)
    if (!delta) continue
    out.load[id] = delta.load
    if (delta.readShare !== undefined) out.readShare[id] = delta.readShare
    if (delta.bps > (known ? decayedPeak(known, now) : 0)) out.peaks[id] = { bps: delta.bps, at: now }
  }
  return out
}
