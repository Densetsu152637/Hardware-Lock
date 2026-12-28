import type { On } from 'claude-code'
import { mock } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

// Shared rig of the tests: the engine beneath the mod, answered from memory, with a small in-memory file system and a
// process runner that understands the few commands the mod issues (mkdir, move, rmdir, del, and their POSIX forms).
// Not a test file itself.

export const PLUGIN = 'hardware-lock'
export const TOOL = 'mcp__hardware-lock__hardware_lock'
export const SID = 'sess-me'
export const NOW = Date.parse('2026-10-26T12:00:00Z')
export const MIN = 60_000
/** The tests' options for a mutex-mode session (0.3 behaviour, the rollback): the suite of 0.3 runs under it. */
export const MUTEX = { options: { lockModel: 'mutex' } }

export const HOME_WIN = 'C:\\Users\\me'
export const HOME_POSIX = '/home/me'

export type World = {
  clock: ReturnType<typeof mock.clock>
  session: ReturnType<typeof mock.session>
  files: Map<string, string>
  /** Folders that are links or junctions. */
  links: Set<string>
  dirs: Map<string, number>
  /** Every argv the mod ran, in order, as a joined string. */
  ran: string[]
  /** The process ids that run (external holders' liveness checks); a pid not in it is gone. `pidCheckFails` makes the check itself fail. */
  pids: Set<number>
  /** Each running pid's image (default llama-server.exe) and start time (mock ms; unset: unknown). */
  pidImages: Map<number, string>
  pidStarts: Map<number, number>
  pidCheckFails: boolean
  /** The agents `$.agent.list()` answers. */
  agents: Array<{ id: string; status: string; description?: string; type?: string }>
  /** Every process the mod starts takes this long (mock time): a slow session chain. */
  slowProcess: number
  /** Messages the mod sent to subagents. */
  sent: Array<{ to: unknown; text: string }>
  submitted: string[]
  toasts: string[]
  /** Every pane the mod opened, in order: its id and the seat and keyboard it asked for. */
  opened?: Array<{ id: string; placement?: string; focus?: boolean }>
  statuses: Array<string | undefined>
  /** Runs just before the mod's `mkdir` of the lock, once: a rival session creating the lock first. */
  beforeMkdir?: () => void
  /** Runs just before the mod renames the lock directory, once: a rival swapping the lock under it. */
  beforeMove?: () => void
  /** Runs right after the mod renames a file onto owner.json, once: a rival replacing the record before it is read back. */
  afterOwnerMove?: () => void
  /** The next this many renames of the lock directory fail while it still exists (a scanner holding it). */
  failMoves: number
  /** The child process the tool's wait sleeps in cannot be started. */
  noSleeper?: boolean
  /** The next this many renames onto owner.json fail while the lock directory exists. */
  failOwnerMoves: number
  /** Renames of a file onto a path that ends in this fail, for as long as it is set. */
  failMovesOnto?: string
  /** While set, $.session.id() answers 10 minutes late: every timer of the mod is stalled, as by a sleeping machine. */
  stall: boolean
  /** Runs after the mod writes a file whose path contains the text (a heartbeat already in flight). */
  onWrite?: { match: string; run: () => void }
  /** Lease mode: the raw disk sample answer at a moment (mock ms); set, it is used instead of `answers.perf`. */
  perfAt?: (nowMs: number) => string
  /** A file whose text depends on the moment (mock ms), such as /proc/stat; undefined: the stored files answer. */
  readAt?: (path: string, nowMs: number) => string | undefined
  /** The next `count` reads of a file whose path contains `match` fail, as during a replace on Windows. */
  failReads?: { match: string; count: number }
  /** Reads of a file whose path contains `match` take `ms` of mock time. */
  slowReads?: { match: string; ms: number }
  root: string
  locks: string
  /** The cpu lock: the default resource of the helpers below. */
  lock: string
  owner: string
  waiters: string
  /** The session's directory. */
  cwd: string
  /** What the commands that read the machine answer; null is a failed command. */
  answers: { disks: string | null; readings: string | null; nvidia: string | null; lsblk: string | null; nproc: string; machine: string | null; gpus: string | null; /** Free space per volume (PowerShell JSON, or `df -kP` text); null: unreadable. */ free: string | null; /** Lease mode: the raw disk sample answers, used in turn (the last one stays); null: memory only. */ perf: string[] | null }
}

