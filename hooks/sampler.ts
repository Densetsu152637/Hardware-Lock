import type { EngineInterface } from 'claude-code'

import { moveArgv, removeFileArgv } from './logic'
import type { Layout } from './logic'
import { GPU_QUERY, READ_WINDOWS, parseGpuQuery, parseMeminfo, parseWindowsMemory } from './resources'
import type { Memory } from './resources'
import { rand, readText, run, runOut } from './io'
import { gpuId, vramId } from './capacity'
import type { Capacity } from './capacity'
import { leaseUsage } from './ledger'
import type { LiveReading, Usage } from './ledger'
import { scanLeases } from './leasefs'
import type { V2 } from './ledgerguard'
import { baselinesAfter, isFresh, liveReading, parseSamples, probeOf } from './samples'
import type { Derived, Probe, Samples } from './samples'
import type { Ctx } from './state'

// Taking samples for the live clause, outside the guard: RAM and each GPU's memory and compute (disk load joins in
// sampler.ts's S6 part), written to `v2/samples.json` (tmp + rename, no guard, last writer wins) for every session.

const READ_TIMEOUT_MS = 3_000
const JSON_INDENT = 2
const PERCENT = 100

/** Reads the samples file; null when there is none or it is not one. Never throws. */
export async function readSamples($: EngineInterface, v: V2): Promise<Samples | null> {
  const text = await readText($, v.samples)
  return text === null ? null : parseSamples(text)
}

/** RAM in use and total: PowerShell on Windows, /proc/meminfo elsewhere; undefined when it cannot be read. */
async function readRam($: EngineInterface, l: Layout): Promise<Memory | undefined> {
  if (l.isWindows) {
    const text = await runOut($, ['powershell', '-NoProfile', '-NonInteractive', '-Command', READ_WINDOWS], READ_TIMEOUT_MS)
    return text === null ? undefined : parseWindowsMemory(text)
  }
  const meminfo = await readText($, '/proc/meminfo')
  return meminfo === null ? undefined : parseMeminfo(meminfo)
}

/** Measures what `probes` cover now: RAM, and each GPU's memory and compute. */
async function measure($: EngineInterface, l: Layout, probes: ReadonlySet<Probe>): Promise<{ derived: Derived; answered: Probe[] }> {
  const ram = probes.has('ram') ? await readRam($, l) : undefined
  const gpuText = probes.has('vram') || probes.has('gpu') ? await runOut($, GPU_QUERY, READ_TIMEOUT_MS) : null
  const gpus = gpuText === null ? [] : parseGpuQuery(gpuText)
  const mem: Record<string, Memory> = { ...(ram ? { ram } : {}), ...Object.fromEntries(gpus.map(g => [vramId(g.index), { used: g.usedMiB, total: g.totalMiB }])) }
  const load: Record<string, number> = Object.fromEntries(gpus.map(g => [gpuId(g.index), Math.min(Math.max(g.util, 0), PERCENT)]))
  const answered: Probe[] = [...(ram ? ['ram' as const] : []), ...(gpus.length > 0 ? ['vram' as const, 'gpu' as const] : [])]
  return { derived: { mem, load }, answered }
}

/** Writes the samples file whole: a temp file in `v2/tmp` renamed over it. Never throws. */
async function writeSamples($: EngineInterface, v: V2, s: Samples): Promise<void> {
  const tmp = `${v.tmp}/samples-${await $.clock.now()}-${rand()}.json`
  try { await $.fs.write(tmp, JSON.stringify(s, null, JSON_INDENT)) } catch { return }
  if (!(await run($, moveArgv(tmp, v.samples, v.isWindows, true)))) await run($, removeFileArgv(tmp, v.isWindows))
}

