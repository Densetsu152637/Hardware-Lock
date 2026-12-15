// Live load readings: parsing what the machine reports, and the advisory load check. Pure.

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
    const r: Readings = {}
    if (o.ramTotalKb && typeof o.ramFreeKb === 'number') r.ramFreePercent = (o.ramFreeKb / o.ramTotalKb) * 100
    if (typeof o.cpu === 'number' && Number.isFinite(o.cpu)) r.cpuPercent = o.cpu
    return r
  } catch { return {} }
}

/** Linux: /proc/meminfo, and /proc/loadavg with the number of cpus. */
export const parseProc = (meminfo: string, loadavg: string, cpus: number): Readings => {
  const r: Readings = {}
  const total = /MemTotal:\s+(\d+)/.exec(meminfo)?.[1]
  const avail = /MemAvailable:\s+(\d+)/.exec(meminfo)?.[1]
  if (total && avail) r.ramFreePercent = (Number(avail) / Number(total)) * 100
  const load = Number(loadavg.trim().split(/\s+/)[0])
  if (Number.isFinite(load) && cpus > 0) r.cpuPercent = Math.min((load / cpus) * 100, 100)
  return r
}

/** `nvidia-smi --query-gpu=memory.free,utilization.gpu --format=csv,noheader`: the freest-poor gpu (least free memory). */
export const NVIDIA_SMI = ['nvidia-smi', '--query-gpu=memory.free,utilization.gpu', '--format=csv,noheader']
/** Parses NVIDIA_SMI output: the least free memory and the highest load over the gpus; {} when no line parses. */
export const parseNvidiaSmi = (stdout: string): Readings => {
  let free: number | undefined
  let util: number | undefined
  for (const line of stdout.split('\n')) {
    const m = /^\s*(\d+)\s*MiB\s*,\s*(\d+)\s*%/.exec(line)
    if (!m) continue
    free = free === undefined ? Number(m[1]) : Math.min(free, Number(m[1]))
    util = util === undefined ? Number(m[2]) : Math.max(util, Number(m[2]))
  }
  return { ...(free !== undefined ? { vramFreeMiB: free } : {}), ...(util !== undefined ? { gpuPercent: util } : {}) }
}

/** Notes for what a command is about to use: a loaded machine skews the run, and a full one may fail it. Advisory only. */
export const loadWarnings = (readings: Readings, needs: readonly string[], th: Thresholds): string[] => {
  const out: string[] = []
  const has = (x: string) => needs.includes(x)
  if (has('ram') && readings.ramFreePercent !== undefined && readings.ramFreePercent < th.minFreeRamPercent) {
    out.push(`RAM is ${readings.ramFreePercent.toFixed(0)}% free (below ${th.minFreeRamPercent}%)`)
  }
  if (has('cpu') && readings.cpuPercent !== undefined && readings.cpuPercent > th.maxCpuPercent) {
    out.push(`CPU is ${readings.cpuPercent.toFixed(0)}% busy (above ${th.maxCpuPercent}%)`)
  }
  if ((has('vram') || has('gpu')) && readings.vramFreeMiB !== undefined && readings.vramFreeMiB < th.minFreeVramMiB) {
    out.push(`GPU memory has ${readings.vramFreeMiB} MiB free (below ${th.minFreeVramMiB} MiB)`)
  }
  return out
}

/** The readings in one line for people, or 'no readings available'. */
export const readingsLine = (r: Readings): string => {
  const parts: string[] = []
  if (r.cpuPercent !== undefined) parts.push(`CPU ${r.cpuPercent.toFixed(0)}% busy`)
  if (r.ramFreePercent !== undefined) parts.push(`RAM ${r.ramFreePercent.toFixed(0)}% free`)
  if (r.vramFreeMiB !== undefined) parts.push(`VRAM ${r.vramFreeMiB} MiB free`)
  if (r.gpuPercent !== undefined) parts.push(`GPU ${r.gpuPercent}% busy`)
  return parts.length > 0 ? parts.join(', ') : 'no readings available'
}
