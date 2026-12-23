import type { EngineInterface } from 'claude-code'

import { reopenWidget, setBusy, syncBusy } from './busylive'
import type { BusyChange } from './busylive'
import { MAX_BUSY_CORES, busyFor, isCoreLimit } from './ownerbusy'
import type { BusyRead } from './ownerbusy'
import { TYPED_ORIGINS } from './state'
import type { Ctx } from './state'

// `/hwlock busy [on|off|status|widget]`: the owner's switch "I'm using the PC" from the prompt.

const USAGE = 'Use /hwlock busy on, off, status or widget; on takes cores=N (1 or more) and gpu=block or gpu=allow.'

/** The options after `on`, or the word that is none. */
const optionsOf = (words: readonly string[]): { ok: true; change: Omit<BusyChange, 'on'> } | { ok: false; error: string } => {
  let change: Omit<BusyChange, 'on'> = {}
  for (const word of words) {
    const [name = '', value = ''] = word.toLowerCase().split('=')
    const cores = Number(value)
    if (name === 'cores' && isCoreLimit(cores)) change = { ...change, cores }
    else if (name === 'gpu' && (value === 'block' || value === 'allow')) change = { ...change, gpuBlocked: value === 'block' }
    else return { ok: false, error: name === 'cores' ? `cores takes a whole number from 1 to ${MAX_BUSY_CORES}, not "${value}".` : name === 'gpu' ? `gpu takes block or allow, not "${value}".` : `"${word}" is not an option.` }
  }
  return { ok: true, change }
}

/** What the switch is now, for the person: its state, how long, its limits, and what does not hold in this session. */
const report = (c: Ctx, got: BusyRead, now: number): string => {
  const { sw } = got
  const limits = `one heavy job at a time, sized to at most ${sw.cores} core${sw.cores === 1 ? '' : 's'}; graphics card leases ${sw.gpuBlocked ? 'refused' : 'allowed'}`
  return [
    sw.on
      ? `"I'm using the PC" is on (for ${busyFor(sw, now)}), for every session on this machine: ${limits}. Jobs that were running go on; a refused job is queued. /hwlock busy off ends it.`
      : `"I'm using the PC" is off: heavy jobs share the machine as usual. /hwlock busy on turns it on (then: ${limits}).`,
    ...(got.damaged ? ['The saved switch is damaged and counts as off; on or off writes it anew.'] : []),
    ...(c.cfg.lockModel === 'leases' ? [] : ['It is not enforced in this session: its lockModel is mutex, which has no amounts to limit. Sessions in lease mode obey it.']),
  ].join('\n')
}

/**
 * Answers `/hwlock busy <words>`: status (the default) reads the switch; on and off turn it for the whole machine and
 * widget brings its widget back, each only from a prompt the person typed. Throws when the switch cannot be saved.
 */
export async function busyVerb(c: Ctx, $: EngineInterface, words: readonly string[], origin: string): Promise<string> {
  const [verb = 'status', ...rest] = words.map(w => w.trim()).filter(Boolean)
  const word = verb.toLowerCase()
  if (word === 'status') return report(c, await syncBusy(c, $), await $.clock.now())
  if (word !== 'on' && word !== 'off' && word !== 'widget') return `"${verb}" is not a /hwlock busy command. ${USAGE}`
  if (!TYPED_ORIGINS.has(origin)) return `/hwlock busy ${word} is for the person at the keyboard: it was refused because it did not come from a typed prompt.`
  if (word === 'widget') return reopenWidget(c, $)
  const options = word === 'on' ? optionsOf(rest) : { ok: true as const, change: {} }
  if (!options.ok) return `${options.error} ${USAGE}`
  await setBusy(c, $, { on: word === 'on', ...options.change })
  return report(c, await syncBusy(c, $), await $.clock.now())
}
