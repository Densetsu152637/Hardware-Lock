import type { EngineInterface } from 'claude-code'

import { moveArgv, removeFileArgv } from './logic'
import { rand, readText, run } from './io'
import { resLayout, snapshot } from './lockfs'
import { holderOf } from './judge'
import type { V2 } from './ledgerguard'
import { scanLeases } from './leasefs'
import { BRIDGE_SESSION } from './bridge'
import { booksSolid, kindOfId } from './demand'
import type { Kind } from './demand'
import { usedIn } from './samples'
import { readSamples } from './sampler'
import { attribute, emptyProfiles, isLearned, learned, parseProfiles, runOf } from './profiles'
import type { Profiles, Run, Track } from './profiles'
import { isSolid } from './diskuse'
import type { Ctx, LeaseHold } from './state'

// Learning on disk and in the session: each holder attributes measured use to its own leases at its heartbeat (a read
// of the samples file and the lease list, no spawns), and at release turns them into runs that update the shared
// profiles store under the guard (read-modify-write, tmp + rename).

const JSON_INDENT = 2

/** The resource kinds whose use is learned. */
export const LEARNED_KINDS: readonly Kind[] = ['disk', 'gpu', 'cpu', 'ram', 'vram']

/** Reads the profiles store; none or a corrupt one reads as empty. Never throws. */
export async function readProfiles($: EngineInterface, v: V2): Promise<Profiles> {
  const text = await readText($, v.profiles)
  return text === null ? emptyProfiles() : parseProfiles(text)
}

/** Writes the profiles store whole (call it inside the guard). Never throws. */
export async function writeProfiles($: EngineInterface, v: V2, p: Profiles): Promise<void> {
  const tmp = `${v.tmp}/profiles-${await $.clock.now()}-${rand()}.json`
  try { await $.fs.write(tmp, JSON.stringify(p, null, JSON_INDENT)) } catch { return }
  if (!(await run($, moveArgv(tmp, v.profiles, v.isWindows, true)))) await run($, removeFileArgv(tmp, v.isWindows))
}

/** Applies runs to the store, inside the guard. Never throws. */
export async function learnRuns($: EngineInterface, v: V2, runs: readonly Run[]): Promise<void> {
  if (runs.length === 0) return
  const now = await $.clock.now()
  const before = await readProfiles($, v)
  await writeProfiles($, v, runs.reduce((p, r) => learned(p, r, now), before))
}

/** The session's attribution state of one lease: the last interval it took, its samples per resource and disk read shares. */
export type LeaseTracks = { lastAt: number; tracks: Record<string, Track>; readShares: Record<string, number[]> }

/** The tracks of a lease, made on first use. */
const tracksOf = (c: Ctx, h: LeaseHold): LeaseTracks => {
  const had = c.s.tracks.get(h.lease.leaseId)
  if (had) return had
  const made: LeaseTracks = { lastAt: 0, tracks: {}, readShares: {} }
  c.s.tracks.set(h.lease.leaseId, made)
  return made
}

/** Whether a live 0.3 lock (not a bridge) is on `id`. */
async function oldLockOn(c: Ctx, $: EngineInterface, v: V2, id: string, now: number): Promise<boolean> {
  const holder = holderOf(c, await snapshot($, resLayout(v.base, id)), now)
  return holder !== null && holder.sessionId !== BRIDGE_SESSION
}

/**
 * Whether the leases a sample saw are all still active: one released since is missing from the scan, so its use would
 * be booked to the leases left (a shared interval judged solo). The next sample lists it as released; until then the
 * interval is skipped. A sample without `leaseIds` (written before 0.4.0) is taken as intact.
 */
export const intervalIntact = (sampled: readonly string[] | undefined, active: readonly string[]): boolean =>
  (sampled ?? []).every(id => active.includes(id))

/**
 * Attributes the last sample interval to this session's leases (learning on): per resource, a solo interval gives a full
 * sample, a shared one a raise-only sample when measured use exceeds the estimates. An interval with a release in it,
 * or one a lease did not cover whole, or one whose leases are no longer all active, is skipped. Never throws.
 */
