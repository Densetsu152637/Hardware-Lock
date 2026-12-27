import { STALE_MS } from './logic'

// The records Hardware Lock keeps on disk and their parsers: a lock's owner, a waiter, and a weighted lease (lease mode).
// Pure: no engine calls. Every parser takes any text and returns null for what is not a record of its kind.

/** The record of a lock holder (the contents of a lock's `owner.json`). */
export type Owner = {
  sessionId: string
  hardware: string
  reason: string
  acquiredAt: number
  expectedEndAt: number
  heartbeatAt: number
  /** Random per acquisition: proves a record is this holder's and not a later one's. */
  token: string
  /** The subagent that holds it ('' for the main loop of the session). */
  agentId: string
  /** Held by the main loop with shareWithSubagents: its subagents are covered by it. */
  shared: boolean
  /** What the holding subagent is (its name or task description, and type), for people looking at the locks. */
  agentName?: string
  /** A stand-in for a lock directory whose owner.json cannot be read (see unknownOwner): not a real session. */
  unreadable?: boolean
}

/** An amount a waiter or a tool call asks for: a number in the resource's unit, or the whole resource. */
export type Amount = number | 'all'

/** The record of a session or subagent queued for one or more resources. */
export type Waiter = {
  sessionId: string
  hardware: string
  reason: string
  /** Queue order: the earliest live waiter is woken first. */
  registeredAt: number
  /** Refreshed at every poll while waiting; stops once the waiter has been woken, so it ages out unless it acquires. */
  heartbeatAt: number
  /** Set when this waiter was told the resources are free. */
  notifiedAt?: number
  /** The subagent that waits ('' for the main loop). */
  agentId: string
  /** The resources it waits for, all of them at once. */
  resources: string[]
  /** What the waiting subagent is (its name or task description, and type). */
  agentName?: string
  /** Lease mode: what it waits for on each resource. Absent (a 0.3 waiter): it waits for each resource whole. */
  amounts?: Record<string, Amount>
  /** Lease mode: the job count its command's own flags ask for, when they ask for one (the owner's switch bars one above its limit). */
  jobs?: number
  /** Written by 0.4.10 and later: its session counts idle disk shares (diskuse.ts). Without it the waiter is judged by full grants. */
  idleShares?: boolean
  /** Written by 0.4.12 and later: when its owner last asked for it. Too long ago and it claims nothing (CLAIM_LAPSE_MS); without it, its session counts every idle disk share after 5 minutes only. */
  askedAt?: number
  /** Its owner was told that it claims nothing any more, so a reloaded session does not say it again. */
  lapseTold?: boolean
}

/** How a lease is used: by one command, kept for a background command, taken with the tool, or reserved for a waiter. */
export type LeaseKind = 'command' | 'background' | 'tool' | 'reservation' | 'external'

/** The record of one weighted lease (`v2/leases/<dir>/lease.json`): what one job holds of each resource. */
export type Lease = {
  v: 2
  leaseId: string
  sessionId: string
  agentId: string
  agentName?: string
  hardware: string
  reason: string
  /** The workload class its learned profile is kept under (a rule label or a tool `hardware` label). */
  class: string
  /** Amount held per resource id, in the resource's unit; an exclusive resource holds its whole capacity. */
  amounts: Record<string, number>
  /** The resources it holds exclusively: they count as full whatever their capacity. */
  exclusive: string[]
  /** The parallelism the grant was sized for, for an elastic job. */
  jobs?: number
  kind: LeaseKind
  /** A reservation's end (epoch ms); 0 for any other kind. */
  reservedUntil: number
  /** Held by a main loop with shareWithSubagents. */
  shared: boolean
  acquiredAt: number
  /** In memory only, from `used.json` beside the record: when a command last started inside it (a tool lease). Never written into `lease.json`. */
  usedAt?: number
  expectedEndAt: number
  heartbeatAt: number
  /** Random per lease: proves a record is this holder's. */
  token: string
  /** Memory readings (MiB used) per resource at admission: the baseline its own attribution measures from. */
  baselines?: Record<string, number>
  /** The static prior per resource the grant was scaled from: learning divides by it. */
  priors?: Record<string, number>
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const str = (v: unknown): v is string => typeof v === 'string'
const LEASE_KINDS: readonly string[] = ['command', 'background', 'tool', 'reservation', 'external']

/** The JSON object of `text`, read as named fields; null when it is not JSON or not an object. */
const fieldsOfJson = (text: string): ReadonlyMap<string, unknown> | null => {
  try {
    const v: unknown = JSON.parse(text)
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? new Map(Object.entries(v)) : null
  } catch { return null }
}

/** The finite numbers of an object, by key; null when `v` is not an object. */
const numberMap = (v: unknown): Record<string, number> | null => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return null
  return Object.fromEntries(Object.entries(v).filter((e): e is [string, number] => num(e[1])))
}

/** The amounts of an object: numbers above 0, or 'all'. */
export const amountMap = (v: unknown): Record<string, Amount> | undefined => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined
  return Object.fromEntries(Object.entries(v).filter((e): e is [string, Amount] => e[1] === 'all' || (num(e[1]) && e[1] > 0)))
}

/** A name field: a non-empty string, else undefined. */
const nameOf = (v: unknown): string | undefined => (str(v) && v ? v : undefined)

/**
 * Reads an `owner.json` text. Returns null when it is not JSON or lacks a string `sessionId` and numeric `heartbeatAt` and
 * `acquiredAt`; other fields that are missing or mistyped fall back to defaults. Never throws.
 */
