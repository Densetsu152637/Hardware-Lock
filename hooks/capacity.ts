import { jsonObject } from './demand'

// The capacity of each resource in lease mode, from what the machine has: logical cores, RAM, each GPU's VRAM and
// compute, each disk's load scale, and the `capacity` option. Parsing the machine's answers lives here too. Pure.

/** What a resource holds: its amount in `unit`, its physical total (ram, vram) or ceiling (load), and whether it fell back to a 0.3 mutex. */
export type Capacity = {
  cap: number
  unit: string
  /** ram and vram: the physical total in MiB; gpu compute and disk: the ceiling in load units. The live clause measures against it. */
  total?: number
  /** cpu, while the owner is active: the capacity without the reserve. A job that cannot do with `cap` may ask up to this and then runs alone. */
  full?: number
  /** ram: kept free on top of the margin while the owner is active (MiB). */
  reserve?: number
  /** disk: a solid-state one, on which jobs book less. */
  solid?: true
  /** Not detected: capacity 1 and every demand 1, as a 0.3 mutex. */
  mutex: boolean
}

/** One GPU as nvidia-smi lists it. */
export type GpuInfo = { index: number; vramTotalMiB: number }

/** What the machine has, as far as it could be read; an absent field was not detected. */
export type MachineInfo = { cores?: number; ramTotalMiB?: number; gpus?: GpuInfo[] }

/** What the capacities depend on beyond the machine: the margins, the ceilings and the overrides. */
export type CapacityOptions = {
  minFreeRamPercent: number
  minFreeVramMiB: number
  /** The disk load ceiling in percent (default 95). */
  diskMaxUtil: number
  /** The GPU compute ceiling in percent (default 100). */
  gpuMaxUtil: number
  /** The CPU ceiling in percent of the logical cores (default 100). */
  cpuMaxUtil: number
  /** The `capacity` option: an amount per resource id that replaces the detected one. */
  overrides: Readonly<Record<string, number>>
  /** The disks known to be solid-state. */
  solidDisks?: readonly string[]
}

/** Load units of one disk or one GPU's compute at full use. */
export const LOAD_UNITS = 100
/** RAM kept back from the capacity in MiB at least, whatever the percentage. */
const RAM_RESERVE_MIN_MIB = 2048
const PERCENT = 100
const KIB_PER_MIB = 1024

/** A resource not detected: capacity 1, as a 0.3 mutex. */
export const MUTEX: Capacity = { cap: 1, unit: 'slot', mutex: true }

/** The most one job may hold of a resource: its capacity, the owner's reserve included. */
export const mostOf = (c: Capacity): number => c.full ?? c.cap

/** The id of GPU `i`'s compute: `gpu` for GPU 0 (the 0.3 id), `gpu-<i>` for the others. */
export const gpuId = (i: number): string => (i === 0 ? 'gpu' : `gpu-${i}`)
/** The id of GPU `i`'s memory: `vram` for GPU 0, `vram-<i>` for the others. */
export const vramId = (i: number): string => (i === 0 ? 'vram' : `vram-${i}`)

/** The RAM capacity: the total less a reserve of the larger of 2 GiB and minFreeRamPercent. */
const ramCapacity = (total: number, pct: number): Capacity => ({
  cap: Math.max(Math.floor(total - Math.max(RAM_RESERVE_MIN_MIB, (total * pct) / PERCENT)), 1), unit: 'MiB', total, mutex: false,
})

/** The CPU capacity: the logical cores cut to the ceiling (at least 1); the live clause measures busy cores against the same. */
const cpuCapacity = (cores: number, ceilingPercent: number): Capacity => {
  const total = (cores * Math.min(ceilingPercent, PERCENT)) / PERCENT
  return { cap: Math.max(Math.floor(total), 1), unit: 'core', total, mutex: false }
}

/** A load capacity (a disk, a GPU's compute): 100 units at full use, cut to the ceiling. */
const loadCapacity = (ceilingPercent: number): Capacity => {
  const ceiling = Math.max(Math.round((LOAD_UNITS * Math.min(ceilingPercent, PERCENT)) / PERCENT), 1)
  return { cap: ceiling, unit: 'load', total: ceiling, mutex: false }
}

/** The capacities of the GPUs: compute and VRAM per GPU. */
const gpuCapacities = (gpus: readonly GpuInfo[], o: CapacityOptions): [string, Capacity][] => gpus.flatMap(g => [
  [gpuId(g.index), loadCapacity(o.gpuMaxUtil)],
  [vramId(g.index), { cap: Math.max(g.vramTotalMiB - o.minFreeVramMiB, 1), unit: 'MiB', total: g.vramTotalMiB, mutex: false }],
])

