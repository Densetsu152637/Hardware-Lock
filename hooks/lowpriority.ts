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

/** The command with the statement that lowers its shell in front, or null when nothing may stand before it. Pure. */
export const lowered = (command: string, shell: Shell): string | null =>
  shell === 'Bash' ? `${LOWER_POSIX}${command}` : MUST_BE_FIRST.test(command) ? null : `${LOWER_POWERSHELL}${command}`

/** The command an admitted call runs. */
export type RunText = { ok: true; text: string } | { ok: false }

/**
 * The command of an admitted call after the changes nobody asked for: `limited` (its job count bounded while the owner is
 * active; null: none), then its shell lowered where `isLow`. The permission check reads the changed text, so each change
 * is made only where the engine decides the same with and without it: an allow rule for the command alone goes on
 * working, and that run goes without the change. Rejects when the engine cannot be asked.
 */
export async function runText($: EngineInterface, tool: Shell, input: Readonly<Record<string, unknown>>, command: string, limited: string | null, isLow: boolean): Promise<RunText> {
  const decide = async (text: string) => (await $.tool.check({ tool, input: { ...input, command: text } })).decision
  if (limited === null && !isLow) return { ok: true, text: command }
  const decision = await decide(command)
  const bounded = limited !== null && (await decide(limited)) === decision ? limited : command
  const low = isLow ? lowered(bounded, tool) : null
  return { ok: true, text: low !== null && (await decide(low)) === decision ? low : bounded }
}
