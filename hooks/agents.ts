import type { EngineInterface } from 'claude-code'

import type { Ctx } from './state'

// This session's subagents, as the engine lists them: a name for people reading the locks, and whether one still runs.

/** A subagent's label is cut to this length. */
const AGENT_LABEL_MAX = 80
/** The statuses the engine gives an agent whose loop has ended. */
const ENDED = ['completed', 'failed', 'killed']

/**
 * Names a subagent of this session for people reading the locks: its name or task, and its type (80 characters at most).
 * Cached in the Ctx once found. Returns undefined for the main loop ('') or an agent the engine does not list. Never throws.
 */
export async function agentNameOf(c: Ctx, $: EngineInterface, agentId: string): Promise<string | undefined> {
  if (!agentId) return undefined
  const known = c.agentNames.get(agentId)
  if (known) return known
  try {
    const a = (await $.agent.list()).find(x => x.id === agentId)
    const what = a ? (a.name || a.description || '').trim() : ''
    if (!a || (!what && !a.type)) return undefined
    const label = (what ? `${what}${a.type ? ` (${a.type})` : ''}` : a.type).slice(0, AGENT_LABEL_MAX)
    c.agentNames.set(agentId, label)
    return label
  } catch { return undefined }
}

/** Whether a subagent's loop may be running: false only when the engine lists it as ended. Never throws. */
export async function agentRunning($: EngineInterface, agentId: string): Promise<boolean> {
  try {
    const found = (await $.agent.list()).find(a => a.id === agentId)
    // An agent the engine no longer lists is unknown, not ended: the reservation then simply expires if unused.
    return found === undefined || !ENDED.includes(found.status)
  } catch { return true }
}
