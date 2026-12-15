// Live load readings: parsing what the machine reports, and the advisory load check. Pure.

const PERCENT = 100

/** What the machine reported: free RAM and CPU load (percent), free VRAM (MiB) and GPU load; a reading not had is absent. */
export type Readings = { ramFreePercent?: number; cpuPercent?: number; vramFreeMiB?: number; gpuPercent?: number }
/** Where the load check starts to note a loaded machine. */
export type Thresholds = { minFreeRamPercent: number; minFreeVramMiB: number; maxCpuPercent: number }

/** Windows: one JSON object from a CIM query (see READ_WINDOWS). */
export const READ_WINDOWS =
  '$o = Get-CimInstance Win32_OperatingSystem; $c = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average; ' +
  '[pscustomobject]@{ ramFreeKb = [int64]$o.FreePhysicalMemory; ramTotalKb = [int64]$o.TotalVisibleMemorySize; cpu = $(if ($null -ne $c) { [double]$c } else { $null }) } | ConvertTo-Json -Compress'

/** Parses READ_WINDOWS output; {} when it is not JSON. Never throws. */
export const parseWindowsReadings = (stdout: string): Readings => {
  try {
    const o = JSON.parse(stdout.trim()) as { ramFreeKb?: number; ramTotalKb?: number; cpu?: number }
    return {
      ...(o.ramTotalKb && typeof o.ramFreeKb === 'number' ? { ramFreePercent: (o.ramFreeKb / o.ramTotalKb) * PERCENT } : {}),
      ...(typeof o.cpu === 'number' && Number.isFinite(o.cpu) ? { cpuPercent: o.cpu } : {}),
    }
  } catch { return {} }
}

/** Linux: /proc/meminfo, and /proc/loadavg with the number of cpus. */
export const parseProc = (meminfo: string, loadavg: string, cpus: number): Readings => {
  const total = /MemTotal:\s+(\d+)/.exec(meminfo)?.[1]
  const avail = /MemAvailable:\s+(\d+)/.exec(meminfo)?.[1]
  const load = Number(loadavg.trim().split(/\s+/)[0])
  return {
    ...(total && avail ? { ramFreePercent: (Number(avail) / Number(total)) * PERCENT } : {}),
    ...(Number.isFinite(load) && cpus > 0 ? { cpuPercent: Math.min((load / cpus) * PERCENT, PERCENT) } : {}),
  }
}

/** `nvidia-smi --query-gpu=memory.free,utilization.gpu --format=csv,noheader`: the freest-poor gpu (least free memory). */
export const NVIDIA_SMI = ['nvidia-smi', '--query-gpu=memory.free,utilization.gpu', '--format=csv,noheader']
/** Parses NVIDIA_SMI output: the least free memory and the highest load over the gpus; {} when no line parses. */
export const parseNvidiaSmi = (stdout: string): Readings => {
  const gpus = stdout.split('\n').flatMap(line => {
    const m = /^\s*(\d+)\s*MiB\s*,\s*(\d+)\s*%/.exec(line)
    return m ? [{ free: Number(m[1]), util: Number(m[2]) }] : []
  })
  if (gpus.length === 0) return {}
  return { vramFreeMiB: Math.min(...gpus.map(g => g.free)), gpuPercent: Math.max(...gpus.map(g => g.util)) }
}

/** Notes for what a command is about to use: a loaded machine skews the run, and a full one may fail it. Advisory only. */
export const loadWarnings = (readings: Readings, needs: readonly string[], th: Thresholds): string[] => {
  const has = (x: string) => needs.includes(x)
  const { ramFreePercent: ram, cpuPercent: cpu, vramFreeMiB: vram } = readings
  return [
    ...(has('ram') && ram !== undefined && ram < th.minFreeRamPercent ? [`RAM is ${ram.toFixed(0)}% free (below ${th.minFreeRamPercent}%)`] : []),
    ...(has('cpu') && cpu !== undefined && cpu > th.maxCpuPercent ? [`CPU is ${cpu.toFixed(0)}% busy (above ${th.maxCpuPercent}%)`] : []),
    ...((has('vram') || has('gpu')) && vram !== undefined && vram < th.minFreeVramMiB ? [`GPU memory has ${vram} MiB free (below ${th.minFreeVramMiB} MiB)`] : []),
  ]
}

