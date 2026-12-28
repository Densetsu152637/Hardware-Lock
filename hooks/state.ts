import type { Timer } from 'claude-code'

import { ownerKeyOf } from './logic'
import type { Layout, Who } from './logic'
import { compileRules } from './resources'
import type { Disk, Readings, Rules, Thresholds } from './resources'
import type { Amount, Lease } from './records'
import type { MachineInfo } from './capacity'
import type { LeaseTracks } from './profilesio'
import { DEFAULT_SHARES } from './demand'
import type { Shares } from './demand'
import type { DiskUse } from './diskuse'
import { OWNER_ACTIVE_DEFAULTS } from './owneractive'
import type { OwnerActiveConfig } from './owneractive'
import { BUSY_OFF } from './ownerbusy'
import type { BusySwitch } from './ownerbusy'
import type { LowPriority, RunText } from './lowpriority'

// Hardware Lock: machine-wide leases for the resources heavy local jobs compete for: cpu, ram, gpu, vram, attached
// devices, and each physical disk. A lease is a directory created exclusively, so exactly one owner wins; its holder
// keeps a heartbeat in it, and a waiting session's own mod polls and wakes its session when what it waits for is free.
// No session ever messages another. This file holds the session state every other module reads through one Ctx.

/** The plugin's name, as the engine keys its hooks and pane presses. */
export const PLUGIN = 'hardware-lock'
/** The name the engine gives the tool, until `$.tool.register` says otherwise. */
export const TOOL = `mcp__${PLUGIN}__hardware_lock`
/** The slash command the mod registers: `/hwlock`. */
export const COMMAND = 'hwlock'
/** The origins a command for the person alone accepts (`/hwlock break`, `/hwlock busy on`): their own prompt at the terminal, over Remote Control, or through an SDK host such as the desktop app. */
export const TYPED_ORIGINS: ReadonlySet<string> = new Set(['composer', 'bridge', 'sdk'])
/** The origins only the person's own hand makes: a prompt typed at the terminal or sent over Remote Control. An SDK host's turn (`sdk`) is the desktop app's prompt, and also `claude -p` or a message a program sends. */
export const HAND_ORIGINS: ReadonlySet<string> = new Set(['composer', 'bridge'])
/** The error of a take or a status when the waiting list cannot be read (no caller takes that for an empty queue). */
export const WAITERS_UNREADABLE = 'the waiting list could not be read'

/** Milliseconds in a minute. */
export const MINUTE_MS = 60_000

/** `ms` in whole minutes, rounded to the nearest. */
export const minutesOf = (ms: number): number => Math.round(ms / MINUTE_MS)

/** The load check's thresholds when the options do not set them. */
export const DEFAULT_THRESHOLDS: Readonly<Thresholds> = { minFreeRamPercent: 10, minFreeVramMiB: 1024, maxCpuPercent: 90 }

/** The free space (GiB) a disk must keep for a Cargo build when the option does not set it. */
export const DEFAULT_MIN_FREE_DISK_GIB = 30

/** One look at the locks: their layout and the time it is taken at. */
export type Look = { l: Layout; now: number }

/** One lease this session holds, for one owner (the session's main loop or one of its subagents). */
export type Hold = {
  id: string
  who: Who
  token: string
  /** Foreground and background commands using it now; an automatic hold is released when this drops to 0 and it is not pinned. */
  refs: number
  /** Taken with the tool, or kept for a background command that ran: released only by release or the end of the session. */
  pinned: boolean
  /** The main loop's hold covers its subagents too. */
  shared: boolean
  /** A queued owner's set was taken for it: until then (epoch ms) it may use it, else it is released. 0: not a reservation. */
  reservedUntil: number
}

/**
 * One lease this session holds in lease mode: its directory under `v2/leases`, its record as last written, the commands
 * using it, whether it is kept past them (tool, background job, reservation), and the 0.3 locks it bridges.
 */