/**
 * The capacity of every resource the machine has, by id. Undetected cores, RAM or GPUs leave cpu, ram, gpu and vram as
 * mutexes; disks always have the load scale; a device is one slot. The `capacity` option replaces any id's amount.
 */
export const capacitiesOf = (info: MachineInfo, diskIds: readonly string[], o: CapacityOptions): Record<string, Capacity> => {
  const gpus = info.gpus ?? []
  const detected: Record<string, Capacity> = {
    cpu: info.cores !== undefined && info.cores > 0 ? cpuCapacity(info.cores, o.cpuMaxUtil) : MUTEX,
    ram: info.ramTotalMiB !== undefined && info.ramTotalMiB > 0 ? ramCapacity(info.ramTotalMiB, o.minFreeRamPercent) : MUTEX,
    gpu: MUTEX, vram: MUTEX,
    device: { cap: 1, unit: 'slot', mutex: false },
    ...Object.fromEntries(diskIds.map((id): [string, Capacity] => [id, { ...loadCapacity(o.diskMaxUtil), ...(o.solidDisks?.includes(id) ? { solid: true } : {}) }])),
    ...Object.fromEntries(gpuCapacities(gpus, o)),
  }
  const overridden = Object.entries(o.overrides).filter(([, v]) => v >= 1).map(([id, v]): [string, Capacity] => {
    const was = detected[id]
    return [id, { cap: Math.floor(v), unit: was && !was.mutex ? was.unit : unitOfId(id), ...(was?.total !== undefined ? { total: was.total } : {}), ...(was?.solid ? { solid: true } : {}), mutex: false }]
  })
  return { ...detected, ...Object.fromEntries(overridden) }
}

/** The unit of a resource id whose capacity was set by the option alone. */
const unitOfId = (id: string): string =>
  id === 'cpu' ? 'core' : id === 'ram' || id.startsWith('vram') ? 'MiB' : id.startsWith('gpu') || id.startsWith('disk') ? 'load' : 'slot'

/** The capacity of `id`, or a mutex when it is not known. */
export const capacityIn = (caps: Readonly<Record<string, Capacity>>, id: string): Capacity => caps[id] ?? MUTEX

/**
 * The `capacity` option: a JSON object of resource id to a positive number. Never throws: entries that are not valid
 * are named in `invalid`.
 */
export const parseCapacityOption = (text: string): { overrides: Record<string, number>; invalid: string[] } => {
  if (!text.trim()) return { overrides: {}, invalid: [] }
  const parsed = jsonObject(text)
  if (!parsed) return { overrides: {}, invalid: ['capacity is not a JSON object'] }
  const entries = Object.entries(parsed)
  const valid = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 1
  return {
    overrides: Object.fromEntries(entries.filter((e): e is [string, number] => valid(e[1]))),
    invalid: entries.filter(([, v]) => !valid(v)).map(([k]) => `capacity.${k}`),
  }
}

// ---- reading the machine ----------------------------------------------------------------------------------------

/** Windows: logical cores summed over the processors and the visible RAM, as one JSON object. */
export const READ_MACHINE_WINDOWS =
  '$p = (Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfLogicalProcessors -Sum).Sum; $o = Get-CimInstance Win32_OperatingSystem; ' +
  '[pscustomobject]@{ cores = [int]$p; ramTotalKb = [int64]$o.TotalVisibleMemorySize } | ConvertTo-Json -Compress'

/** Parses READ_MACHINE_WINDOWS output; {} when it is not the JSON expected. Never throws. */
export const parseWindowsMachine = (stdout: string): MachineInfo => {
  const o = jsonObject(stdout.trim())
  if (!o) return {}
  const cores = o.cores, kb = o.ramTotalKb
  return {
    ...(typeof cores === 'number' && cores > 0 ? { cores } : {}),
    ...(typeof kb === 'number' && kb > 0 ? { ramTotalMiB: Math.floor(kb / KIB_PER_MIB) } : {}),
  }
}

/** Linux: the MemTotal of /proc/meminfo in MiB, or undefined. */
export const ramTotalOfMeminfo = (meminfo: string): number | undefined => {
  const kb = Number(/MemTotal:\s+(\d+)/.exec(meminfo)?.[1])
  return Number.isFinite(kb) && kb > 0 ? Math.floor(kb / KIB_PER_MIB) : undefined
}

/** A count of cores from `nproc` or `sysctl -n hw.logicalcpu`, or undefined. */
export const coresOf = (stdout: string | null): number | undefined => {
  const n = Number((stdout ?? '').trim())
  return Number.isInteger(n) && n > 0 ? n : undefined
}

/** macOS: `sysctl -n hw.memsize` (bytes) in MiB, or undefined. */
export const ramOfMemsize = (stdout: string | null): number | undefined => {
  const bytes = Number((stdout ?? '').trim())
  return Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes / (KIB_PER_MIB * KIB_PER_MIB)) : undefined
}
