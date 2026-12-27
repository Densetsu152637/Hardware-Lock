import type { EngineInterface } from 'claude-code'

import type { Shell } from './adjust'

// Every command the lock admits runs below normal priority: a statement in front lowers the shell itself, and what the
// shell starts inherits it. The command's own text follows unchanged, so its quoting, output and exit code stay.

/** Bash and zsh: renice, else perl (Git for Windows has no renice; its perl sets the Windows priority class). Never raises, prints nothing, leaves `$?` 0. */
const LOWER_POSIX = '{ renice -n 10 -p $$ || perl -e \'setpriority(0,$ARGV[0],10) if getpriority(0,$ARGV[0])<10\' $$; } >/dev/null 2>&1 || :; '
/** PowerShell: its own process from Normal to BelowNormal, leaving no variable behind. */
const LOWER_POWERSHELL = 'try { Get-Process -Id $PID | Where-Object { $_.PriorityClass -eq \'Normal\' } | ForEach-Object { $_.PriorityClass = \'BelowNormal\' } } catch { }; '

/** PowerShell text that must stay first in its script: `using`, `param` with its attributes, and named blocks, after any comments. */
const MUST_BE_FIRST = /^\s*(?:(?:#[^\n]*\n|<#[\s\S]*?#>)\s*)*(?:using\s|param\s*\(|\[(?:CmdletBinding|OutputType|Diagnostics\.)|(?:begin|process|end|clean|dynamicparam)\s*\{)/i

/** Whether a statement may stand in front of the command. Pure. */
export const mayPrefix = (command: string, shell: Shell): boolean => shell === 'Bash' || !MUST_BE_FIRST.test(command)

/** The `lowPriority` option: off; on (only where the engine allows the lowered text by itself); always (also where it would ask: the question is then about the lowered text). */
export type LowPriority = 'off' | 'on' | 'always'

/** The command with the statement that lowers its shell in front, or null when nothing may stand before it. Pure. */
export const lowered = (command: string, shell: Shell): string | null =>
  mayPrefix(command, shell) ? `${shell === 'Bash' ? LOWER_POSIX : LOWER_POWERSHELL}${command}` : null

/** What an admitted command runs as: its text, which of the two changes that has, and why one is missing. */
export type RunText = { text: string; lowered: boolean; bounded: boolean; why: string }

/** Why a changed text was not taken, by the engine's answers to it and to the command as written. */
const whyNot = (written: string, changed: string | undefined): string =>
  changed === 'deny' ? 'its longer text is denied' : written === 'allow' ? 'your permission rules allow it, but not the longer text' : 'you are asked about the command as written'

/**
 * The command of an admitted call after the changes nobody asked for: `limited` (its job count bounded while the owner is
 * active; null: none), and its shell lowered unless `low` is off; the bounded text alone where the lowered one may not
 * run. A changed text is taken only where the engine answers it as it answers the command as written, so no question is
 * lost or added: both allowed, or both asked, and then the question is about the changed text. `low` on takes no asked
 * text that lowers; the job limit does not depend on `low`. Rejects when the engine cannot be asked.
 */
export async function runText($: EngineInterface, tool: Shell, input: Readonly<Record<string, unknown>>, command: string, limited: string | null, low: LowPriority): Promise<RunText> {
  const bounded = limited !== null
  const shellLowered = low !== 'off' ? lowered(limited ?? command, tool) : null
  const texts = [...(shellLowered !== null ? [{ text: shellLowered, lowered: true, bounded }] : []), ...(bounded ? [{ text: limited, lowered: false, bounded }] : [])]
  const written = { text: command, lowered: false, bounded: false, why: 'its text must stay first in the script' }
  if (texts.length === 0) return written
  const [asWritten = '', ...answers] = (await Promise.all([command, ...texts.map(t => t.text)].map(text => $.tool.check({ tool, input: { ...input, command: text } })))).map(x => x.decision)
  const why = whyNot(asWritten, answers[0])
  const taken = texts.find((t, i) => answers[i] === asWritten && (asWritten === 'allow' || (asWritten === 'ask' && (low === 'always' || !t.lowered))))
  return taken ? { ...taken, why } : { ...written, why }
}