export type LeaseHold = { name: string; who: Who; lease: Lease; refs: number; pinned: boolean; bridges: string[]; /** A reservation made by the poll: when its owner registered in line, so that it keeps its place if the reservation turns out too small. */ place?: number; /** A reservation: the job count its build was held to when it was queued. */ limit?: number }

/** One owner of this session in line for a set. This record, not the file, says what it waits for and since when. */
export type Wait = { who: Who; resources: string[]; hardware: string; reason: string; registeredAt: number; /** When its owner last asked for it. */ askedAt: number; /** Its owner was told that it claims nothing any more. */ lapseTold?: boolean; agentName?: string; /** Lease mode: what it waits for on each resource. */ amounts?: Record<string, Amount>; /** Lease mode: the job count its command asks for, if any. */ jobs?: number; /** Lease mode: the job count the lock held its build to, by which it is sized. Never written to the file. */ limit?: number; /** The `wait` call that queued it: only this entry's set is handed to that call. Never written to the file. */ call?: WaitCall }

/** What a call of the tool that waits is given when its set is granted: the lease (null in mutex mode: its holds are pinned). */
export type WaitGrant = { hold: LeaseHold | null; /** The owner held it before this grant: it is not given back when the call ends. */ existing: boolean; ledgerOnly: string[]; /** Mutex mode: the holds this grant took (or turned from a reservation). */ taken: Hold[] }

/**
 * One open call of the tool's `wait`, from its first look to its answer: who waits, what its lease will say, and how the
 * set is handed to it.
 */
export type WaitCall = {
  who: Who
  minutes: number
  shared: boolean
  /** The entry its owner had in line when it began, if any. */
  before: Wait | undefined
  /** Its caller is gone (interrupted, cancelled or ended): what it was granted goes back. */
  isGone: () => boolean
  /** Its caller was seen to be gone (by the poll, or its subagent ended). */
  leave: () => void
  /** It stopped waiting in line (answered, timed out or cancelled): nothing is granted to it there any more. */
  isOver: boolean
  /** What it was given. Its own first attempt sets it; the poll grants it with `grant`, which also wakes it. */
  granted: WaitGrant | null
  grant: (g: WaitGrant) => void
  /** It has begun to settle what the poll reserved for its owner: that becomes its own or goes back. */
  isSettling: boolean
  /** The poll reserved something for its owner and told nobody, because this call was open. */
  hasUntold: boolean
  /** Settles when it is granted or its caller is gone. */
  woken: Promise<void>
  /** What is left of the hook's own time, in ms. */
  ownMs: () => number
}

/** Runs work one item at a time, in the order asked; a failed item does not stop the next. */
const makeQueue = () => {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(work: () => Promise<T>): Promise<T> => {
    const turn = tail.then(work, work)
    tail = turn.catch(() => undefined)
    return turn
  }
}

