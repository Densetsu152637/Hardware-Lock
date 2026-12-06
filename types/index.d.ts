/** Who holds or waits for a lock, as the locks pane shows it. */
export type PaneOwner = {
  sessionId: string
  isThisSession: boolean
  /** '' for a session's main loop. */
  agentId: string
  /** The subagent's name or task and type, when known. */
  agentName: string
}

export type PaneHolder = PaneOwner & {
  hardware: string
  reason: string
  heldMinutes: number
  /** Negative once past its expected end. */
  endsInMinutes: number
  /** How this session holds it (a running command, taken with the tool, reserved), or '' for another session's lock. */
  mode: string
  shared: boolean
}

export type PaneWaiter = PaneOwner & { reason: string; resources: string[]; waitingMinutes: number }

export type PaneRow = { id: string; label: string; holder: PaneHolder | null; isStale: boolean; waiters: PaneWaiter[] }

export type LockView = { at: number; rows: PaneRow[]; legacy: string; error: string }

declare module 'claude-code' {
  interface PluginState {
    'hardware-lock': { view: Shaped<LockView> }
  }
}
