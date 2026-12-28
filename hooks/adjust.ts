import { isCargoClass } from './demand'
import { CLEARS_ENV } from './linevars'
import type { RuleDemand } from './demand'

// adjustJobs (off by default, the user's decision): a cargo, make, ninja or cmake build with no job count is rewritten
// to the count its lease was sized for. The permission prompt sees the rewritten command, so a rewrite can break an allow
// rule; it is never made with unbalanced quotes or several build commands. Pure.

/** The shells whose commands are rewritten. */
export type Shell = 'Bash' | 'PowerShell'

/** The build tool of a class whose count may be chosen. */
const toolOf = (cls: string): 'cargo' | 'make' | 'ninja' | 'cmake' | undefined =>
  isCargoClass(cls) ? 'cargo' : cls === 'make' ? 'make' : cls === 'ninja' ? 'ninja' : cls === 'cmake --build' ? 'cmake' : undefined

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

/** Sets RUST_TEST_THREADS to `k` when the environment has none. */
const threadsPrefix = (k: number, shell: Shell): string => shell === 'PowerShell'
  ? `if (-not $env:RUST_TEST_THREADS) { $env:RUST_TEST_THREADS='${k}' }; `
  : `export RUST_TEST_THREADS="\${RUST_TEST_THREADS:-${k}}"; `

/**
 * A `cargo test` command with the test threads bounded at `k`, for the owner's switch: `RUST_TEST_THREADS` is set in
 * front when the environment has none (cargo's own job count bounds the build, not the tests it then runs). Null when it
 * is no cargo test, when the command already says how many threads, or when it may not be rewritten (unbalanced quotes,
 * several build commands).
 */
export const limitTestThreads = (command: string, demands: readonly RuleDemand[], k: number, shell: Shell): string | null => {
  const isTest = demands.length === 1 && demands[0]?.jobs?.testThreads === 'cores'
  if (!isTest || NAMES_TEST_THREADS.test(command) || !balanced(command) || [...command.matchAll(BUILDS)].length !== 1 || !Number.isInteger(k) || k < 1) return null
  return `${threadsPrefix(k, shell)}${command}`
}

/** Job and test thread counts that Cargo already has from the environment or its configuration. */
export type KnownCounts = { jobs?: number; threads?: number }

/** A command held to the cores the owner's reserve leaves: its text (null: it stays there by itself), and what it demands so and as written. */
export type Bounded = { text: string | null; demands: RuleDemand[]; asWritten: RuleDemand[] }

/** Caps CARGO_BUILD_JOBS at `k`: one from 1 to `k` that the shell already has stays. */
const jobsPrefix = (k: number, shell: Shell): string => shell === 'PowerShell'
  ? `if (-not ($env:CARGO_BUILD_JOBS -match '^[1-9]\\d{0,3}$' -and [int]$env:CARGO_BUILD_JOBS -le ${k})) { $env:CARGO_BUILD_JOBS='${k}' }; `
  : `[ "\${CARGO_BUILD_JOBS:-0}" -ge 1 ] 2>/dev/null && [ "$CARGO_BUILD_JOBS" -le ${k} ] || export CARGO_BUILD_JOBS=${k}; `

/** A count anywhere in a line, or a configuration given on it: the limit would not reach that build. */
const NAMES_COUNT = /(?:^|\s)(?:-[hqrvV]*j|--jobs|--config)|\bCARGO_BUILD_JOBS\b/
const RUNS_TESTS = /\bcargo\s+(?:\+\S+\s+)?(?:t|test)(?![\w-])/

/** Whether every heavy part of a command is a Cargo build or test without a job count. */
export const isPlainCargo = (demands: readonly RuleDemand[]): boolean =>
  demands.length > 0 && demands.every(d => isCargoClass(d.cls) && d.jobs?.ask.kind === 'default')

/** Cargo demands with `jobs`, and `threads` for those that run tests, in place of the defaults, where given. */
const withCounts = (demands: readonly RuleDemand[], jobs: number | undefined, threads: number | undefined): RuleDemand[] =>
  demands.map(d => (d.jobs ? { ...d, jobs: { ...d.jobs, ...(jobs !== undefined ? { ask: { kind: 'given', j: jobs } } : {}), ...(threads !== undefined && d.jobs.testThreads !== undefined ? { testThreads: threads } : {}) } } : d))

/**
 * A line of Cargo builds and tests without a count, held to `k` jobs and test threads by variables in front, which every
 * cargo of the line inherits. Only ever lowers: a count `known` at or below `k` stays. Null when it may not be changed.
 */
export const boundCargo = (command: string, demands: readonly RuleDemand[], k: number, shell: Shell, known: KnownCounts): Bounded | null => {
  if (!isPlainCargo(demands) || !balanced(command) || NAMES_COUNT.test(command)) return null
  const isTest = RUNS_TESTS.test(command)
  if (isTest && NAMES_TEST_THREADS.test(command)) return null
  const lowersJobs = known.jobs === undefined || known.jobs > k
  const text = `${isTest && known.threads === undefined ? threadsPrefix(k, shell) : ''}${lowersJobs ? jobsPrefix(k, shell) : ''}${command}`
  return {
    text: text === command ? null : text,
    demands: withCounts(demands, lowersJobs ? k : known.jobs, isTest ? known.threads ?? k : undefined),
    asWritten: withCounts(demands, known.jobs, isTest ? known.threads : undefined),
  }
}

/** The demands of a command left as written, its Cargo ones with the counts `known` outside the line, unless the line itself says anything of that count or clears the environment. */
export const withKnown = (command: string, demands: readonly RuleDemand[], known: KnownCounts): RuleDemand[] => {
  if (CLEARS_ENV.test(command)) return [...demands]
  const jobs = NAMES_COUNT.test(command) ? undefined : known.jobs
  const threads = NAMES_TEST_THREADS.test(command) ? undefined : known.threads
  return demands.flatMap(d => (isCargoClass(d.cls) ? withCounts([d], jobs, threads) : [d]))
}

/** A ninja build without a count, held to `k` jobs; null when it may not be changed. */
export const boundNinja = (command: string, demands: readonly RuleDemand[], k: number, shell: Shell): Bounded | null => {
  const text = choosableDemand(demands)?.cls === 'ninja' ? rewriteJobs(command, demands, k, shell) : null
  return text === null ? null : { text, demands: withCounts(demands, k, undefined), asWritten: [...demands] }
}