export const DISKS_JSON = JSON.stringify([
  { number: 0, name: 'Example SSD', media: 'SSD', bus: 'NVMe', letters: ['C'] },
  { number: 1, name: 'Example HDD', media: 'HDD', bus: 'SATA', letters: ['D', 'E'] },
])
export const READINGS_OK = JSON.stringify({ ramFreeKb: 8_000_000, ramTotalKb: 16_000_000, cpu: 10 })
/** Lease mode: 16 logical cores and 16 000 000 KiB of RAM (15 625 MiB), as READ_MACHINE_WINDOWS answers. */
export const MACHINE_OK = JSON.stringify({ cores: 16, ramTotalKb: 16_000_000 })

export const LSBLK_JSON = JSON.stringify({ blockdevices: [
  { name: 'sda', type: 'disk', rota: false, mountpoints: [null], children: [{ name: 'sda1', type: 'part', rota: false, mountpoints: ['/'] }, { name: 'sda2', type: 'part', rota: false, mountpoints: ['/home'] }] },
  { name: 'sdb', type: 'disk', rota: true, mountpoints: [null], children: [{ name: 'sdb1', type: 'part', rota: true, mountpoints: ['/mnt/data'] }] },
  { name: 'loop0', type: 'loop', rota: false, mountpoints: ['/snap/core'] },
] })

/** The lock directory and the owner record of a resource. */
export const lockDir = (w: { locks: string }, id: string): string => `${w.locks}/${id}`

// The test host resolves a path that is not absolute on its own system: a POSIX path reaches a Windows host with the
// working drive in front of it, a Windows path reaches a POSIX host with the working folder in front of it. Drop either.
const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\/.*?\/(?=[A-Za-z]:(?:\/|$))/, '').replace(/^[A-Za-z]:(?=\/(?:home|srv|proc)\/)/, '').replace(/\/+$/, '')
const parentsOf = (p: string): string[] => {
  const out: string[] = []
  let at = p.lastIndexOf('/')
  while (at > 0) { p = p.slice(0, at); out.push(p); at = p.lastIndexOf('/') }
  return out
}

export type Options = { home?: string; start?: boolean; toolName?: string; lockRoot?: string; cwd?: string; env?: Record<string, string> }

