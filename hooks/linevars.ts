// The job counts a command line gives by variable: in front of the command that reads them, or exported before it. Pure.

/** The variables whose counts are read; stripProse keeps a quoted value of one of them. */
export const COUNT_VARIABLES = '(?:CARGO_BUILD_JOBS|RUST_TEST_THREADS|CMAKE_BUILD_PARALLEL_LEVEL|MAKEFLAGS|GOMAXPROCS|DENO_JOBS)'

const SETS = new RegExp(String.raw`(?<![\w-])(\$env:)?(${COUNT_VARIABLES})[ \t]*=[ \t]*["']?(-{0,2}\w[\w=-]*)`, 'gi')

/** Where the simple command around position `at` starts. */
const startOf = (text: string, at: number): number => {
  for (let i = at - 1; i >= 0; i--) if (';&|\n('.includes(text[i] as string)) return i + 1
  return 0
}

/**
 * The counts in force for the command at `at` of `text` (prose removed), as `NAME=value` words, the last setting of a name
 * winning. In front of another command, or set without `export`, a variable does not reach this one; a setting behind
 * `||`, a pipe or `&`, or in a subshell, may not have been made and is not read.
 */
export const countsBefore = (text: string, at: number): string => {
  const before = text.slice(0, at)
  const own = startOf(before, before.length)
  const found = new Map<string, string>()
  for (const m of before.matchAll(SETS)) {
    const [, powershell, name = '', value = ''] = m
    const start = startOf(before, m.index)
    const isExported = powershell !== undefined || /^\s*export\s/.test(before.slice(start, m.index))
    const isCertain = /(?:^|;|\n|&&)$/.test(before.slice(0, start))
    if (start === own ? powershell === undefined : isExported && isCertain) found.set(name.toUpperCase(), value)
  }
  return [...found].map(([name, value]) => `${name}=${value}`).join(' ')
}
