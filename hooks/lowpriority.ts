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

/** The command with the statement that lowers its shell in front, or null when nothing may stand before it. Pure. */
export const lowered = (command: string, shell: Shell): string | null =>
  mayPrefix(command, shell) ? `${shell === 'Bash' ? LOWER_POSIX : LOWER_POWERSHELL}${command}` : null

/**
 * The command of an admitted call after the changes nobody asked for: `limited` (its job count bounded while the owner is
 * active; null: none), then its shell lowered where `isLow`. The permission check, a person's prompt and the auto-mode
 * classifier read the changed text, so it runs only where the engine allows both texts by itself: where it would ask,
 * the question is about the command as written, and that is what runs. Rejects when the engine cannot be asked.
 */
export async function runText($: EngineInterface, tool: Shell, input: Readonly<Record<string, unknown>>, command: string, limited: string | null, isLow: boolean): Promise<string> {
  const bounded = limited ?? command
  const changed = (isLow ? lowered(bounded, tool) : null) ?? bounded
  if (changed === command) return command
  const both = await Promise.all([command, changed].map(text => $.tool.check({ tool, input: { ...input, command: text } })))
  return both.every(x => x.decision === 'allow') ? changed : command
}
