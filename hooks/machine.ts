import type { EngineInterface } from 'claude-code'

import type { Layout } from './logic'
import { GPU_QUERY, parseGpuQuery } from './resources'
import { READ_MACHINE_WINDOWS, capacitiesOf, coresOf, parseWindowsMachine, ramOfMemsize, ramTotalOfMeminfo } from './capacity'
import type { Capacity, MachineInfo } from './capacity'
import { readText, runOut } from './io'
import { ownerActive, withReserve } from './owneractive'
import { isSolid } from './diskuse'
import { coresWithin, memoryLimit } from './cgroup'
import type { Ctx } from './state'

// What the machine has in lease mode: its cores, RAM and GPUs, read once per session (again after a failed read, at
// most every 5 minutes), and the capacities that follow with the session's options.

const MACHINE_TIMEOUT_MS = 5_000
/** A machine read that missed cores or RAM is tried again at most this often. */
const MACHINE_RETRY_MS = 5 * 60_000

/** Reads cores and RAM on POSIX: nproc and /proc/meminfo, cut to a Linux container's limits, else sysctl (macOS). */
async function readPosix($: EngineInterface): Promise<MachineInfo> {
  const cores = coresOf(await runOut($, ['nproc'], MACHINE_TIMEOUT_MS)) ?? coresOf(await runOut($, ['sysctl', '-n', 'hw.logicalcpu'], MACHINE_TIMEOUT_MS))
  const meminfo = await readText($, '/proc/meminfo')
  const ram = (meminfo === null ? undefined : ramTotalOfMeminfo(meminfo)) ?? ramOfMemsize(await runOut($, ['sysctl', '-n', 'hw.memsize'], MACHINE_TIMEOUT_MS))
  const limit = meminfo === null ? undefined : await memoryLimit($)
  return { ...(cores !== undefined ? { cores: meminfo === null ? cores : await coresWithin($, cores) } : {}), ...(ram !== undefined ? { ramTotalMiB: Math.min(ram, limit ?? ram) } : {}) }
}

/** Reads the machine: cores and RAM (PowerShell on Windows, else POSIX), and the GPUs nvidia-smi lists. */
async function readMachine($: EngineInterface, l: Layout): Promise<MachineInfo> {
  const base = l.isWindows
    ? parseWindowsMachine((await runOut($, ['powershell', '-NoProfile', '-NonInteractive', '-Command', READ_MACHINE_WINDOWS], MACHINE_TIMEOUT_MS)) ?? '')
    : await readPosix($)
  const gpuText = await runOut($, GPU_QUERY, MACHINE_TIMEOUT_MS)
  const gpus = gpuText === null ? [] : parseGpuQuery(gpuText).map(g => ({ index: g.index, vramTotalMiB: g.totalMiB }))
  return { ...base, gpus }
}

/** What the machine has, read once per session; a read that missed cores or RAM is tried again after MACHINE_RETRY_MS. Never throws. */
export async function machineInfo(c: Ctx, $: EngineInterface, l: Layout): Promise<MachineInfo> {
  const now = await $.clock.now()
  const known = c.s.machine
  if (known && (known.complete || now - known.at < MACHINE_RETRY_MS)) return known.info
  const info = await readMachine($, l).catch((): MachineInfo => ({}))
  c.s.machine = { at: now, info, complete: info.cores !== undefined && info.ramTotalMiB !== undefined }
  return info
}

/** The capacity of every resource whoever is at the machine: what a request may name at most. The machine, its disks (and `extraIds`' disks), the margins, ceilings and the capacity option. Never throws. */
export async function fullCapacitiesFor(c: Ctx, $: EngineInterface, l: Layout, extraIds: readonly string[] = []): Promise<Record<string, Capacity>> {
  const info = await machineInfo(c, $, l)
  const disks = [...new Set([...c.s.disks.map(d => d.id), ...extraIds.filter(id => id === 'disk' || id.startsWith('disk-'))])]
  return capacitiesOf(info, disks, {
    minFreeRamPercent: c.cfg.th.minFreeRamPercent, minFreeVramMiB: c.cfg.th.minFreeVramMiB,
    diskMaxUtil: c.cfg.diskMaxUtil, gpuMaxUtil: c.cfg.gpuMaxUtil, cpuMaxUtil: c.cfg.cpuMaxUtil, overrides: c.cfg.capacity,
    solidDisks: c.s.disks.filter(isSolid).map(d => d.id),
  })
}

/** The capacity of every resource as admissions judge it now: the full one, less the reserve while the owner is active. Never throws. */
export async function capacitiesFor(c: Ctx, $: EngineInterface, l: Layout, extraIds: readonly string[] = []): Promise<Record<string, Capacity>> {
  const caps = await fullCapacitiesFor(c, $, l, extraIds)
  return ownerActive(c, await $.clock.now()) ? withReserve(caps, await machineInfo(c, $, l), c.cfg.ownerActive) : caps
}
