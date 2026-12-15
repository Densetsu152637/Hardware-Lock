import type { EngineInterface } from 'claude-code'

import { holderText } from './logic'
import type { Layout, Who } from './logic'
import { readingsLine, resolveResources } from './resources'
import { exists, messageOf } from './io'
import { layout, readOwner, releaseLock, resLayout } from './lockfs'
import { isBridge } from './bridge'
import { breakLeases } from './leasetool'
import { detectDisks, sessionCwd, validIds } from './probes'
import { openPane, setStatus } from './panelive'
import { stopHeartbeatIfIdle } from './holds'
import { releaseFor } from './tool'
import { statusOf } from './toolviews'
import { holdKey } from './state'
import type { Ctx } from './state'

// The /hwlock command the person types: status, pane, release and break.

/** The origins `/hwlock break` accepts: the person's own prompt at the terminal, over Remote Control, or through an SDK host such as the desktop app. */
const TYPED_ORIGINS = new Set(['composer', 'bridge', 'sdk'])
/** The width of the resource id column in the status report. */
const ID_COLUMN = 9

/** What a /hwlock verb is handed: this session's main loop, the words after the verb, the whole text, its origin and the lock folder. */
export type VerbInput = { who: Who; rest: string[]; args: string; origin: string; l: Layout }

async function releaseVerb(c: Ctx, $: EngineInterface, v: VerbInput): Promise<string> {
  const out = await releaseFor(c, $, v.who, v.rest)
  if (out.error) return `Nothing released: ${out.error}.`
  const left = out.leftQueue ? ' Left the queue.' : ''
  return (out.released.length > 0 ? `Released ${out.released.join(', ')}.` : `Nothing released${out.problems.length > 0 ? `: ${out.problems.join('; ')}` : ''}.`) + left
}

async function breakVerb(c: Ctx, $: EngineInterface, v: VerbInput): Promise<string> {
  const { l, rest } = v
  if (!TYPED_ORIGINS.has(v.origin)) return '/hwlock break is for the person at the keyboard: it was refused because it did not come from a typed prompt.'
  const r = rest.length > 0 ? resolveResources(rest, c.s.disks, await sessionCwd(c, $), l.isWindows) : { ids: validIds(c), unknown: [] as string[] }
  if (r.unknown.length > 0) return `Unknown resource(s): ${r.unknown.join(', ')}.`
  const cleared: string[] = []
  const leases = c.cfg.lockModel === 'leases'
  if (leases) cleared.push(...(await breakLeases(c, $, r.ids)).map(id => `leases on ${id}`))
  for (const id of r.ids) {
    const rl = resLayout(l, id)
    if (!(await exists($, rl.lock))) continue
    // In lease mode a bridge goes with its leases (tidied inside the guard), never by itself.
    if (leases && isBridge(await readOwner($, rl.owner))) continue
    for (const h of [...c.s.holds.values()].filter(x => x.id === id)) c.s.holds.delete(holdKey(h.who, id))
    if (await releaseLock($, rl)) cleared.push(id)
  }
  if (rest.length === 0 && (await exists($, l.lock)) && (await releaseLock($, l))) cleared.push('the 0.1.x lock')
  stopHeartbeatIfIdle(c)
  setStatus(c, $)
  return cleared.length > 0 ? `Cleared ${cleared.join(', ')}. Their holders learn on their next heartbeat that they lost them; a run already started is not stopped.` : 'Nothing was held; nothing to clear.'
}

async function paneVerb(c: Ctx, $: EngineInterface): Promise<string> {
  return openPane(c, $)
}

async function statusVerb(c: Ctx, $: EngineInterface, v: VerbInput): Promise<string> {
  const { l, who } = v
  await detectDisks(c, $, l, 'fresh')
  const st = await statusOf(c, $, who)
  const resourceLines = st.rows.flatMap(r => {
    const mineHere = r.holder ? c.s.holds.has(holdKey({ sessionId: r.holder.sessionId, agentId: r.holder.agentId }, r.id)) && r.holder.sessionId === who.sessionId : false
    const holder = r.holder ? `${mineHere ? 'held by THIS session' : 'held'}: ${holderText(r.holder, st.now)}` : r.isStale ? 'free (a stale holder is present and will be taken over)' : 'free'
    return [
      `${r.id.padEnd(ID_COLUMN)} ${holder}`,
      ...r.waiters.map((w, i) => `  waiter ${i + 1}: session ${w.sessionId}${w.agentId ? ` (agent ${w.agentId})` : ''} for ${w.resources.join(', ')}${w.reason ? ` (${w.reason})` : ''}${w.notifiedAt ? ', woken' : ''}`),
    ]
  })
  return [
    'Hardware Lock',
    ...resourceLines,
    ...(st.legacy ? [`0.1.x lock held by ${holderText(st.legacy, st.now)}: it stands for every resource`] : []),
    `disks     ${c.s.disks.map(d => `${d.id} = ${d.label}`).join('; ')}${c.s.disksFailed ? ' (detection failed)' : ''}`,
    `load      ${readingsLine(st.readings)} (advisory; notes appear below ${c.cfg.th.minFreeRamPercent}% free RAM, ${c.cfg.th.minFreeVramMiB} MiB free VRAM, above ${c.cfg.th.maxCpuPercent}% CPU)`,
    `options   enforce=${c.cfg.enforce} lockBuilds=${c.cfg.builds ? 'on' : 'off'} rules=${c.cfg.rules.compiled.length}${c.cfg.invalid.length ? ` (${c.cfg.invalid.length} invalid ignored)` : ''}`,
    `root      ${l.root}`,
  ].join('\n')
}

/** The answer to a word that is no /hwlock verb. */
const unknownVerb = (v: VerbInput): string =>
  `"${v.args.trim()}" is not a Hardware Lock command: use status, pane, release [resources] or break [resources].`

/** Runs the verb the first word names (any case; none means status). */
function runVerb(c: Ctx, $: EngineInterface, word: string, v: VerbInput): Promise<string> {
  // A static switch of one-line delegations, not a table of handlers: the engine's loader follows $ only into a function
  // it can name where it is called, so a handler looked up at run time could not be handed $.
  switch (word.toLowerCase()) {
    case 'release': return releaseVerb(c, $, v)
    case 'break': return breakVerb(c, $, v)
    case 'pane': return paneVerb(c, $)
    case '':
    case 'status': return statusVerb(c, $, v)
    default: return Promise.resolve(unknownVerb(v))
  }
}

/**
 * Answers `/hwlock <args>`. Never throws: a failure is answered as text. Side effects are the verb's (release and break
 * free locks; pane opens the pane; status detects the disks again).
 * @param origin where the command came from (`e.origin.kind`); break accepts only a typed prompt
 */
export async function onCommand(c: Ctx, $: EngineInterface, args: string, origin: string): Promise<{ text: string }> {
  try {
    const who: Who = { sessionId: await $.session.id(), agentId: '' }
    const [word = '', ...rest] = args.trim().split(/\s+/).filter(Boolean)
    const l = await layout(c, $)
    return { text: await runVerb(c, $, word, { who, rest, args, origin, l }) }
  } catch (err) { return { text: `Hardware Lock failed: ${messageOf(err)}` } }
}
