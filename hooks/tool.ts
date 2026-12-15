import type { EngineInterface } from 'claude-code'

import { DEFAULT_EXPECTED_MIN, MAX_EXPECTED_MIN, ownerKeyOf, queueOf } from './logic'
import type { Owner, Waiter, Who } from './logic'
import { legacyResources, loadWarnings, resolveResources } from './resources'
import { fieldsOf, messageOf, strings, within } from './io'
import { layout, resLayout, snapshot } from './lockfs'
import { holderOf, legacyHolder, staleNow, tick } from './judge'
import { readWaiters } from './waiterfs'
import { labelOf, readNow, sessionCwd, validIds } from './probes'
import { setStatus } from './panelive'
import { releaseHold } from './holds'
import { acquirePinned, busy } from './acquire-set'
import type { SetResult } from './acquire-set'
import { leaveQueueFor, queueWithin, stopPoll } from './waiting'
import { holdKey } from './state'
import type { Ctx } from './state'

// The hardware_lock tool the model calls: acquire (all or none, else queued), release, and status.

/** How long the tool waits for its queue entry to be written before it answers (a refused command does not wait); the poll writes it again if it is not. */
const QUEUE_WRITE_WAIT_MS = 1_000

export type ToolInput = {
  action?: unknown; resources?: unknown; hardware?: unknown; reason?: unknown; expectedMinutes?: unknown; shareWithSubagents?: unknown
}

export const toolInputOf = (e: object): ToolInput => {
  const f = fieldsOf(e)
  return { action: f.get('action'), resources: f.get('resources'), hardware: f.get('hardware'), reason: f.get('reason'), expectedMinutes: f.get('expectedMinutes'), shareWithSubagents: f.get('shareWithSubagents') }
}

export const answer = (value: Record<string, unknown>) => ({ result: JSON.stringify(value) })

export async function whoOf($: EngineInterface, agentId: unknown): Promise<Who> {
  return ({ sessionId: await $.session.id(), agentId: typeof agentId === 'string' ? agentId : '' })
}

export const holderView = (resource: string, o: Owner, now: number) => ({
  resource, sessionId: o.sessionId, agentId: o.agentId || undefined, hardware: o.hardware, reason: o.reason,
  expectedEndAt: new Date(o.expectedEndAt).toISOString(), expectedMinutesLeft: Math.max(Math.round((o.expectedEndAt - now) / 60_000), 0),
})

/** The resource ids a call names: `resources` (ids and aliases), else the 0.1.x `hardware` label. */
async function wanted(c: Ctx, $: EngineInterface, input: ToolInput): Promise<{ ids: string[]; unknown: string[] }> {
  const l = await layout(c, $)
  const cwd = await sessionCwd(c, $)
  const named = strings(input.resources)
  const tokens = named.length > 0 ? named : typeof input.hardware === 'string' && input.hardware.trim() ? legacyResources(input.hardware) : []
  return resolveResources(tokens, c.s.disks, cwd, l.isWindows)
}