export async function attributeLeases(c: Ctx, $: EngineInterface, v: V2): Promise<void> {
  if (!c.cfg.learn || c.s.leases.size === 0) return
  const s = await readSamples($, v)
  if (!s || s.prevAt === undefined || (s.released ?? []).length > 0) return
  const prevAt = s.prevAt
  const scan = await scanLeases(c, $, v, s.at, false)
  if (scan.kind === 'failed' || !intervalIntact(s.leaseIds, scan.active.map(e => e.lease.leaseId))) return
  for (const h of c.s.leases.values()) {
    const t = tracksOf(c, h)
    if (h.lease.acquiredAt > prevAt || s.at <= t.lastAt) continue
    t.lastAt = s.at
    for (const [id, estimate] of Object.entries(h.lease.amounts)) {
      const kind = kindOfId(id)
      const measured = usedIn(s.derived, id)
      if (!kind || !LEARNED_KINDS.includes(kind) || measured === undefined || !isLearned(h.lease, id)) continue
      const isMemory = kind === 'ram' || kind === 'vram'
      // An external holder's memory is in every baseline taken after it began: it is no share of this lease's use. Its load
      // is in none, so there it is one of those that share the interval.
      const on = scan.active.filter(e => id in e.lease.amounts && !(isMemory && e.lease.kind === 'external'))
      // A load's own baseline only shows use beyond the grants, and the idle floor what others used before the lease, which
      // may have ended since: the least the lease can have used, and the most.
      const beyond = s.baseline[id] ?? 0
      const baseline = isMemory ? h.lease.baselines?.[id] ?? beyond : Math.max(beyond, s.floor?.[id] ?? 0)
      const solo = on.length === 1 && on[0]?.lease.leaseId === h.lease.leaseId && on.every(e => e.lease.acquiredAt <= prevAt) && !(await oldLockOn(c, $, v, id, s.at))
      const interval = { measured, estimate, sumEstimates: on.reduce((sum, e) => sum + (e.lease.amounts[id] ?? 0), 0), solo }
      const got = attribute({ ...interval, baseline })
      if (!got) continue
      const most = isMemory ? undefined : attribute({ ...interval, baseline: beyond })?.value ?? got.value
      if (solo && h.lease.kind === 'tool' && got.value > estimate) c.s.overruns.set(h.lease.leaseId, `measured ${Math.round(got.value)} exceeds your share ${estimate} of ${id}; release the lease and acquire a larger one`)
      const tr = t.tracks[id] ?? { values: [], raiseOnly: [] }
      t.tracks[id] = { values: [...tr.values, got.value], raiseOnly: [...tr.raiseOnly, got.raiseOnly], ...(most !== undefined ? { upper: [...(tr.upper ?? []), most] } : {}) }
      const share = s.derived.readShare?.[id]
      if (solo && share !== undefined) t.readShares[id] = [...(t.readShares[id] ?? []), share]
    }
  }
}

/** The runs a released lease teaches (forgetting its tracks): each resource with enough samples, over its prior. */
export const runsOf = (c: Ctx, h: LeaseHold): Run[] => {
  const t = c.s.tracks.get(h.lease.leaseId)
  c.s.tracks.delete(h.lease.leaseId)
  if (!t || !c.cfg.learn) return []
  const label = h.lease.hardware.trim().toLowerCase()
  // A tool lease says only what its owner chose to take, under any label: it must not teach the command class of that name.
  const cls = h.lease.kind === 'tool' ? `tool: ${label}` : h.lease.class || label
  return Object.entries(t.tracks).flatMap(([id, tr]) => {
    const shares = t.readShares[id] ?? []
    const share = shares.length > 0 ? shares.reduce((a, b) => a + b, 0) / shares.length : undefined
    const got = runOf(cls, id, tr, h.lease.priors?.[id] ?? h.lease.amounts[id], share, booksSolid(cls) && isSolid(c.s.disks.find(d => d.id === id)))
    return got ? [got] : []
  })
}
