import type { Register } from 'claude-code'

import { PANE, registerPane } from './pane'
import { noteClose, registerBusy, startBusy, stopBusy } from './busylive'
import { onCommand } from './command'
import { guardShell } from './guard'
import { toolCall } from './tool'
import { applyOptions, onClose, onPress, onSessionEnd, onSessionStart, onTurnComplete, onTurnStart, resetCtx } from './lifecycle'
import { COMMAND, PLUGIN, newCtx } from './state'

// Hardware Lock's hook wiring: hooks.json loads this module alone; every hook delegates to the module that owns it.
// state.ts describes the design; the README lists the modules.

/** The one Ctx of this module, reset in place at every register (never replaced: in-flight work compares its generation). */
const c = newCtx()

/**
 * Wires the mod's hooks. A second call (a reload) stops the old timers and resets the Ctx in place, so lock work begun
 * before it gives back what it takes; then the options are read again (enforce, lockBuilds, resourcePatterns, lockRoot,
 * minFreeRamPercent, minFreeVramMiB, maxCpuPercent).
 */
export const register: Register = (on, options) => {
  resetCtx(c)
  registerPane(on)
  registerBusy(on, c)
  applyOptions(c, options)
  on('session.start', async ($, e, next) => {
    const started = await onSessionStart(c, $, e, next)
    await startBusy(c, $, e.surface)
    return started
  })
  on('session.end', ($, e, next) => {
    stopBusy(c, e.reason)
    return onSessionEnd(c, $, e, next)
  })
  on('ui.press', { plugin: PLUGIN, requestId: PANE }, ($, e, next) => onPress(c, $, e, next))
  on('ui.close', async ($, e, next) => {
    await noteClose(c, $, e)
    return onClose(c, e, next)
  })
  on('turn.start', (_$, e, next) => onTurnStart(c, e, next))
  on('turn.complete', ($, e, next) => onTurnComplete(c, $, e, next))
  on('command.run', { command: COMMAND }, ($, e) => onCommand(c, $, e.args, e.origin.kind))
  // The model's own tool is answered here; every other call goes through the shell guard.
  on('tool.call', ($, e, next) => (String(e.tool) === c.s.toolName ? toolCall(c, $, e, next) : guardShell(c, $, e, next)))
}
