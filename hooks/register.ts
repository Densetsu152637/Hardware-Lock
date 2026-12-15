import type { Register } from 'claude-code'

import { PANE, registerPane } from './pane'
import { onCommand } from './command'
import { onToolCall } from './guard'
import { applyOptions, onClose, onPress, onSessionEnd, onSessionStart, onTurnComplete, onTurnStart, resetCtx } from './lifecycle'
import { COMMAND, PLUGIN, newCtx } from './state'

// Hardware Lock's hook wiring: hooks.json loads this module alone; every hook delegates to the module that owns it.
// state.ts describes the design; the README lists the modules.

/** The one Ctx of this module, reset in place at every register (never replaced: in-flight work compares its generation). */
const c = newCtx()

export const register: Register = (on, options) => {
  resetCtx(c)
  registerPane(on)
  applyOptions(c, options)
  on('session.start', ($, e, next) => onSessionStart(c, $, e, next))
  on('session.end', ($, e, next) => onSessionEnd(c, $, e, next))
  on('ui.press', { plugin: PLUGIN, requestId: PANE }, ($, e, next) => onPress(c, $, e, next))
  on('ui.close', (_$, e, next) => onClose(c, e, next))
  on('turn.start', (_$, e, next) => onTurnStart(c, e, next))
  on('turn.complete', ($, e, next) => onTurnComplete(c, $, e, next))
  on('command.run', { command: COMMAND }, ($, e) => onCommand(c, $, e.args, e.origin.kind))
  on('tool.call', ($, e, next) => onToolCall(c, $, e, next))
}
