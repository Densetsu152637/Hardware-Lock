import type { EngineInterface } from 'claude-code'

import { holderText } from './logic'
import type { Who } from './logic'
import { readingsLine, resolveResources } from './resources'
import { exists, messageOf } from './io'
import { layout, releaseLock, resLayout } from './lockfs'
import { detectDisks, sessionCwd, validIds } from './probes'
import { openPane, setStatus } from './panelive'
import { stopHeartbeatIfIdle } from './holds'
import { releaseFor, statusOf } from './tool'
import { holdKey } from './state'
import type { Ctx } from './state'

// The /hwlock command the person types: status, pane, release and break.

/** The origins `/hwlock break` accepts: the person's own prompt at the terminal, over Remote Control, or through an SDK host such as the desktop app. */
const TYPED_ORIGINS = new Set(['composer', 'bridge', 'sdk'])

export async function commandText(c: Ctx, $: EngineInterface, args: string, origin: string): Promise<string> {
  const who: Who = { sessionId: await $.session.id(), agentId: '' }
  const [word = '', ...rest] = args.trim().split(/\s+/).filter(Boolean)
  const verb = word.toLowerCase()
  const l = await layout(c, $)
  if (verb === 'release') {
    const out = await releaseFor(c, $, who, rest)
    if (out.error) return `Nothing released: ${out.error}.`
    return out.released.length > 0 ? `Released ${out.released.join(', ')}.` : `Nothing released${out.problems.length > 0 ? `: ${out.problems.join('; ')}` : ''}.`
  }
  if (verb === 'break') {
    if (!TYPED_ORIGINS.has(origin)) return '/hwlock break is for the person at the keyboard: it was refused because it did not come from a typed prompt.'
    const r = rest.length > 0 ? resolveResources(rest, c.s.disks, await sessionCwd(c, $), l.isWindows) : { ids: validIds(c), unknown: [] as string[] }
    if (r.unknown.length > 0) return `Unknown resource(s): ${r.unknown.join(', ')}.`
    const cleared: string[] = []
    for (const id of r.ids) {
      const rl = resLayout(l, id)
      if (!(await exists($, rl.lock))) continue
      for (const h of [...c.s.holds.values()].filter(x => x.id === id)) c.s.holds.delete(holdKey(h.who, id))
      if (await releaseLock($, rl)) cleared.push(id)
    }
    if (rest.length === 0 && (await exists($, l.lock)) && (await releaseLock($, l))) cleared.push('the 0.1.x lock')
    stopHeartbeatIfIdle(c)
    setStatus(c, $)
    return cleared.length > 0 ? `Cleared ${cleared.join(', ')}. Their holders learn on their next heartbeat that they lost them; a run already started is not stopped.` : 'Nothing was held; nothing to clear.'
  }
  if (verb === 'pane') return openPane(c, $)
  if (verb !== '' && verb !== 'status') return `"${args.trim()}" is not a Hardware Lock command: use status, pane, release [resources] or break [resources].`
  await detectDisks(c, $, l, true)
  const st = await statusOf(c, $, who)
  const lines = ['Hardware Lock']
  for (const r of st.rows) {
    const mineHere = r.holder ? c.s.holds.has(holdKey({ sessionId: r.holder.sessionId, agentId: r.holder.agentId }, r.id)) && r.holder.sessionId === who.sessionId : false
    const holder = r.holder ? `${mineHere ? 'held by THIS session' : 'held'}: ${holderText(r.holder, st.now)}` : r.isStale ? 'free (a stale holder is present and will be taken over)' : 'free'
    lines.push(`${r.id.padEnd(9)} ${holder}`)
    for (const [i, w] of r.waiters.entries()) lines.push(`  waiter ${i + 1}: session ${w.sessionId}${w.agentId ? ` (agent ${w.agentId})` : ''} for ${w.resources.join(', ')}${w.reason ? ` (${w.reason})` : ''}${w.notifiedAt ? ', woken' : ''}`)
  }
  if (st.legacy) lines.push(`0.1.x lock held by ${holderText(st.legacy, st.now)}: it stands for every resource`)
  lines.push(`disks     ${c.s.disks.map(d => `${d.id} = ${d.label}`).join('; ')}${c.s.disksFailed ? ' (detection failed)' : ''}`)
  lines.push(`load      ${readingsLine(st.readings)} (advisory; notes appear below ${c.cfg.th.minFreeRamPercent}% free RAM, ${c.cfg.th.minFreeVramMiB} MiB free VRAM, above ${c.cfg.th.maxCpuPercent}% CPU)`)
  lines.push(`options   enforce=${c.cfg.enforce} lockBuilds=${c.cfg.builds ? 'on' : 'off'} rules=${c.cfg.rules.compiled.length}${c.cfg.invalid.length ? ` (${c.cfg.invalid.length} invalid ignored)` : ''}`)
  lines.push(`root      ${l.root}`)
  return lines.join('\n')
}

/** Answers `/hwlock`: the command's text, or why it failed. */
export async function onCommand(c: Ctx, $: EngineInterface, args: string, origin: string): Promise<{ text: string }> {
  try { return { text: await commandText(c, $, args, origin) } } catch (err) { return { text: `Hardware Lock failed: ${messageOf(err)}` } }
}
