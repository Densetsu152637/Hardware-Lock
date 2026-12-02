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

export const HOME_WIN = 'C:\\Users\\me'
export const HOME_POSIX = '/home/me'

export type World = {
  clock: ReturnType<typeof mock.clock>
  session: ReturnType<typeof mock.session>
  files: Map<string, string>
  dirs: Map<string, number>
  /** Every argv the mod ran, in order, as a joined string. */
  ran: string[]
  submitted: string[]
  toasts: string[]
  statuses: Array<string | undefined>
  /** Runs just before the mod's `mkdir` of the lock, once: a rival session creating the lock first. */
  beforeMkdir?: () => void
  /** Runs just before the mod renames the lock directory, once: a rival swapping the lock under it. */
  beforeMove?: () => void
  /** Runs right after the mod renames a file onto owner.json, once: a rival replacing the record before it is read back. */
  afterOwnerMove?: () => void
  /** The next this many renames of the lock directory fail while it still exists (a scanner holding it). */
  failMoves: number
  /** The next this many renames onto owner.json fail while the lock directory exists. */
  failOwnerMoves: number
  /** While set, $.session.id() answers 10 minutes late: every timer of the mod is stalled, as by a sleeping machine. */
  stall: boolean
  /** Runs after the mod writes a file whose path contains the text (a heartbeat already in flight). */
  onWrite?: { match: string; run: () => void }
  root: string
  lock: string
  owner: string
  waiters: string
}

// A POSIX path reaches a Windows test host with the working drive in front of it; drop it.
const norm = (p: string) => p.replace(/\\/g, '/').replace(/^[A-Za-z]:(?=\/(?:home|srv)\/)/, '').replace(/\/+$/, '')
const parentsOf = (p: string): string[] => {
  const out: string[] = []
  let at = p.lastIndexOf('/')
  while (at > 0) { p = p.slice(0, at); out.push(p); at = p.lastIndexOf('/') }
  return out
}

export type Options = { home?: string; start?: boolean; toolName?: string; lockRoot?: string }

export const rig = async ($: Engine, on: On, opts: Options = {}): Promise<World> => {
  const home = opts.home ?? HOME_WIN
  const clock = mock.clock(on, { now: NOW })
  const session = mock.session(on)
  const root = opts.lockRoot ? norm(opts.lockRoot) : `${norm(home)}/.claude/hardware-lock`
  const w: World = {
    clock, session, files: new Map(), dirs: new Map(), ran: [], submitted: [], toasts: [], statuses: [], failMoves: 0, failOwnerMoves: 0, stall: false,
    root, lock: `${root}/lock`, owner: `${root}/lock/owner.json`, waiters: `${root}/waiters`,
  }
  const mkdirs = (p: string) => { for (const d of [p, ...parentsOf(p)]) if (!w.dirs.has(d)) w.dirs.set(d, clock.now()) }
  const touch = (d: string | undefined) => { if (d && w.dirs.has(d)) w.dirs.set(d, clock.now()) }
  const under = (p: string) => (k: string) => k === p || k.startsWith(`${p}/`)

  mock.env(on, home.includes('\\') ? { USERPROFILE: home } : { HOME: home })
  on('session.id', async () => { if (w.stall) await clock.sleep(10 * MIN); return { value: SID } as never })
  on('session.start', async () => ({ cwd: '/repo' }) as never)
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }) as never)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }) as never)
  on('tool.register', (_$, e) => ({ value: { tool: opts.toolName ?? `mcp__${PLUGIN}__${e.name}` } }))
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('ui.toast', (_$, e) => { w.toasts.push(e.text); return { value: undefined } as never })
  on('ui.status', (_$, e) => { w.statuses.push(e.text); return { value: undefined } as never })
  on('prompt.submit', (_$, e) => {
    if (e.origin.kind === 'plugin') w.submitted.push(e.text)
    return { text: e.text }
  })

  on('fs.exists', (_$, e) => { const p = norm(e.path); return { value: w.files.has(p) || w.dirs.has(p) } as never })
  on('fs.read', (_$, e) => {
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

  on('process.run', (_$, e) => {
    const argv = [...e.argv]
    w.ran.push(argv.join(' '))
    const res = (exitCode: number) => ({ value: { exitCode, stdout: '', stderr: exitCode ? 'failed' : '' } }) as never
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

  if (opts.start !== false) await start($)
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
export const holdAs = (w: World, sessionId: string, ageMs = 0, extra: Record<string, unknown> = {}): void => {
  const now = w.clock.now()
  if (!w.dirs.has(w.root)) w.dirs.set(w.root, now)
  w.dirs.set(w.lock, now - ageMs)
  w.files.set(w.owner, JSON.stringify({
    sessionId, token: `tok-${sessionId}`, hardware: 'GPU', reason: 'training', acquiredAt: now - ageMs, expectedEndAt: now + 20 * MIN, heartbeatAt: now - ageMs, ...extra,
  }))
}

/** The lock vanishes, as the other session released it. */
export const freeLock = (w: World): void => {
  w.dirs.delete(w.lock)
  w.files.delete(w.owner)
}

export const ownerOf = (w: World): { sessionId: string; heartbeatAt: number; hardware: string } | undefined => {
  const t = w.files.get(w.owner)
  return t ? JSON.parse(t) : undefined
}

export const waiterFile = (w: World, id: string): Record<string, unknown> | undefined => {
  const t = w.files.get(`${w.waiters}/${id}.json`)
  return t ? JSON.parse(t) : undefined
}

export const addWaiter = (w: World, id: string, registeredAt: number, heartbeatAt = w.clock.now()): void => {
  w.dirs.set(w.waiters, w.clock.now())
  w.files.set(`${w.waiters}/${id}.json`, JSON.stringify({ sessionId: id, hardware: 'GPU', reason: 'other', registeredAt, heartbeatAt }))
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

export const bash = ($: Engine, command: string, tool = 'Bash'): Promise<Answer> =>
  $.tool.call({ tool, command } as never) as Promise<Answer>
