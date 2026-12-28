// The job counts a command line gives by variable: in front of the command that reads them, or exported before it. A count
// read here lowers what is booked, so only one that is certainly in force is given; else the tool's own default stands. Pure.

/** The variables whose counts are read; stripProse keeps a quoted value of one of them. */
export const COUNT_VARIABLES = '(?:CARGO_BUILD_JOBS|RUST_TEST_THREADS|CMAKE_BUILD_PARALLEL_LEVEL|MAKEFLAGS|GOMAXPROCS|DENO_JOBS)'

const SETS = new RegExp(String.raw`(?<![\w-])(\$env:)?(${COUNT_VARIABLES})[ \t]*=[ \t]*["']?(-{0,2}\w[\w=-]*)?(?:(["']?(?=[\s;&|]|$))|)`, 'gi')
/** What may keep a setting before the command from being made, or from lasting: a block, a subshell, a branch, a loop. */
const NESTED = /[(){}]|(?<![\w-])(?:if|then|else|elif|do|case|function)(?![\w-])/

/** Where the simple command around position `at` starts. */
const startOf = (text: string, at: number): number => {
  for (let i = at - 1; i >= 0; i--) if (';&|\n('.includes(text[i] as string)) return i + 1
  return 0
}

/** Whether a setting exported in the simple command that starts at `start` is sure to be made and to last until the end of `before`. */
const isLasting = (before: string, start: number): boolean => {
  const rest = before.slice(start)
  // A line that ends in `&&`, `||` or `|` goes on in the next one.
  if (NESTED.test(before) || /[&|][ \t]*\n$/.test(before.slice(0, start)) || !/^[^;&|\n]*(?:;|\n|&&)/.test(rest)) return false
  // Behind `&&` it is made only when what comes before succeeds, and then only what hangs on it by `&&` too is sure of it.
  return /(?:^|;|\n)$/.test(before.slice(0, start)) || (before.slice(0, start).endsWith('&&') && !/[;|\n]|(?<!&)&(?!&)/.test(rest))
}

/** How often a text names a variable. */
const mentionsOf = (text: string, name: string): number => text.match(new RegExp(String.raw`(?<!\w)${name}(?!\w)`, 'gi'))?.length ?? 0

/** Whether the simple command of a text starts with an `env` that takes variables away (`-i`, `-u`). */
export const CLEARS_ENV = /(?<![\w-])env\s+-/

/**
 * The counts in force for the command at `at` of `text` (`command` with its prose removed), as `NAME=value` words. A variable set in front of
 * another command, or without `export`, does not reach this one; one named twice, computed, or set where it may not be
 * made is not read, nor an exported one that `command` also names in quotes (`unset "NAME"`). MAKEFLAGS that cannot be read stand for every core, since make by itself runs one job.
 */
export const countsBefore = (text: string, at: number, command = text): string => {
  // A substitution's own commands start none of the line's.
  const before = text.slice(0, at).replace(/\$\([^()]*\)/g, m => '$'.padEnd(m.length, '_'))
  const own = startOf(before, before.length)
  if (CLEARS_ENV.test(before.slice(own))) return ''
  const found = new Map<string, string>()
  for (const m of before.matchAll(SETS)) {
    const [, powershell, raw = '', value, isWhole] = m
    const name = raw.toUpperCase()
    const start = startOf(before, m.index)
    const isOwn = start === own && powershell === undefined
    if (!isOwn && !(start < own && (powershell !== undefined || /^\s*export\s/.test(before.slice(start, m.index))))) continue
    const isAlone = isOwn ? mentionsOf(before.slice(own), name) === 1 : mentionsOf(before, name) === 1 && mentionsOf(command, name) === mentionsOf(text, name) && isLasting(before, start)
    const isSure = value !== undefined && isWhole !== undefined && isAlone
    if (isSure) found.set(name, value)
    else if (name === 'MAKEFLAGS') found.set(name, '-j')
    else found.delete(name)
  }
  return [...found].map(([name, value]) => `${name}=${value}`).join(' ')
}