export async function acquire(c: Ctx, $: EngineInterface, who: Who, input: ToolInput, ms = 6_000) {
  const want = await wanted(c, $, input)
  if (want.unknown.length > 0) return answer({ acquired: false, error: `unknown resource(s): ${want.unknown.join(', ')}`, resources: validIds(c), note: 'Use resource ids (cpu, ram, gpu, vram, device, disk-<id>), or aliases such as "disk:D:" or "disk" (the disk of the working directory).' })
  if (want.ids.length === 0) return answer({ acquired: false, error: 'name the resources to acquire', resources: validIds(c) })
  const l = await layout(c, $)
  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  const asked = Number(input.expectedMinutes)
  const minutes = Number.isFinite(asked) && asked > 0 ? Math.min(asked, MAX_EXPECTED_MIN) : DEFAULT_EXPECTED_MIN
  const hardware = (typeof input.hardware === 'string' && input.hardware.trim()) || want.ids.join(', ')
  const shared = input.shareWithSubagents === true && who.agentId === ''
  const info = { hardware, reason, minutes, shared }
  const res = await within<SetResult>($, ms, abandoned => acquirePinned(c, $, who, want.ids, { ...info, abandoned }), busy,
    message => ({ ok: false, held: [], error: message }),
    late => { if (late.ok) for (const id of late.taken) { const h = c.s.holds.get(holdKey(who, id)); if (h) void releaseHold(c, $, h, { kind: 'on-purpose' }).catch(() => undefined) } })
  const now = await $.clock.now()
  tick(c, now)
  if (res.ok) {
    // The lock is held from here on: what follows is bookkeeping and advice, and cannot turn the answer into a failure.
    const problems: string[] = []
    try { await leaveQueueFor(c, $, l, who, want.ids, now) } catch (err) { problems.push(`the queue entry could not be updated (${messageOf(err)})`) }
    if (c.s.waits.size === 0) stopPoll(c)
    setStatus(c, $)
    let warnings: string[] = []
    try { warnings = loadWarnings(await readNow(c, $, l, want.ids), want.ids, c.cfg.th) } catch { /* the check is advisory */ }
    return answer({
      acquired: true, resources: want.ids, expectedMinutes: minutes,
      sharedWithSubagents: shared || undefined,
      loadWarnings: warnings.length > 0 ? warnings : undefined,
      problems: problems.length > 0 ? problems : undefined,
      note: 'Release it with action "release" as soon as the run is done; it is also released when this session ends.',
    })
  }
  if (res.error === 'busy') {
    // Other lock work of this session held it up: queue the owner as a refused command would be, so it is told when it is reserved.
    await queueWithin(c, $, l, who, want.ids, hardware, reason, now, QUEUE_WRITE_WAIT_MS)
    return answer({ acquired: false, queued: true, error: 'busy', note: 'The lock could not be checked in time (other locks are being taken). Nothing was taken and this owner is queued: it will be told when all of the resources are reserved for it; do other ready work meanwhile.' })
  }
  if (res.error) return answer({ acquired: false, error: res.error, note: 'The lock could not be taken: do not wait for it; tell the user.' })
  const key = ownerKeyOf(who)
  await queueWithin(c, $, l, who, want.ids, hardware, reason, now, QUEUE_WRITE_WAIT_MS)
  let ahead = -1
  try { ahead = queueOf((await readWaiters($, l, now)).filter(w => w.resources.some(r => want.ids.includes(r))), now).findIndex(w => ownerKeyOf(w) === key) } catch { /* the place is not known now */ }
  return answer({
    acquired: false,
    holders: res.held.map(h => h.holder ? holderView(h.resource, h.holder, now) : { resource: h.resource, queuedFor: { sessionId: h.queuedFor?.sessionId, agentId: h.queuedFor?.agentId || undefined, reason: h.queuedFor?.reason } }),
    queued: true,
    waitersAhead: Math.max(ahead, 0),
    note: 'Nothing was taken (all of the resources or none). Do other ready work meanwhile. This session is queued and will be told when all of them are free; do not poll and do not run the heavy command.',
  })
}

export type ReleaseReport = { released: string[]; problems: string[]; error?: string }

export async function releaseFor(c: Ctx, $: EngineInterface, who: Who, named: string[]): Promise<ReleaseReport> {
  // The main loop frees its subagents' locks too; a subagent frees only its own.
  const mine = [...c.s.holds.values()].filter(h => (who.agentId ? ownerKeyOf(h.who) === ownerKeyOf(who) : h.who.sessionId === who.sessionId))
  let targets = mine.filter(h => h.pinned)
  const problems: string[] = []
  if (named.length > 0) {
    const r = resolveResources(named, c.s.disks, await sessionCwd(c, $), (await layout(c, $)).isWindows)
    if (r.unknown.length > 0) return { released: [], problems: [], error: `unknown resource(s): ${r.unknown.join(', ')}` }
    targets = []
    for (const id of r.ids) {
      const h = mine.find(x => x.id === id)
      if (!h) problems.push(`${id}: not held by this owner`)
      else if (!h.pinned) problems.push(`${id}: in use by a running command; it is released when that command ends`)
      else targets.push(h)
    }
  }
  const released: string[] = []
  for (const h of targets) {
    const outcome = await releaseHold(c, $, h, { kind: 'on-purpose' })
    switch (outcome) {
      case 'released': released.push(h.id); break
      case 'deferred': problems.push(`${h.id}: in use by a running command; it is released when that command ends`); break
      case 'kept': problems.push(`${h.id}: still in use`); break
      case 'failed': problems.push(`${h.id}: could not remove the lock directory`); break
    }
  }
  setStatus(c, $)
  return { released, problems }
}