/** The readings in one line for people, or 'no readings available'. */
export const readingsLine = (r: Readings): string => {
  const parts = [
    r.cpuPercent !== undefined ? `CPU ${r.cpuPercent.toFixed(0)}% busy` : undefined,
    r.ramFreePercent !== undefined ? `RAM ${r.ramFreePercent.toFixed(0)}% free` : undefined,
    r.vramFreeMiB !== undefined ? `VRAM ${r.vramFreeMiB} MiB free` : undefined,
    r.gpuPercent !== undefined ? `GPU ${r.gpuPercent}% busy` : undefined,
  ].filter((p): p is string => p !== undefined)
  return parts.length > 0 ? parts.join(', ') : 'no readings available'
}

// ---- lease mode: CPU jiffies ----------------------------------------------------------------------------------------

/** The cumulative CPU time of /proc/stat's first line: busy (everything but idle and iowait) and total jiffies. */
export type Jiffies = { busy: number; total: number }

/** Parses /proc/stat's `cpu` line; undefined when it is not there. Busy cores come from deltas of two of these. */
export const parseProcStat = (text: string): Jiffies | undefined => {
  const f = /^cpu\s+(.+)$/m.exec(text)?.[1]?.trim().split(/\s+/).map(Number)
  if (!f || f.length < 4 || f.some(n => !Number.isFinite(n))) return undefined
  const total = f.reduce((a, b) => a + b, 0)
  const idle = (f[3] ?? 0) + (f[4] ?? 0)
  return { busy: total - idle, total }
}

/** Busy cores between two /proc/stat readings on `cores` cores; undefined when no time passed between them. */
export const busyCoresOf = (prev: Jiffies, cur: Jiffies, cores: number): number | undefined => {
  const dt = cur.total - prev.total
  return dt > 0 ? (Math.min(Math.max((cur.busy - prev.busy) / dt, 0), 1) * cores) : undefined
}

// ---- lease mode: measured memory and GPUs -------------------------------------------------------------------------

/** Memory in MiB: what is in use and the physical total. */
export type Memory = { used: number; total: number }

/** One GPU as the GPU query reads it: index, compute use (percent), memory used and total (MiB). */
export type GpuReading = { index: number; util: number; usedMiB: number; totalMiB: number }

/** `nvidia-smi --query-gpu=index,utilization.gpu,memory.used,memory.total --format=csv,noheader`: every GPU on one line. */
export const GPU_QUERY = ['nvidia-smi', '--query-gpu=index,utilization.gpu,memory.used,memory.total', '--format=csv,noheader']

/** Parses GPU_QUERY output (units such as `%` and `MiB` are ignored); lines that do not parse are left out. Never throws. */
export const parseGpuQuery = (stdout: string): GpuReading[] => stdout.split('\n').flatMap(line => {
  const m = /^\s*(\d+)\s*,\s*(\d+(?:\.\d+)?)\s*%?\s*,\s*(\d+)\s*(?:MiB)?\s*,\s*(\d+)\s*(?:MiB)?\s*$/.exec(line)
  return m ? [{ index: Number(m[1]), util: Number(m[2]), usedMiB: Number(m[3]), totalMiB: Number(m[4]) }] : []
})

const KIB_PER_MIB = 1024

/** RAM from READ_WINDOWS output: used and total in MiB; undefined when it is not the JSON expected. Never throws. */
export const parseWindowsMemory = (stdout: string): Memory | undefined => {
  try {
    const o: unknown = JSON.parse(stdout.trim())
    if (o === null || typeof o !== 'object') return undefined
    const f = new Map(Object.entries(o))
    const free = f.get('ramFreeKb'), total = f.get('ramTotalKb')
    if (typeof free !== 'number' || typeof total !== 'number' || total <= 0) return undefined
    return { used: Math.round((total - free) / KIB_PER_MIB), total: Math.round(total / KIB_PER_MIB) }
  } catch { return undefined }
}

/** RAM from /proc/meminfo: used (total less available) and total in MiB; undefined when they are not there. */
export const parseMeminfo = (meminfo: string): Memory | undefined => {
  const total = Number(/MemTotal:\s+(\d+)/.exec(meminfo)?.[1])
  const avail = Number(/MemAvailable:\s+(\d+)/.exec(meminfo)?.[1])
  if (!(total > 0) || !Number.isFinite(avail)) return undefined
  return { used: Math.round((total - avail) / KIB_PER_MIB), total: Math.round(total / KIB_PER_MIB) }
}
