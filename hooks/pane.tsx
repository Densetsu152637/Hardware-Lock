import { atom, read, update } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import type { LockView, PaneHolder, PaneOwner, PaneRow, PaneWaiter } from '../types'

// The locks pane: every resource lock on the machine, who holds it (session and subagent) and who waits for it.
// register.ts reads the locks (every few seconds while the pane is open, and right after this session takes or frees
// one) and hands the reading to showLocks; this file only draws it.

export const PANE = 'hardware-locks'
export const PANE_TITLE = 'Hardware locks'

const EMPTY: LockView = { at: 0, rows: [], legacy: '', error: '' }
// Change the tag when LockView's fields change: it declines what an earlier version stored.
const view = atom({ plugin: 'hardware-lock', key: 'view' } as const, EMPTY, { shape: 'view-1' })

/** Shows a new reading of the locks in the pane. */
export async function showLocks($: EngineInterface, next: LockView): Promise<void> {
  await update($, view, () => next)
}

const mins = (m: number): string => (m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`)
const shortId = (id: string): string => (id.startsWith('(') ? id : id.slice(0, 8))

const ownerText = (o: PaneOwner): string => {
  const session = o.isThisSession ? 'this session' : `session ${shortId(o.sessionId)}`
  if (!o.agentId) return `${session} · main loop`
  return `${session} · subagent ${o.agentName ? `"${o.agentName}"` : shortId(o.agentId)}`
}

const holderDetail = (o: PaneHolder): string => {
  const parts = [o.reason || o.hardware || 'hardware']
  if (o.mode) parts.push(o.mode)
  if (o.shared) parts.push('shared with subagents')
  parts.push(`held ${mins(o.heldMinutes)}`)
  parts.push(o.endsInMinutes >= 0 ? `ends in ~${mins(o.endsInMinutes)}` : `${mins(-o.endsInMinutes)} past expected end`)
  return parts.join(' · ')
}

const clock = (ms: number): string => {
  const d = new Date(ms)
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':')
}

export function registerPane(on: On): void {
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const v = await read($, view)
    const held = v.rows.filter(r => r.holder)
    const free = v.rows.filter(r => !r.holder)
    const waiting = (r: PaneRow) => r.waiters.map((w: PaneWaiter, i: number) => (
      <Text dimColor>{`   ${i + 1}. waiting ${mins(w.waitingMinutes)}: ${ownerText(w)}${w.reason ? ` · ${w.reason}` : ''}`}</Text>
    ))
    return (
      <Box flexDirection="column">
        {v.at === 0 && <Text dimColor>Reading the locks…</Text>}
        {v.error !== '' && <Text color="red">{`Could not read the locks: ${v.error}`}</Text>}
        {v.legacy !== '' && <Text color="yellow">{`0.1.x lock (stands for every resource): ${v.legacy}`}</Text>}
        {v.at > 0 && held.length === 0 && <Text color="green">No locks held.</Text>}
        {held.map(r => {
          const holder = r.holder as PaneHolder
          return (
            <Box flexDirection="column">
              <Text>
                <Text bold color={holder.isThisSession ? 'cyan' : 'yellow'}>{`🔒 ${r.id}`}</Text>
                {r.label !== r.id ? <Text dimColor>{` ${r.label}`}</Text> : null}
              </Text>
              <Text>{`   ${ownerText(holder)}`}</Text>
              <Text dimColor>{`   ${holderDetail(holder)}`}</Text>
              {waiting(r)}
            </Box>
          )
        })}
        {free.filter(r => r.waiters.length > 0 || r.isStale).map(r => (
          <Box flexDirection="column">
            <Text>{`○ ${r.id}${r.isStale ? ' (stale holder, will be taken over)' : ''}`}</Text>
            {waiting(r)}
          </Box>
        ))}
        {free.length > 0 && <Text dimColor>{`Free: ${free.map(r => r.id).join(', ')}`}</Text>}
        {v.at > 0 && <Text dimColor>{`Updated ${clock(v.at)}`}</Text>}
      </Box>
    )
  })
}
