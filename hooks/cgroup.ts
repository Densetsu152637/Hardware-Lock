import type { EngineInterface } from 'claude-code'

import type { Memory } from './readings'
import { readText } from './io'

// The limits of the Linux container a session runs in: /proc and nproc show the whole host there, and a lock that counts
// the host's memory hands out what the container may not use. On a host itself these files are absent or say no limit.

const BYTES_PER_MIB = 1024 * 1024
const V2 = '/sys/fs/cgroup'
const V1 = '/sys/fs/cgroup/memory'

/** A count of bytes in MiB; undefined for `max`, an empty file or none. */
const mib = (text: string | null | undefined): number | undefined => {
  const n = Number(text?.trim() || undefined)
  return Number.isFinite(n) && n > 0 ? Math.floor(n / BYTES_PER_MIB) : undefined
}

/** The page cache a container gives back under pressure (`inactive_file` of memory.stat) in MiB: no real use. */
const reclaimable = (stat: string | null): number =>
  mib((/^total_inactive_file (\d+)/m.exec(stat ?? '') ?? /^inactive_file (\d+)/m.exec(stat ?? ''))?.[1]) ?? 0

/** The container's memory limit in MiB (cgroup v2, else v1) and the files that go with it; undefined where there is none. */
async function limitOf($: EngineInterface): Promise<{ total: number; usage: string; stat: string } | undefined> {
  const v2 = await readText($, `${V2}/memory.max`)
  const total = mib(v2 ?? await readText($, `${V1}/memory.limit_in_bytes`))
  if (total === undefined) return undefined
  return v2 !== null ? { total, usage: `${V2}/memory.current`, stat: `${V2}/memory.stat` } : { total, usage: `${V1}/memory.usage_in_bytes`, stat: `${V1}/memory.stat` }
}

/** The container's memory limit in MiB; undefined where there is none. Never throws. */
export async function memoryLimit($: EngineInterface): Promise<number | undefined> {
  return (await limitOf($))?.total
}

/**
 * The memory a session can use: the host's reading, or inside a container with a lower limit that limit, with the larger
 * of what the container uses and what the host has too little of to give. Never throws.
 */
export async function withinContainer($: EngineInterface, host: Memory): Promise<Memory> {
  const limit = await limitOf($)
  if (limit === undefined || limit.total >= host.total) return host
  const { total, usage, stat } = limit
  const own = (mib(await readText($, usage)) ?? 0) - reclaimable(await readText($, stat))
  return { total, used: Math.min(Math.max(own, total - (host.total - host.used), 0), total) }
}

/** The cores a container's CPU quota (cgroup v2, else v1) allows, at most `cores`; `cores` where there is no quota. Never throws. */
export async function coresWithin($: EngineInterface, cores: number): Promise<number> {
  const v2 = await readText($, `${V2}/cpu.max`)
  const texts = v2 !== null ? v2.trim().split(/\s+/) : [await readText($, `${V2}/cpu/cpu.cfs_quota_us`), await readText($, `${V2}/cpu/cpu.cfs_period_us`)]
  const [quota, period] = texts.map(Number)
  return quota && period && quota > 0 && period > 0 ? Math.min(Math.max(Math.floor(quota / period), 1), cores) : cores
}