export const rig = async ($: Engine, on: On, opts: Options = {}): Promise<World> => {
  const home = opts.home ?? HOME_WIN
  const clock = mock.clock(on, { now: NOW })
  const session = mock.session(on)
  mock.store(on)
  const root = opts.lockRoot ? norm(opts.lockRoot) : `${norm(home)}/.claude/hardware-lock`
  const w: World = {
    clock, session, files: new Map(), dirs: new Map(), links: new Set(), ran: [], sent: [], agents: [], slowProcess: 0, pids: new Set(), pidImages: new Map(), pidStarts: new Map(), pidCheckFails: false, submitted: [], toasts: [], statuses: [], failMoves: 0, failOwnerMoves: 0, stall: false,
    root, locks: `${root}/locks`, lock: `${root}/locks/cpu`, owner: `${root}/locks/cpu/owner.json`, waiters: `${root}/waiters`,
    cwd: opts.cwd ?? (home.includes('\\') ? 'C:/Projects/app' : '/home/me/app'),
    answers: { disks: DISKS_JSON, readings: READINGS_OK, nvidia: null, lsblk: null, nproc: '8', machine: MACHINE_OK, gpus: null, free: null, perf: null },
  }
  const mkdirs = (p: string) => { for (const d of [p, ...parentsOf(p)]) if (!w.dirs.has(d)) w.dirs.set(d, clock.now()) }
  const touch = (d: string | undefined) => { if (d && w.dirs.has(d)) w.dirs.set(d, clock.now()) }
  const under = (p: string) => (k: string) => k === p || k.startsWith(`${p}/`)

  mock.env(on, { ...(home.includes('\\') ? { USERPROFILE: home } : { HOME: home }), ...opts.env })
  on('session.id', async () => { if (w.stall) await clock.sleep(10 * MIN); return { value: SID } as never })
  on('session.start', async () => ({ cwd: '/repo' }) as never)
  on('session.send', (_$, e) => { w.sent.push({ to: e.to, text: e.text }); return { isDelivered: true } as never })
  on('session.cwd', () => ({ value: w.cwd }) as never)
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }) as never)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }) as never)
  on('tool.register', (_$, e) => ({ value: { tool: opts.toolName ?? `mcp__${PLUGIN}__${e.name}` } }))
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('ui.toast', (_$, e) => { w.toasts.push(e.text); return { value: undefined } as never })
  on('ui.status', (_$, e) => { w.statuses.push(e.text); return { value: undefined } as never })
  on('ui.open', (_$, e) => { (w.opened ??= []).push({ id: e.id, placement: e.placement, focus: e.focus }); return { value: { isPlaced: true } } as never })
  on('ui.panes', () => ({ value: [] }) as never)
  on('prompt.submit', (_$, e) => {
    if (e.origin.kind === 'plugin') w.submitted.push(e.text)
    return { text: e.text }
  })

  on('fs.exists', async (_$, e) => { if (w.stall) await clock.sleep(10 * MIN); const p = norm(e.path); return { value: w.files.has(p) || w.dirs.has(p) } as never })
  on('fs.read', async (_$, e) => {
    if (w.slowReads && norm(e.path).includes(w.slowReads.match)) await clock.sleep(w.slowReads.ms)
    const fr = w.failReads
    if (fr && fr.count > 0 && norm(e.path).includes(fr.match)) { fr.count--; throw new Error(`EBUSY ${e.path}`) }
    const live = w.readAt?.(norm(e.path), clock.now())
    if (live !== undefined) return { value: live } as never
    const t = w.files.get(norm(e.path))
    if (t === undefined) throw new Error(`ENOENT ${e.path}`)
    return { value: t } as never
  })
  on('fs.write', (_$, e) => {
    const p = norm(e.path)
    const parent = parentsOf(p)[0] ?? p
    mkdirs(parent)
    if (!w.files.has(p)) touch(parent)
    w.files.set(p, e.text)
    if (w.onWrite && p.includes(w.onWrite.match)) { const f = w.onWrite.run; w.onWrite = undefined; f() }
    return { value: undefined } as never
  })
  on('fs.stat', (_$, e) => {
    const p = norm(e.path)
    if (w.links.has(p)) return { value: { kind: 'dir', size: 0, mtimeMs: clock.now(), isLink: true } } as never
    if (w.dirs.has(p)) return { value: { kind: 'dir', size: 0, mtimeMs: w.dirs.get(p), isLink: false } } as never
    if (w.files.has(p)) return { value: { kind: 'file', size: (w.files.get(p) ?? '').length, mtimeMs: clock.now(), isLink: false } } as never
    throw new Error(`ENOENT ${e.path}`)
  })
  on('fs.list', (_$, e) => {
    const p = norm(e.path)
    if (!w.dirs.has(p)) return { value: [] } as never
    const kids = new Map<string, 'file' | 'dir'>()
    for (const k of w.files.keys()) if (k.startsWith(`${p}/`)) { const [first, ...rest] = k.slice(p.length + 1).split('/'); if (first) kids.set(first, rest.length ? 'dir' : 'file') }
    for (const k of w.dirs.keys()) if (k.startsWith(`${p}/`)) { const first = k.slice(p.length + 1).split('/')[0]; if (first && !kids.has(first)) kids.set(first, 'dir') }
    return { value: [...kids].map(([name, kind]) => ({ name, kind, size: 1, mtimeMs: clock.now(), isLink: false })) } as never
  })

  on('agent.list', () => ({ value: w.agents.map(a => ({ id: a.id, description: a.description ?? '', type: a.type ?? 'general-purpose', status: a.status })) }) as never)
  on('process.run', async (_$, e) => {
    if (w.slowProcess > 0) await clock.sleep(w.slowProcess)
    const argv = [...e.argv]
    w.ran.push(argv.join(' '))
    const res = (exitCode: number) => ({ value: { exitCode, stdout: '', stderr: exitCode ? 'failed' : '' } }) as never
    const answered = (text: string | null) => ({ value: { exitCode: text === null ? 1 : 0, stdout: text ?? '', stderr: '' } }) as never
    const joined = argv.join(' ')
    if (argv[0] === 'powershell' && joined.includes('StartTime')) {
      const pid = Number(/-Id (\d+)/.exec(joined)?.[1])
      const at = w.pidStarts.get(pid)
      return at === undefined || w.pidCheckFails ? res(1) : answered(String(at))
    }
    if (argv[0] === 'tasklist' || argv[0] === 'ps') {
      const pid = argv[0] === 'tasklist' ? Number(/PID eq (\d+)/.exec(joined)?.[1]) : Number(argv[2])
      if (w.pidCheckFails) return res(2)
      const image = w.pidImages.get(pid) ?? 'llama-server.exe'
      if (argv[0] === 'tasklist') return answered(w.pids.has(pid) ? `"${image}","${pid}","Console","1","10,000 K"` : 'INFO: No tasks are running which match the specified criteria.')
      if (!w.pids.has(pid)) return res(1)
      const start = w.pidStarts.get(pid)
      const secs = Math.max(Math.round((clock.now() - (start ?? clock.now())) / 1000), 0)
      return answered(`${image.replace(/\.exe$/, '')} ${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}
`)
    }
    // The sleeping child of the tool's wait: it takes its seconds of mock time.
    if (argv[0] === 'ping' || argv[0] === 'sleep') {
      if (w.noSleeper) throw new Error('ENOENT ping')
      await clock.sleep((argv[0] === 'ping' ? Number(argv[2]) - 1 : Number(argv[1])) * 1000)
      return res(0)
    }
    if (argv[0] === 'df') return answered(w.answers.free)
    if (argv[0] === 'powershell') return answered(joined.includes('DriveInfo') ? w.answers.free : joined.includes('Get-PhysicalDisk') ? w.answers.disks : joined.includes('NumberOfLogicalProcessors') ? w.answers.machine : joined.includes('PerfDisk') ? (w.perfAt ? w.perfAt(clock.now()) : w.answers.perf ? (w.answers.perf.length > 1 ? w.answers.perf.shift() ?? null : w.answers.perf[0] ?? null) : w.answers.readings) : joined.includes('Win32_OperatingSystem') ? w.answers.readings : null)
    if (argv[0] === 'nvidia-smi') return answered(joined.includes('index,utilization.gpu') ? w.answers.gpus : w.answers.nvidia)
    if (argv[0] === 'lsblk') return answered(w.answers.lsblk)
    if (argv[0] === 'nproc') return answered(w.answers.nproc)
    if (argv[0] === 'cmd' && argv[1] === '/c') argv.splice(0, 2)
    const cmd = argv.shift()
    const args = argv.filter(a => !/^\/[ysqf]$/i.test(a) && !/^-[fr]+$/.test(a) && a !== '-p')
    if (cmd === 'mkdir') {
      const p = norm(args[0] ?? '')
      if (p === w.lock && w.beforeMkdir) { const f = w.beforeMkdir; w.beforeMkdir = undefined; f() }
      if (w.dirs.has(p)) return res(1)
      mkdirs(p)
      touch(parentsOf(p)[0])
      return res(0)
    }
    if (cmd === 'move' || cmd === 'mv') {
      const from = norm(args[0] ?? ''), to = norm(args[1] ?? '')
      const isOverwrite = [...e.argv].some(a => a === '/y' || a === '-f')
      if (from === w.lock && w.beforeMove) { const f = w.beforeMove; w.beforeMove = undefined; f() }
      if (from === w.lock && w.failMoves > 0) { w.failMoves--; return res(1) }
      if (w.dirs.has(from)) {
        // As cmd's move does: onto an existing directory, the source goes inside it.
        let dest = to
        if (w.dirs.has(to)) dest = `${to}/${from.slice(from.lastIndexOf('/') + 1)}`
        if (w.dirs.has(dest)) return res(1)
        if (!w.dirs.has(parentsOf(dest)[0] ?? '')) return res(1)
        for (const [k, v] of [...w.dirs]) if (under(from)(k)) { w.dirs.delete(k); w.dirs.set(dest + k.slice(from.length), v) }
        for (const [k, v] of [...w.files]) if (under(from)(k)) { w.files.delete(k); w.files.set(dest + k.slice(from.length), v) }
        touch(parentsOf(from)[0]); touch(parentsOf(dest)[0])
        return res(0)
      }
      if (to === w.owner && w.failOwnerMoves > 0) { w.failOwnerMoves--; return res(1) }
      if (w.failMovesOnto && to.endsWith(w.failMovesOnto)) return res(1)
      const text = w.files.get(from)
      if (text === undefined || (w.files.has(to) && !isOverwrite)) return res(1)
      if (!w.dirs.has(parentsOf(to)[0] ?? '')) return res(1)
      w.files.delete(from); w.files.set(to, text)
      touch(parentsOf(from)[0]); touch(parentsOf(to)[0])
      if (to === w.owner && w.afterOwnerMove) { const f = w.afterOwnerMove; w.afterOwnerMove = undefined; f() }
      return res(0)
    }
    if (cmd === 'rmdir' || (cmd === 'rm' && e.argv.includes('-rf'))) {
      const p = norm(args[0] ?? '')
      if (!w.dirs.has(p)) return res(1)
      for (const k of [...w.dirs.keys()]) if (under(p)(k)) w.dirs.delete(k)
      for (const k of [...w.files.keys()]) if (under(p)(k)) w.files.delete(k)
      touch(parentsOf(p)[0])
      return res(0)
    }
    if (cmd === 'del' || cmd === 'rm') {
      const p = norm(args[0] ?? '')
      const had = w.files.delete(p)
      if (had) touch(parentsOf(p)[0])
      return res(had ? 0 : 1)
    }
    throw new Error(`unexpected command ${argv.join(' ')}`)
  })

  if (opts.start !== false) { await start($); await clock.settle() }
  return w
}