export const parseOwner = (text: string): Owner | null => {
  const o = fieldsOfJson(text)
  if (!o) return null
  const sessionId = o.get('sessionId'), heartbeatAt = o.get('heartbeatAt'), acquiredAt = o.get('acquiredAt')
  if (!str(sessionId) || !num(heartbeatAt) || !num(acquiredAt)) return null
  const hardware = o.get('hardware'), reason = o.get('reason'), expectedEndAt = o.get('expectedEndAt'), token = o.get('token'), agentId = o.get('agentId')
  return {
    sessionId,
    hardware: str(hardware) ? hardware : '',
    reason: str(reason) ? reason : '',
    acquiredAt,
    expectedEndAt: num(expectedEndAt) ? expectedEndAt : acquiredAt,
    heartbeatAt,
    token: str(token) ? token : '',
    agentId: str(agentId) ? agentId : '',
    shared: o.get('shared') === true,
    agentName: nameOf(o.get('agentName')),
  }
}

/** The holder of a lock directory whose owner.json is missing or unreadable and which is not stale yet. */
export const UNREADABLE_SESSION = '(unreadable)'

/** A stand-in Owner for an unreadable lock directory, timed from its `mtime` (or `now` when unknown) so it ages out like a real one. */
export const unknownOwner = (mtime: number | undefined, now: number): Owner => ({
  sessionId: UNREADABLE_SESSION, unreadable: true, hardware: 'unknown hardware', reason: 'owner not readable yet', acquiredAt: mtime ?? now,
  expectedEndAt: (mtime ?? now) + STALE_MS, heartbeatAt: mtime ?? now, token: '', agentId: '', shared: false,
})

/**
 * Reads a waiter file's text. Returns null when it is not JSON or lacks a string `sessionId` and numeric `registeredAt`
 * and `heartbeatAt`; other fields fall back to defaults, and unknown fields are ignored. Never throws.
 */
export const parseWaiter = (text: string): Waiter | null => {
  const w = fieldsOfJson(text)
  if (!w) return null
  const sessionId = w.get('sessionId'), registeredAt = w.get('registeredAt'), heartbeatAt = w.get('heartbeatAt')
  if (!str(sessionId) || !num(registeredAt) || !num(heartbeatAt)) return null
  const hardware = w.get('hardware'), reason = w.get('reason'), notifiedAt = w.get('notifiedAt'), agentId = w.get('agentId'), resources = w.get('resources')
  const amounts = amountMap(w.get('amounts'))
  return {
    sessionId,
    hardware: str(hardware) ? hardware : '',
    reason: str(reason) ? reason : '',
    registeredAt,
    heartbeatAt,
    notifiedAt: num(notifiedAt) ? notifiedAt : undefined,
    agentId: str(agentId) ? agentId : '',
    resources: Array.isArray(resources) ? resources.filter(str) : [],
    agentName: nameOf(w.get('agentName')),
    ...(amounts ? { amounts } : {}),
    ...(num(w.get('jobs')) ? { jobs: Number(w.get('jobs')) } : {}),
    ...(w.get('idleShares') === true ? { idleShares: true } : {}),
    ...(num(w.get('askedAt')) ? { askedAt: Number(w.get('askedAt')) } : {}),
    ...(w.get('lapseTold') === true ? { lapseTold: true } : {}),
  }
}

/** The exclusive ids of a lease record: an array of ids, or `true` for every resource it names. */
const exclusiveOf = (v: unknown, amounts: Record<string, number>): string[] =>
  v === true ? Object.keys(amounts) : Array.isArray(v) ? v.filter(str) : []

/**
 * Reads a `lease.json` text. Returns null when it is not a v2 lease: not JSON, or lacking `v: 2`, a string `leaseId`,
 * `sessionId` and `token`, numeric `heartbeatAt` and `acquiredAt`, or an `amounts` object. Other fields fall back to
 * defaults. Never throws.
 */
export const parseLease = (text: string): Lease | null => {
  const o = fieldsOfJson(text)
  if (!o || o.get('v') !== 2) return null
  const leaseId = o.get('leaseId'), sessionId = o.get('sessionId'), token = o.get('token'), heartbeatAt = o.get('heartbeatAt'), acquiredAt = o.get('acquiredAt')
  const amounts = numberMap(o.get('amounts'))
  if (!str(leaseId) || !str(sessionId) || !str(token) || !num(heartbeatAt) || !num(acquiredAt) || !amounts) return null
  const kind = o.get('kind'), cls = o.get('class'), hardware = o.get('hardware'), reason = o.get('reason'), agentId = o.get('agentId')
  const reservedUntil = o.get('reservedUntil'), expectedEndAt = o.get('expectedEndAt'), jobs = o.get('jobs')
  const baselines = numberMap(o.get('baselines'))
  const priors = numberMap(o.get('priors'))
  return {
    v: 2, leaseId, sessionId, token, heartbeatAt, acquiredAt, amounts,
    agentId: str(agentId) ? agentId : '',
    agentName: nameOf(o.get('agentName')),
    hardware: str(hardware) ? hardware : '',
    reason: str(reason) ? reason : '',
    class: str(cls) ? cls : '',
    exclusive: exclusiveOf(o.get('exclusive'), amounts),
    ...(num(jobs) ? { jobs } : {}),
    kind: str(kind) && LEASE_KINDS.includes(kind) ? leaseKindOf(kind) : 'command',
    reservedUntil: num(reservedUntil) ? reservedUntil : 0,
    shared: o.get('shared') === true,
    expectedEndAt: num(expectedEndAt) ? expectedEndAt : acquiredAt,
    ...(baselines ? { baselines } : {}),
    ...(priors ? { priors } : {}),
  }
}

/** A lease kind from its checked text. */
const leaseKindOf = (k: string): LeaseKind => (k === 'background' ? 'background' : k === 'tool' ? 'tool' : k === 'reservation' ? 'reservation' : k === 'external' ? 'external' : 'command')