/** A new, empty session state: no holds, no waits, no timers. */
export const freshState = () => ({
  holds: new Map<string, Hold>(),
  heartbeat: null as Timer | null,
  waits: new Map<string, Wait>(),
  poll: null as Timer | null,
  /** The calls of the tool's `wait` that have not answered yet, by owner key. */
  waitCalls: new Map<string, WaitCall>(),
  ticker: null as Timer | null,
  /** When this session last ran a timer or looked at a lock; a long gap means the machine slept. */
  lastTick: 0,
  /** Until then no lock is judged stale: after a sleep every heartbeat looks old, the holders' own included. */
  suspectUntil: 0,
  mainTurn: '',
  polling: false,
  /** The session ended: no timer is started and no hold is kept any more. */
  ended: false,
  /** Acquisitions and releases of this session run one at a time, so parallel commands see each other's holds. */
  lockQueue: makeQueue(),
  /** Writes and removals of this session's waiter files run one at a time, so a stale write never undoes a newer one. */
  waiterQueue: makeQueue(),
  toolName: TOOL,
  disks: [] as Disk[],
  disksFailed: false,
  lastDetect: 0,
  cwd: '',
  sys: null as { at: number; data: Readings } | null,
  gpu: null as { at: number; data: Readings } | null,
  /** The disk detection running now, if any. */
  detection: null as Promise<void> | null,
  /** Lease mode: the ledger guard record this process last saw held by another, and when it first saw it unchanged. */
  guardSeen: null as { key: string; firstSeen: number } | null,
  /** External holders whose process start time was checked, by `id:pid:start`, and when (a check costs a process start on Windows). */
  externalChecked: new Map<string, number>(),
  /** Lease mode: this session's leases, by lease id. */
  leases: new Map<string, LeaseHold>(),
  /** What each command last ran as and when that was answered, for a permission check that takes too long (shelljob.ts). */
  lastTexts: new Map<string, { at: number; text: RunText }>(),
  /** Lease mode: the token this session last saw on each bridge it relies on, by resource id. */
  bridgeTokens: new Map<string, string>(),
  /** Lease mode: the machine's cores, RAM and GPUs, when read (and when a failed read may be tried again). */
  machine: null as { at: number; info: MachineInfo; complete: boolean } | null,
  /** Lease mode: the probes (ram, vram, disk, gpu) that have answered in this session: one that never did counts as absent. */
  probesWorked: new Set<string>(),
  /** Lease mode: the lease heartbeat timer. */
  leaseBeat: null as Timer | null,
  /** Lease mode: the learning timer, attributing each machine sample to this session's leases (every SAMPLE_EVERY_MS). */
  learnBeat: null as Timer | null,
  /** Lease mode: the resources a sample has measured on this machine: one that never was is judged on the ledger alone. */
  measuredIds: new Set<string>(),
  /** Lease mode: what this session has attributed to each of its leases, by lease id. */
  tracks: new Map<string, LeaseTracks>(),
  /** Lease mode: measured use beyond a tool lease's share, by lease id: told in the holder's next tool answer and in status. */
  overruns: new Map<string, string>(),
  /** Lease mode: resources a 0.3 session took from a bridge while this session's leases on them run (the jobs overlap), with the holder's text. */
  overlaps: new Map<string, string>(),
  /** Lease mode: what each disk did lately, as this session last read it: kept over a samples file written without it. */
  diskUse: {} as DiskUse,
  /** Lease mode: when mouse or keyboard were last used, by the newest sample that says (0: unknown), and when this session last asked. */
  inputAt: 0,
  /** When that sample was taken (0: none yet). */
  inputReadAt: 0,
  inputAskedAt: 0,
  /** Lease mode: the machine-wide sampler timer. */
  sampler: null as Timer | null,
})

/** The state of this session's locks, waits, timers and machine readings. */
export type Session = ReturnType<typeof freshState>

/** The options of the mod, as read at register. */
export type Config = {
  enforce: 'deny' | 'warn' | 'off'
  builds: boolean
  rules: Rules
  invalid: string[]
  lockRoot: string
  th: Thresholds
  /** How resources are held: 0.3 mutexes, or weighted leases in a guarded ledger. */
  lockModel: LockModel
  /** The `capacity` option: an amount per resource id replacing the detected one. */
  capacity: Record<string, number>
  /** The default share of a names-only tool acquire. */
  shares: Shares
  /** Rewrite a build command without a job count to the count that fits (off by default). */
  adjustJobs: boolean
  /** The disk load ceiling, percent. */
  diskMaxUtil: number
  /** The GPU compute ceiling, percent. */
  gpuMaxUtil: number
  /** The CPU ceiling, percent of the logical cores. */
  cpuMaxUtil: number
  /** Busy cores of outside use counted as noise by the CPU live clause. */
  cpuMarginCores: number
  /** Learn per-workload profiles from measurements. */
  learn: boolean
  /** Cargo builds are refused on a disk with less free space than this (GiB); 0: no check. */
  minFreeDiskGiB: number
  /** Lease mode: what admissions leave free while the owner is at the machine. */
  ownerActive: OwnerActiveConfig
  /** Admitted commands run below normal priority. */
  lowPriority: LowPriority
}