/** The full grants of the active leases per resource (a read, no reclaim). */
async function activeGrants(c: Ctx, $: EngineInterface, v: V2, caps: Readonly<Record<string, Capacity>>, now: number): Promise<Usage> {
  const scan = await scanLeases(c, $, v, now, false)
  if (scan.kind === 'failed') return {}
  return scan.active.map(e => leaseUsage(e.lease, caps)).reduce<Usage>((sum, u) => {
    const out = { ...sum }
    for (const [id, n] of Object.entries(u)) out[id] = (out[id] ?? 0) + n
    return out
  }, {})
}

/**
 * Takes a sample of what `probes` cover, outside the guard, and writes it for every session: the measurements, the
 * baselines moved by them and the active grants, and the probes that answered (remembered by this session). Returns it.
 */
export async function takeSample(c: Ctx, $: EngineInterface, v: V2, probes: ReadonlySet<Probe>, caps: Readonly<Record<string, Capacity>>): Promise<Samples> {
  const prev = await readSamples($, v)
  const { derived, answered } = await measure($, v.base, probes)
  const now = await $.clock.now()
  for (const p of answered) c.s.probesWorked.add(p)
  const grants = await activeGrants(c, $, v, caps, now)
  const fresh: Samples = {
    // Only what was measured now: an older value never passes for one taken at `at`.
    at: now, derived, baseline: baselinesAfter(prev?.baseline ?? {}, derived, grants),
    probes: answered, ...(prev ? { prevAt: prev.at } : {}), ...(prev?.raw !== undefined ? { raw: prev.raw } : {}),
  }
  await writeSamples($, v, fresh)
  return fresh
}

/** The live clause's inputs for a request: a fresh reading per measured resource, those waiting for one, and those judged on the ledger alone (no probe). */
export type LiveInputs = { live: Record<string, LiveReading>; waiting: string[]; ledgerOnly: string[] }

/** The live clause's total and margin of a measured resource. */
const boundOf = (c: Ctx, id: string, cap: Capacity, mem: Memory | undefined) => {
  const kind = probeOf(id)
  if (kind === 'ram') { const total = mem?.total ?? cap.total ?? cap.cap; return { total, margin: (total * c.cfg.th.minFreeRamPercent) / PERCENT } }
  if (kind === 'vram') return { total: mem?.total ?? cap.total ?? cap.cap, margin: c.cfg.th.minFreeVramMiB }
  return { total: cap.total ?? cap.cap, margin: 0 }
}

/**
 * The live readings for the measured resources of a request: from the samples file when it is at most READING_GATE_MS
 * old, else from a sample taken now (outside the guard). A resource whose probe answers but has no fresh reading waits
 * ('waiting for a reading'); one whose probe never answered on this machine is judged on the ledger alone. Never throws.
 */
export async function liveFor(c: Ctx, $: EngineInterface, v: V2, ids: readonly string[], caps: Readonly<Record<string, Capacity>>): Promise<LiveInputs> {
  const measured = ids.filter(id => probeOf(id) !== undefined && !(caps[id]?.mutex ?? true))
  if (measured.length === 0) return { live: {}, waiting: [], ledgerOnly: [] }
  const probes = new Set(measured.flatMap(id => probeOf(id) ?? []))
  const now = await $.clock.now()
  const known = await readSamples($, v)
  for (const p of known?.probes ?? []) c.s.probesWorked.add(p)
  const covered = (s: Samples | null) => s !== null && isFresh(s.at, now) && measured.every(id => s.derived.mem[id] !== undefined || s.derived.load[id] !== undefined)
  const s = covered(known) ? known : await takeSample(c, $, v, probes, caps).catch(() => null)
  const out: LiveInputs = { live: {}, waiting: [], ledgerOnly: [] }
  for (const id of measured) {
    const cap = caps[id]
    const reading = s && cap && isFresh(s.at, await $.clock.now()) ? liveReading(s, id, boundOf(c, id, cap, s.derived.mem[id])) : undefined
    const probe = probeOf(id)
    if (reading) out.live[id] = reading
    else if (probe && c.s.probesWorked.has(probe)) out.waiting.push(id)
    else out.ledgerOnly.push(id)
  }
  return out
}
