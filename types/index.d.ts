/** Who holds or waits for a lock, as the locks pane shows it. */
export type PaneOwner = {
  sessionId: string
  isThisSession: boolean
  /** The subagent; absent (or '') for a session's main loop. */
  agentId?: string
  /** The subagent's name or task and type, when known. */
  agentName?: string
  /** Where this session's subagent stands (running, idle, completed...); absent when unknown or another session's. */
  agentStatus?: string
  /** A stand-in for a lock whose owner record cannot be read yet: no real session behind it. */
  unreadable?: boolean
}

/** A lock's holder with its timing and what the pane may do with it. */
export type PaneHolder = PaneOwner & {
  hardware: string
  reason: string
  heldMinutes: number
  /** Negative once past its expected end. */
  endsInMinutes: number
  /** How this session holds it (a running command, taken with the tool, reserved); absent for another session's lock. */
  mode?: string
  shared: boolean
  /** This session holds it on purpose (tool, background job or reservation), so the pane may release it. */
  canRelease: boolean
  /** Lease mode: what it holds of the resource, in the row's unit (absent for a 0.3 lock, which holds it whole). */
  amount?: number
}

/** A session or subagent queued for the resources in `resources`, and for how long. */
export type PaneWaiter = PaneOwner & { reason: string; resources: string[]; waitingMinutes: number }

/**
 * One resource in the pane: its holders (none when free; one for a 0.3 lock; every lease in lease mode), whether a lock
 * is stale, its queue, and in lease mode the ledger's use of its capacity and the measured use.
 */
export type PaneRow = {
  id: string; label: string; holders: PaneHolder[]; isStale: boolean; waiters: PaneWaiter[]
  used?: number; counted?: number; capacity?: number; unit?: string
  /** The latest measured use, in `unit`. */
  live?: number
}

/** `legacy` is what holds the 0.1.x single lock, `error` why the locks could not be read; each absent (or '') when there is none. */
export type LockView = { at: number; rows: PaneRow[]; legacy?: string; error?: string }

/**
 * The owner's switch "I'm using the PC" as its pane shows it: on or off, for how many minutes, the core limit, whether
 * graphics card leases are refused, whether its saved record is damaged (it then counts as off), and whether this
 * session enforces it (lease mode does; mutex mode does not).
 */
export type BusyView = { on: boolean; minutes: number; cores: number; gpuBlocked: boolean; damaged: boolean; enforced: boolean }

/** How the pane groups the locks. */
export type PaneMode = 'holder' | 'resource'

declare module 'claude-code' {
  interface PluginState {
    'hardware-lock': { view: Shaped<LockView>; mode: Shaped<PaneMode>; busy: Shaped<BusyView> }
  }
}
