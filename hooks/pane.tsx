import { atom, read, update } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import { UNREADABLE_SESSION } from './records'
import type { LockView, PaneHolder, PaneMode, PaneOwner, PaneRow, PaneWaiter } from '../types'

// The locks pane: every resource lock on the machine, who holds it (session and subagent) and who waits for it.
// panelive.ts reads the locks (every few seconds while the pane is open, and right after this session takes or frees
// one) and hands the reading to showLocks; lifecycle.ts answers the pane's Release and Refresh buttons (`ui.press`).
// This file draws the reading and keeps the grouping the person picked.

/** The pane's id, as the engine and the `ui.*` hooks know it. */
export const PANE = 'hardware-locks'
/** The pane's title. */
export const PANE_TITLE = 'Hardware locks'
/** The key of the Refresh button, which the `ui.press` hook answers. */
export const REFRESH_KEY = 'refresh'
/** The prefix of a Release button's key; the rest is `<agentId>|<resource>` (see releaseKey). */
export const RELEASE_PREFIX = 'release|'
/** The key of the Release button of `resource` held by `agentId` (none or '' for the main loop). */
export const releaseKey = (agentId: string | undefined, resource: string): string => `${RELEASE_PREFIX}${agentId ?? ''}|${resource}`

const EMPTY: LockView = { at: 0, rows: [] }
// Change a tag when its value's fields change: it declines what an earlier version stored.
const view = atom({ plugin: 'hardware-lock', key: 'view' } as const, EMPTY, { shape: 'view-2' })
const mode = atom({ plugin: 'hardware-lock', key: 'mode' } as const, 'holder' as PaneMode, { shape: 'mode-1' })

/** Shows a new reading of the locks in the pane: stores it, and the pane redraws. Rejects when the store's update does. */
export async function showLocks($: EngineInterface, next: LockView): Promise<void> {
  await update($, view, () => next)
}

// ---- words ----------------------------------------------------------------------------------------------------------

