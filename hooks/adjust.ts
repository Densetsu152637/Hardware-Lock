import type { RuleDemand } from './demand'

// adjustJobs (off by default, the user's decision): a cargo, make, ninja or cmake build with no job count is rewritten
// to the count its lease was sized for. The permission prompt sees the rewritten command, so a rewrite can break an allow
// rule; it is never made with unbalanced quotes or several build commands. Pure.

/** The shells whose commands are rewritten. */
export type Shell = 'Bash' | 'PowerShell'

/** The build tool of a class whose count may be chosen. */
const toolOf = (cls: string): 'cargo' | 'make' | 'ninja' | 'cmake' | undefined =>
  cls === 'cargo' ? 'cargo' : cls === 'make' ? 'make' : cls === 'ninja' ? 'ninja' : cls === 'cmake --build' ? 'cmake' : undefined

/** Build commands in a text: more than one means the rewrite would be ambiguous. */
const BUILDS = /(?:^|[;&|(\s])(?:cargo\s+(?:\+\S+\s+)?(?:build|test)|make|ninja|cmake\s+--build|npm\s+run|dotnet\s+(?:build|test)|msbuild|gradlew?|mvnw?)(?![\w-])/g

/** Whether the quotes of a command are balanced (single and double, outside the other kind). */
const balanced = (command: string): boolean => {
  let quote = ''
  for (const ch of command) {
    if (quote) { if (ch === quote) quote = '' } else if (ch === '"' || ch === "'") quote = ch
  }
  return quote === ''
}

/** The one demand adjustJobs may size: exactly one rule matched, adjustable, with no count given. */
export const choosableDemand = (demands: readonly RuleDemand[]): RuleDemand | undefined => {
  if (demands.length !== 1) return undefined
  const d = demands[0]
  return d?.jobs?.adjustable && d.jobs.ask.kind === 'default' && toolOf(d.cls) ? d : undefined
}

/**
 * The command rewritten to run at `k` jobs: cargo gets `CARGO_BUILD_JOBS` set in front (an `export` in Bash, `$env:` in
 * PowerShell), make and ninja `-jK` after the tool word, cmake `--parallel K` after `--build <dir>`. Null when it may not
 * be rewritten: unbalanced quotes, several build commands, or no place found.
 */
export const rewriteJobs = (command: string, demands: readonly RuleDemand[], k: number, shell: Shell): string | null => {
  const d = choosableDemand(demands)
  const tool = d ? toolOf(d.cls) : undefined
  if (!tool || !balanced(command) || [...command.matchAll(BUILDS)].length !== 1 || !Number.isInteger(k) || k < 1) return null
  switch (tool) {
    case 'cargo': return shell === 'PowerShell' ? `$env:CARGO_BUILD_JOBS='${k}'; ${command}` : `export CARGO_BUILD_JOBS=${k}; ${command}`
    case 'make':
    case 'ninja': {
      const re = new RegExp(`((?:^|[;&|(\\s])${tool})(?=\\s|$)`)
      return re.test(command) ? command.replace(re, `$1 -j${k}`) : null
    }
    case 'cmake': {
      const re = /(\bcmake\s+--build\s+\S+)/
      return re.test(command) ? command.replace(re, `$1 --parallel ${k}`) : null
    }
  }
}

/** A command line that says how many test threads it wants, by flag or by variable. */
const NAMES_TEST_THREADS = /--test-threads\b|\bRUST_TEST_THREADS\b/

/**
 * A `cargo test` command with the test threads bounded at `k`, for the owner's switch: `RUST_TEST_THREADS` is set in
 * front when the environment has none (cargo's own job count bounds the build, not the tests it then runs). Null when it
 * is no cargo test, when the command already says how many threads, or when it may not be rewritten (unbalanced quotes,
 * several build commands).
 */
export const limitTestThreads = (command: string, demands: readonly RuleDemand[], k: number, shell: Shell): string | null => {
  const isTest = demands.length === 1 && demands[0]?.cls === 'cargo' && demands[0].jobs?.testThreads === 'cores'
  if (!isTest || NAMES_TEST_THREADS.test(command) || !balanced(command) || [...command.matchAll(BUILDS)].length !== 1 || !Number.isInteger(k) || k < 1) return null
  return shell === 'PowerShell'
    ? `if (-not $env:RUST_TEST_THREADS) { $env:RUST_TEST_THREADS='${k}' }; ${command}`
    : `export RUST_TEST_THREADS="\${RUST_TEST_THREADS:-${k}}"; ${command}`
}