export const start = async ($: Engine): Promise<void> => {
  await $.session.start({ source: 'startup', cwd: '/repo', surface: 'terminal', isInteractive: true } as never)
}

/** Notes the mod appended to the conversation, as text. */
export const notes = (w: World): string[] =>
  w.session.appended().map(r => {
    const block = r.message.content[0] as { text?: string } | undefined
    return block?.text ?? ''
  })

// ---- other sessions, as files ------------------------------------------------------------------------------------

/** Another session holds the lock, its last heartbeat `ageMs` ago. */
export const holdAs = (w: World, sessionId: string, ageMs = 0, extra: Record<string, unknown> = {}, id = 'cpu'): void => {
  const now = w.clock.now()
  if (!w.dirs.has(w.root)) w.dirs.set(w.root, now)
  if (!w.dirs.has(w.locks)) w.dirs.set(w.locks, now)
  w.dirs.set(lockDir(w, id), now - ageMs)
  w.files.set(`${lockDir(w, id)}/owner.json`, JSON.stringify({
    sessionId, agentId: '', token: `tok-${sessionId}-${id}`, hardware: 'GPU', reason: 'training', acquiredAt: now - ageMs, expectedEndAt: now + 20 * MIN, heartbeatAt: now - ageMs, ...extra,
  }))
}