/** How resources are held: `mutex` (0.3 locks, a 0.3 client) or `leases` (weighted leases, 0.4). */
export type LockModel = 'mutex' | 'leases'

/** The lease-mode options when the options do not set them (the user's decisions). */
export const LEASE_DEFAULTS = { lockModel: 'leases' as LockModel, diskMaxUtil: 95, gpuMaxUtil: 100, cpuMaxUtil: 100, cpuMarginCores: 0.5, adjustJobs: false, learn: true }

/** The live locks pane: its refresh timer, and whether a refresh runs now or is asked for again. */
export type PaneState = { timer: Timer | null; busy: boolean; again: boolean }

/** The owner's switch as this session last read it, whether its record was damaged then and has been told, and the timer that follows it (with whether a read of its own is under way). */
export type BusyState = { sw: BusySwitch; damaged: boolean; warned: boolean; timer: Timer | null; following: boolean }

/**
 * Everything the mod keeps between hook calls. One Ctx lives for the module's life and is reset in place at every
 * register, never replaced: lock work begun before a reset compares `generation` to see that it is stale.
 */
export type Ctx = {
  s: Session
  /** Moves on at every register and every session end: lock work begun before it gives back what it took instead of keeping it. */
  generation: number
  cfg: Config
  layoutCache: Layout | null
  /** Names of this session's subagents, cached once found. */
  agentNames: Map<string, string>
  pane: PaneState
  busy: BusyState
}

/** The Ctx of a module just loaded: the default options and an empty session. */
export const newCtx = (): Ctx => ({
  s: freshState(),
  generation: 0,
  cfg: {
    enforce: 'deny',
    builds: true,
    rules: compileRules([]),
    invalid: [],
    lockRoot: '',
    th: { ...DEFAULT_THRESHOLDS },
    lockModel: LEASE_DEFAULTS.lockModel,
    capacity: {},
    shares: { ...DEFAULT_SHARES },
    adjustJobs: LEASE_DEFAULTS.adjustJobs,
    diskMaxUtil: LEASE_DEFAULTS.diskMaxUtil,
    gpuMaxUtil: LEASE_DEFAULTS.gpuMaxUtil,
    cpuMaxUtil: LEASE_DEFAULTS.cpuMaxUtil,
    cpuMarginCores: LEASE_DEFAULTS.cpuMarginCores,
    learn: LEASE_DEFAULTS.learn,
    minFreeDiskGiB: DEFAULT_MIN_FREE_DISK_GIB,
    ownerActive: { ...OWNER_ACTIVE_DEFAULTS },
    lowPriority: 'always',
  },
  layoutCache: null,
  agentNames: new Map<string, string>(),
  pane: { timer: null, busy: false, again: false },
  busy: { sw: BUSY_OFF, damaged: false, warned: false, timer: null, following: false },
})

/** The key of a hold in `Session.holds`: one per owner and resource. */
export const holdKey = (who: Who, id: string) => `${ownerKeyOf(who)}|${id}`

/**
 * Runs `work` on this session's lock chain: takes and frees locks one at a time, so parallel commands see each other and
 * a release finishes before the next take. Reads the chain at call time, so a reset Ctx starts a new one.
 * @returns what `work` returns; a rejection of `work` is passed on, and the next item still runs
 */
export const serial = <T>(c: Ctx, work: () => Promise<T>): Promise<T> => c.s.lockQueue(work)
/** Runs `work` on this session's waiter-file chain, one write or removal at a time, so a stale write never undoes a newer one. */
export const waiterSerial = <T>(c: Ctx, work: () => Promise<T>): Promise<T> => c.s.waiterQueue(work)

