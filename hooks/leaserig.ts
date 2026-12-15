import { MIN } from './harness'
import type { World } from './harness'

// Lease-mode helpers of the tests: other sessions' leases and guard as files. Not a test file itself.

/** The lease-mode folder of the lock root. */
export const v2Dir = (w: World): string => `${w.root}/v2`

/** Another session's lease, as a file: `amounts` per resource, its heartbeat `ageMs` ago. Returns its directory name. */
export const leaseAs = (w: World, sessionId: string, amounts: Record<string, number>, opts: { ageMs?: number; exclusive?: string[]; name?: string; kind?: string; cls?: string } = {}): string => {
  const now = w.clock.now()
  const age = opts.ageMs ?? 0
  const name = opts.name ?? `${sessionId}-${now}-x${Math.floor(Math.random() * 1e6).toString(36)}`
  const dir = `${v2Dir(w)}/leases/${name}`
  for (const d of [w.root, v2Dir(w), `${v2Dir(w)}/leases`]) if (!w.dirs.has(d)) w.dirs.set(d, now)
  w.dirs.set(dir, now - age)
  w.files.set(`${dir}/lease.json`, JSON.stringify({
    v: 2, leaseId: `lid-${name}`, sessionId, agentId: '', hardware: 'job', reason: 'other', class: opts.cls ?? 'job', amounts, exclusive: opts.exclusive ?? [],
    kind: opts.kind ?? 'command', reservedUntil: 0, shared: false, acquiredAt: now - age, expectedEndAt: now + 20 * MIN, heartbeatAt: now - age, token: `tok-${name}`,
  }))
  return name
}

/** The leases on disk: directory name and parsed record. */
export const leasesOn = (w: World): Array<{ name: string; lease: Record<string, any> }> => {
  const base = `${v2Dir(w)}/leases/`
  return [...w.files.entries()].filter(([k]) => k.startsWith(base) && k.endsWith('/lease.json') && k.slice(base.length).split('/').length === 2)
    .map(([k, t]) => ({ name: k.slice(base.length, k.length - '/lease.json'.length), lease: JSON.parse(t) }))
}

/** Another session holds the ledger guard, its record written `ageMs` ago (negative: dated ahead). */
export const guardAs = (w: World, token: string, ageMs = 0): void => {
  const now = w.clock.now()
  for (const d of [w.root, v2Dir(w)]) if (!w.dirs.has(d)) w.dirs.set(d, now)
  w.dirs.set(`${v2Dir(w)}/guard`, now - Math.max(ageMs, 0))
  w.files.set(`${v2Dir(w)}/guard/owner.json`, JSON.stringify({ sessionId: 'hardware-lock-guard', hardware: 'ledger guard', reason: 'x', acquiredAt: now - ageMs, expectedEndAt: now, heartbeatAt: now - ageMs, token, agentId: '', shared: false }))
}

/** The tests' options for a lease-mode session. */
export const LEASES = { options: { lockModel: 'leases' } }

/**
 * The machine as the probes answer: `cores` logical cores and `ramMiB` of RAM, `usedMiB` of it in use (null: the probe
 * fails), and a realistic idle CPU (`cpuPercent`, default 2 %: a third of a core of 16, under the CPU noise margin).
 */
export const machineIs = (w: World, cores: number, ramMiB: number, usedMiB: number | null, cpuPercent = 2): void => {
  w.answers.machine = JSON.stringify({ cores, ramTotalKb: ramMiB * 1024 })
  w.answers.readings = usedMiB === null ? null : JSON.stringify({ ramFreeKb: (ramMiB - usedMiB) * 1024, ramTotalKb: ramMiB * 1024, cpu: cpuPercent })
}

/** A bridge record in `locks/<id>`, as lease mode writes it, its heartbeat `ageMs` ago. */
export const bridgeAs = (w: World, id: string, token: string, ageMs = 0): void => {
  const now = w.clock.now()
  for (const d of [w.root, w.locks]) if (!w.dirs.has(d)) w.dirs.set(d, now)
  w.dirs.set(`${w.locks}/${id}`, now - ageMs)
  w.files.set(`${w.locks}/${id}/owner.json`, JSON.stringify({ sessionId: 'hardware-lock-v2', agentId: '', hardware: 'shared leases (0.4)', reason: 'held', acquiredAt: now - ageMs, expectedEndAt: now + 30 * MIN, heartbeatAt: now - ageMs, token, shared: false }))
}