/** The lock vanishes, as the other session released it. */
export const freeLock = (w: World, id = 'cpu'): void => {
  w.dirs.delete(lockDir(w, id))
  w.files.delete(`${lockDir(w, id)}/owner.json`)
}

export const ownerOf = (w: World, id = 'cpu'): { sessionId: string; agentId?: string; heartbeatAt: number; hardware: string; token?: string } | undefined => {
  const t = w.files.get(`${lockDir(w, id)}/owner.json`)
  return t ? JSON.parse(t) : undefined
}

export const waiterFile = (w: World, id: string): Record<string, unknown> | undefined => {
  const t = w.files.get(`${w.waiters}/${id}.json`)
  return t ? JSON.parse(t) : undefined
}

export const addWaiter = (w: World, id: string, registeredAt: number, heartbeatAt = w.clock.now(), resources: string[] = ['cpu']): void => {
  w.dirs.set(w.waiters, w.clock.now())
  w.files.set(`${w.waiters}/${id}.json`, JSON.stringify({ sessionId: id, agentId: '', resources, hardware: 'GPU', reason: 'other', registeredAt, heartbeatAt }))
}

type Answer = { result?: string; deny?: string; context?: readonly string[] }

/** Calls the hardware_lock tool as the model; returns its parsed answer. */
export const lock = async ($: Engine, input: Record<string, unknown>, tool = TOOL): Promise<Record<string, any>> => {
  const done = (await $.tool.call({ tool, ...input } as never)) as Answer
  if (done.deny !== undefined) throw new Error(`denied: ${done.deny}`)
  const text = typeof done.result === 'string' ? done.result : JSON.stringify(done.result)
  return JSON.parse(text)
}