const mins = (m: number): string => (m < 1 ? '<1m' : m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`)
const shortId = (id: string): string => id.slice(0, 8)
/** The stand-in for an unreadable lock record: flagged, or (from a producer that does not flag it yet) its known id. */
const isUnreadable = (o: PaneOwner): boolean => o.unreadable === true || o.sessionId === UNREADABLE_SESSION
const sessionText = (o: PaneOwner): string => (o.isThisSession ? 'This session' : isUnreadable(o) ? 'Unknown session' : `Session ${shortId(o.sessionId)}`)
const agentText = (o: PaneOwner): string => (o.agentId ? o.agentName || `agent ${shortId(o.agentId)}` : 'main loop')
const ownerKey = (o: PaneOwner): string => `${o.sessionId}|${o.agentId ?? ''}`

const clock = (ms: number): string => {
  const d = new Date(ms)
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':')
}

const assertNever = (x: never): never => { throw new Error(`unhandled pane mode: ${String(x)}`) }

const isOverdue = (lk: PaneHolder): boolean => lk.endsInMinutes < 0
const timeText = (lk: PaneHolder): string => (isOverdue(lk) ? `${mins(-lk.endsInMinutes)} over` : `${mins(lk.endsInMinutes)} left`)
const timeShare = (lk: PaneHolder): number => {
  const total = lk.heldMinutes + Math.max(lk.endsInMinutes, 0)
  return total <= 0 ? 1 : Math.min(lk.heldMinutes / total, 1)
}
const statusColor = (s: string): string => (s === 'running' ? 'green' : s === 'idle' ? 'yellow' : 'red')
const what = (lk: PaneHolder, unit = ''): string => `${lk.amount !== undefined ? `${lk.amount} ${unit} · ` : ''}${lk.reason || lk.hardware || 'hardware'}`
const tags = (lk: PaneHolder): string => [lk.mode, lk.shared ? 'shared with subagents' : ''].filter(Boolean).join(' · ')

// ---- drawing --------------------------------------------------------------------------------------------------------

/** Below this many columns the pane shows time as text instead of bars. */
const NARROW_COLUMNS = 48
/** A minimized desktop widget lists this many held locks under its summary. */
const WIDGET_ROWS = 4

/** The element table the pane draws with, and whether the pane is too narrow for time bars. */
type Draw = { k: ReturnType<EngineInterface['ui']['resolve']>; isNarrow: boolean }

/** A held resource with its holder. */
type HeldRow = { row: PaneRow; holder: PaneHolder }

const summaryLine = ({ k }: Draw, held: HeldRow[], free: PaneRow[], rows: PaneRow[]) => {
  const { Text } = k
  const waiterCount = new Set(rows.flatMap(r => r.waiters.map(ownerKey))).size
  const mineCount = held.filter(hr => hr.holder.isThisSession).length
  return (
    <Text wrap="truncate-end">
      <Text bold color={held.length ? 'yellow' : 'green'}>{held.length ? `🔒 ${held.length} held` : '✓ All free'}</Text>
      {mineCount > 0 ? <Text color="cyan">{` (${mineCount} yours)`}</Text> : null}
      {waiterCount > 0 ? <Text color="magenta">{` · ⏳ ${waiterCount} waiting`}</Text> : null}
      {held.length > 0 ? <Text dimColor>{` · ${free.length} free`}</Text> : null}
    </Text>
  )
}

const ownerLine = ({ k }: Draw, o: PaneOwner) => {
  const { Text } = k
  return (
    <Text wrap="truncate-end">
      <Text bold color={o.isThisSession ? 'cyan' : 'yellow'}>{sessionText(o)}</Text>
      <Text dimColor>{' › '}</Text>
      <Text bold={Boolean(o.agentId)}>{agentText(o)}</Text>
      {o.agentStatus ? <Text color={statusColor(o.agentStatus)}>{` ● ${o.agentStatus}`}</Text> : null}
    </Text>
  )
}

/** A lease-mode row's use for people: granted of capacity, what of it counts where that is less, and the measured use. */
const useOf = (r: PaneRow): string =>
  r.capacity === undefined ? '' : `  ${r.used ?? 0}/${r.capacity} ${r.unit ?? ''}${r.counted !== undefined && r.counted < (r.used ?? 0) ? ` · ${r.counted} counted` : ''}${r.live !== undefined ? ` · measured ${Math.round(r.live)}` : ''}`

const resourceLine = ({ k }: Draw, r: PaneRow) => {
  const { Text } = k
  return (
    <Text wrap="truncate-end">
      <Text bold>{`🔒 ${r.id}`}</Text>
      {r.label !== r.id ? <Text dimColor>{`  ${r.label}`}</Text> : null}
      {useOf(r) ? <Text color="cyan">{useOf(r)}</Text> : null}
    </Text>
  )
}

const timeBar = ({ k, isNarrow }: Draw, lk: PaneHolder, label: string) => {
  const { Text, Progress } = k
  return isNarrow
    ? <Text key="time" color={isOverdue(lk) ? 'red' : undefined} dimColor={!isOverdue(lk)}>{`held ${mins(lk.heldMinutes)} · ${timeText(lk)}`}</Text>
    : <Progress key="time" label={label} value={timeShare(lk)} valueText={`${mins(lk.heldMinutes)} held · ${timeText(lk)}`} color={isOverdue(lk) ? 'red' : 'cyan'} />
}

const waitersOf = ({ k }: Draw, ws: PaneWaiter[]) => {
  const { Text } = k
  return ws.map((w, i) => (
    <Text key={ownerKey(w)} wrap="truncate-end">
      <Text color="magenta">{`  ⏳ ${i + 1}. `}</Text>
      <Text>{`${sessionText(w)} › ${agentText(w)}`}</Text>
      <Text dimColor>{` · ${mins(w.waitingMinutes)}${w.reason ? ` · ${w.reason}` : ''}`}</Text>
    </Text>
  ))
}

const releaseButton = ({ k }: Draw, lk: PaneHolder, resource: string) => {
  const { Button } = k
  return lk.canRelease
    ? <Button key={releaseKey(lk.agentId, resource)} label={`Release ${resource}`} onPress={() => undefined} />
    : null
}

const lockDetail = (d: Draw, r: PaneRow, lk: PaneHolder) => {
  const { Text } = d.k
  return [
    <Text key="what" wrap="truncate-end">{what(lk, r.unit)}</Text>,
    timeBar(d, lk, 'time'),
    tags(lk) ? <Text key="tags" dimColor wrap="truncate-end">{tags(lk)}</Text> : null,
    ...waitersOf(d, r.waiters),
    releaseButton(d, lk, r.id),
  ]
}

/** One card per owner: what it holds, for what, and for how long. */
const byHolder = (d: Draw, held: HeldRow[]) => {
  const { Box } = d.k
  // Grouped by owner, each group in the order its rows came; the first row's holder stands for the owner.
  const groups = held.reduce((acc, hr) => {
    const key = ownerKey(hr.holder)
    const g = acc.get(key)
    return new Map(acc).set(key, g ? { ...g, rows: [...g.rows, hr] } : { owner: hr.holder, rows: [hr] })
  }, new Map<string, { owner: PaneHolder; rows: HeldRow[] }>())
  const ordered = [...groups.values()].sort((a, b) =>
    Number(b.owner.isThisSession) - Number(a.owner.isThisSession) || a.owner.sessionId.localeCompare(b.owner.sessionId) || (a.owner.agentId ?? '').localeCompare(b.owner.agentId ?? ''))
  return ordered.map(g => (
    <Box key={ownerKey(g.owner)} flexDirection="column" borderStyle="round" borderColor={g.owner.isThisSession ? 'cyan' : 'yellow'} paddingX={1}>
      {ownerLine(d, g.owner)}
      {g.rows.map(hr => (
        <Box key={`${hr.row.id}|${ownerKey(hr.holder)}`} flexDirection="column" marginTop={1}>
          {resourceLine(d, hr.row)}
          {lockDetail(d, hr.row, hr.holder)}
        </Box>
      ))}
    </Box>
  ))
}

/** One card per resource: its holder and its queue. */
const byResource = (d: Draw, held: HeldRow[]) => {
  const { Box } = d.k
  return held.map(({ row: r, holder: lk }) => {
    return (
      <Box key={`${r.id}|${ownerKey(lk)}`} flexDirection="column" borderStyle="round" borderColor={isOverdue(lk) ? 'red' : lk.isThisSession ? 'cyan' : 'yellow'} paddingX={1}>
        {resourceLine(d, r)}
        {ownerLine(d, lk)}
        {lockDetail(d, r, lk)}
      </Box>
    )
  })
}

/** Every grouping has its drawing: a new PaneMode fails to compile here until it is handled. */
const groupsOf = (d: Draw, m: PaneMode, held: HeldRow[]) => {
  switch (m) {
    case 'holder': return byHolder(d, held)
    case 'resource': return byResource(d, held)
    default: return assertNever(m)
  }
}

/** Free resources someone still waits for (being handed over) or with a stale holder about to be taken over. */
const pendingRows = (d: Draw, free: PaneRow[]) => {
  const { Box, Text } = d.k
  return free.filter(r => r.waiters.length > 0 || r.isStale).map(r => (
    <Box key={r.id} flexDirection="column">
      <Text>
        <Text bold>{`○ ${r.id}`}</Text>
        <Text dimColor>{r.isStale ? '  stale holder, will be taken over' : '  free, being handed to the first waiter'}</Text>
      </Text>
      {waitersOf(d, r.waiters)}
    </Box>
  ))
}

/**
 * Hooks the pane's drawing (`ui.render` of the Pane component with this pane's id): the summary, the grouping buttons,
 * the cards of the grouping picked, and the free resources; a minimized desktop widget gets the summary alone. The
 * grouping buttons store the person's choice; Refresh and Release are answered by the `ui.press` hook.
 */
export function registerPane(on: On): void {
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const k = $.ui.resolve(e)
    const { Box, Text, Button } = k
    const v = await read($, view)
    const grouping = await read($, mode)
    const d: Draw = { k, isNarrow: e.props.bodyColumns < NARROW_COLUMNS }
    const held = v.rows.flatMap((row): HeldRow[] => row.holders.map(holder => ({ row, holder })))
    const free = v.rows.filter(r => r.holders.length === 0)
    const summary = summaryLine(d, held, free, v.rows)

    // A minimized pane on the desktop app: one glance, no controls.
    if (e.props.placement === 'widget') {
      return (
        <Box flexDirection="column">
          {summary}
          {held.slice(0, WIDGET_ROWS).map(hr => <Text key={`${hr.row.id}|${ownerKey(hr.holder)}`} dimColor wrap="truncate-end">{`${hr.row.id} · ${agentText(hr.holder)}`}</Text>)}
        </Box>
      )
    }

    const toggle = (m: PaneMode) => (grouping === m ? { variant: 'primary' as const } : { plain: true as const })
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          {summary}
          <Box flexDirection="row" gap={1} flexWrap="wrap">
            <Button key="mode:holder" {...toggle('holder')} hotkey="h" label="By holder" onPress={() => update($, mode, () => 'holder' as PaneMode)} />
            <Button key="mode:resource" {...toggle('resource')} hotkey="r" label="By resource" onPress={() => update($, mode, () => 'resource' as PaneMode)} />
            <Button key={REFRESH_KEY} plain hotkey="u" label="Refresh" onPress={() => undefined} />
          </Box>
        </Box>

        {v.at === 0 && !v.error && <Text dimColor>Reading the locks…</Text>}
        {v.error ? <Text color="red">{`⚠ Could not read the locks: ${v.error}`}</Text> : null}
        {v.legacy ? <Text color="yellow">{`⚠ A 0.1.x session holds the old single lock (it stands for every resource): ${v.legacy}`}</Text> : null}
        {v.at > 0 && held.length === 0 && !v.error && <Text dimColor>No session holds any hardware. Heavy commands take their locks as they run.</Text>}

        {groupsOf(d, grouping, held)}

        {pendingRows(d, free)}

        {free.length > 0 && (
          <Text>
            <Text color="green">{'Free  '}</Text>
            <Text dimColor>{free.map(r => r.id).join('  ')}</Text>
          </Text>
        )}
        {v.at > 0 && <Text dimColor>{`Updated ${clock(v.at)} · every 5s`}</Text>}
      </Box>
    )
  })
}
