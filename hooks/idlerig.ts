import type { EngineInterface, On } from 'claude-code'

import { HOME_WIN, NOW, lock } from './harness'
import type { World } from './harness'
import { leaseAs, leasesOn } from './leaserig'

// Helpers of the idle-disk tests: disks whose counters integrate a load that a test changes, other sessions' leases that
// are old but alive, and time that passes with them beating. Not a test file itself.

/** What the disks do from now on: the busy share (0-1) and MB/s of disk-0 (NVMe) and disk-1 (HDD); `answers` false: the counters cannot be read. */
export type DiskWork = { d0: number; mb0: number; d1: number; answers: boolean }

/** Cumulative Windows counters that follow `work`, moved on at every reading. */
export const disksDo = (w: World, work: DiskWork): void => {
  let last = w.clock.now(), idle0 = 5_000, idle1 = 5_000, bytes0 = 9e9
  w.perfAt = now => {
    const dt = (now - last) / 1000
    last = now
    idle0 += dt * (1 - work.d0)
    idle1 += dt * (1 - work.d1)
    bytes0 += dt * work.mb0 * 1e6
    if (!work.answers) return ''
    const t = 100_000 + (now - NOW) / 1000
    const at = { sys: t * 1e7, perf: t * 1e7, freq: 1e7 }
    return JSON.stringify({ ramFreeKb: 60 * 1024 * 1024, ramTotalKb: 64 * 1024 * 1024, cpu: 2, disks: [
      { name: '0 C:', idle: idle0 * 1e7, read: bytes0, write: 0, ...at },
      { name: '1 D: E:', idle: idle1 * 1e7, read: 9e9, write: 0, ...at },
    ] })
  }
}

/** Another session's lease taken `heldMs` ago whose heartbeat is fresh. Returns its directory name. */
export const oldLease = (w: World, sessionId: string, amounts: Record<string, number>, heldMs: number, opts: Parameters<typeof leaseAs>[3] = {}): string => {
  const name = leaseAs(w, sessionId, amounts, opts)
  rewrite(w, name, { acquiredAt: w.clock.now() - heldMs })
  return name
}

const pathOf = (w: World, name: string): string => `${w.root}/v2/leases/${name}/lease.json`

const rewrite = (w: World, name: string, fields: Record<string, unknown>): void => {
  const text = w.files.get(pathOf(w, name))
  if (text) w.files.set(pathOf(w, name), JSON.stringify({ ...JSON.parse(text), ...fields }))
}

/** Lets `ms` pass in sampler-sized steps, with every other session's lease beating. */
export const pass = async (w: World, ms: number): Promise<void> => {
  for (let left = ms; left > 0; left -= 4_000) {
    for (const l of leasesOn(w)) if (l.lease.sessionId !== 'sess-me') rewrite(w, l.name, { heartbeatAt: w.clock.now() })
    await w.clock.advance(Math.min(left, 4_000))
  }
}

/** Asks for `amounts` with the tool as agent `agentId`, letting the time a reading takes pass. */
export const askFor = async ($: Parameters<typeof lock>[0], w: World, amounts: Record<string, number | 'all'>, agentId: string): Promise<Record<string, any>> => {
  const p = lock($, { action: 'acquire', amounts, reason: agentId, agentId })
  await w.clock.advance(3_000)
  return p
}

/** Notes the rig's handlers as they are registered, so that another session's engine can be made of them (engineOf). */
export const noting = (on: On): { on: On; handlers: Map<string, (...args: any[]) => any> } => {
  const handlers = new Map<string, (...args: any[]) => any>()
  const noted = (event: string, ...rest: any[]) => { handlers.set(event, rest.at(-1)); return (on as any)(event, ...rest) }
  return { on: noted as never, handlers }
}

/**
 * An engine for lock work as a second process has it, over the rig's files, processes and clock: for sessions beside the
 * one the test drives. Its timers that repeat never fire.
 */
export const engineOf = (w: World, handlers: ReadonlyMap<string, (...args: any[]) => any>): EngineInterface => {
  const call = async (event: string, e: Record<string, unknown>) => (await handlers.get(event)?.(null, e))?.value
  const after = (ms: number, run: () => void) => { let live = true; void w.clock.sleep(ms).then(() => { if (live) run() }); return { cancel: () => { live = false } } }
  return {
    clock: { now: async () => w.clock.now(), sleep: (ms: number) => w.clock.sleep(ms), after, every: () => ({ cancel: () => undefined }) },
    env: { get: async (name: string) => (name === 'USERPROFILE' ? HOME_WIN : undefined) },
    store: { get: async () => undefined, set: async () => undefined },
    session: { cwd: async () => w.cwd },
    agent: { list: () => call('agent.list', {}) },
    fs: {
      read: (path: string) => call('fs.read', { path }), stat: (path: string) => call('fs.stat', { path }), list: (path: string) => call('fs.list', { path }),
      exists: (path: string) => call('fs.exists', { path }), write: (path: string, text: string) => call('fs.write', { path, text }),
    },
    process: { run: (argv: readonly string[]) => call('process.run', { argv }) },
  } as never
}