export const runCommand = async ($: Engine, command: string, args = '', origin: { kind: string } = { kind: 'composer' }): Promise<string> => {
  const done = await $.command.run({
    command, args, origin, presentation: { isFullscreen: false, columns: 100 },
  } as never)
  return String((done as { text?: string }).text ?? '')
}

/** Passes a shell command to the (absent) engine beneath: what reaches it is allowed. */
export const shell = (on: On): { ran: string[] } => {
  const seen = { ran: [] as string[] }
  on('tool.call', { tool: 'Bash' }, (_$, e) => { seen.ran.push(String((e as { command?: string }).command)); return { result: 'ok' } as never })
  on('tool.call', { tool: 'PowerShell' }, (_$, e) => { seen.ran.push(String((e as { command?: string }).command)); return { result: 'ok' } as never })
  return seen
}

export const bash = ($: Engine, command: string, tool = 'Bash', extra: Record<string, unknown> = {}): Promise<Answer> =>
  $.tool.call({ tool, command, ...extra } as never) as Promise<Answer>

/** One resource's row of the tool's status answer. */
export const rowOf = (status: Record<string, any>, id: string): Record<string, any> | undefined =>
  (status.resources as Record<string, any>[]).find(r => r.resource === id)

/** The resource locks present on disk, by id. */
export const heldDirs = (w: World): string[] =>
  [...w.dirs.keys()].filter(d => d.startsWith(`${w.locks}/`) && !d.slice(w.locks.length + 1).includes('/')).map(d => d.slice(w.locks.length + 1)).sort()

/** The legacy single lock of 0.1.x, as an older session left it. */
export const legacyLock = (w: World, sessionId: string, ageMs = 0): void => {
  const now = w.clock.now()
  w.dirs.set(w.root, now)
  w.dirs.set(`${w.root}/lock`, now - ageMs)
  w.files.set(`${w.root}/lock/owner.json`, JSON.stringify({ sessionId, hardware: 'GPU', reason: 'old', acquiredAt: now - ageMs, expectedEndAt: now + 20 * MIN, heartbeatAt: now - ageMs, token: 'old-token' }))
}

/** A shell command whose resources may be busy: the hook waits for them, which takes mock time. */
export const bashLater = async ($: Engine, w: World, command: string, tool = 'Bash', extra: Record<string, unknown> = {}): Promise<Answer> => {
  const done = bash($, command, tool, extra)
  await w.clock.advance(7_000)
  return done
}