export async function release(c: Ctx, $: EngineInterface, who: Who, input: ToolInput) {
  const r = await releaseFor(c, $, who, strings(input.resources))
  if (r.error) return answer({ released: [], error: r.error, resources: validIds(c) })
  return answer({ released: r.released, problems: r.problems.length > 0 ? r.problems : undefined, note: r.released.length === 0 && r.problems.length === 0 ? 'This owner holds nothing it took explicitly.' : undefined })
}

export type ResourceRow = { id: string; label: string; holder: Owner | null; isStale: boolean; waiters: Waiter[] }

export async function statusOf(c: Ctx, $: EngineInterface, who: Who) {
  const l = await layout(c, $)
  const now = await $.clock.now()
  tick(c, now)
  const all = await readWaiters($, l, now)
  const legacy = await legacyHolder(c, $, l)
  const rows: ResourceRow[] = []
  for (const id of validIds(c)) {
    const snap = await snapshot($, resLayout(l, id))
    rows.push({ id, label: labelOf(c, id), holder: holderOf(c, snap, now), isStale: staleNow(c, snap, now), waiters: queueOf(all.filter(w => w.resources.includes(id)), now) })
  }
  const readings = await readNow(c, $, l, ['cpu', 'ram', 'gpu', 'vram'])
  return { l, now, rows, legacy, readings, who }
}

export const rowView = (c: Ctx, r: ResourceRow, who: Who, now: number) => ({
  resource: r.id, label: r.label !== r.id ? r.label : undefined,
  held: Boolean(r.holder), heldByYou: Boolean(r.holder && r.holder.sessionId === who.sessionId && r.holder.agentId === who.agentId && c.s.holds.has(holdKey(who, r.id))),
  holder: r.holder ? holderView(r.id, r.holder, now) : undefined,
  waiters: r.waiters.map(w => ({ sessionId: w.sessionId, agentId: w.agentId || undefined, resources: w.resources, reason: w.reason, waitingMinutes: Math.round((now - w.registeredAt) / 60_000) })),
})

export const TOOL_DESCRIPTION =
  'Machine-wide leases for the hardware heavy local jobs compete for, shared by every Claude Code session on this computer. Resources: cpu, ram, gpu, vram, device (attached boards, phones, emulator USB) and one lock per physical disk (disk-<id>; aliases "disk:D:", "disk:/mnt/x", "disk" for the disk of the working directory, "disks", "all"). ' +
  'Benchmarks, GPU and training jobs, stress tests, emulators, flashing, disk-heavy copies and archives, and builds and full test suites are locked automatically by a hook around Bash and PowerShell: a foreground command takes what it needs and releases it when it ends, a background command keeps it until you release it, and a command whose resources are held by another owner waits a few seconds, then is refused with the holders named and its owner queued: the hardware is reserved for the owner when it frees, so retry the command later (a subagent should do other ready work meanwhile). ' +
  'Call this tool with action "acquire" (resources, reason, expectedMinutes) for a long run that spans several commands, or to queue for resources that are held: all of the resources are taken or none, and when none are taken the session is queued and told when all are free (do other ready work, do not poll). ' +
  'Action "release" (optional resources) frees what you took; locks are also released when the session ends and taken over if the holder stops responding. Action "status" shows every resource, its holder and waiters, the disks found and live load readings. ' +
  'Each agent owns its own locks; acquire with shareWithSubagents: true for a main-loop run that subagents carry out. The old "hardware" label still works and maps to resources.'

export const TOOL_SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['acquire', 'release', 'status'], description: 'acquire before a long run or to queue, release when it is done, status to look.' },
    resources: { type: 'array', items: { type: 'string' }, description: 'acquire/release: resource ids or aliases: cpu, ram, gpu, vram, device, disk-<id>, "disk:D:", "disk" (disk of the working directory), "disks", "all". Release defaults to everything this agent took.' },
    hardware: { type: 'string', description: 'acquire: a short label of the run (shown to others); an old-style label without resources maps to resources.' },
    reason: { type: 'string', description: 'acquire: what the run is, a short sentence (shown to waiting sessions).' },
    expectedMinutes: { type: 'number', minimum: 1, description: `acquire: how long you expect to hold it, in minutes (default ${DEFAULT_EXPECTED_MIN}).` },
    shareWithSubagents: { type: 'boolean', description: 'acquire, main loop only: its subagents are covered by these locks too (default: each agent owns its own).' },
  },
  required: ['action'],
}
