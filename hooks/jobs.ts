// The parallelism a build command asks for, read from its own flags. Pure.

import { nodeOptions } from './runners'

/** How a command gave its parallelism: a number, all cores, a percentage of them, all cores but N (cargo's `-j -N`), or not at all. */
export type JobsAsk = { kind: 'given'; j: number } | { kind: 'all' } | { kind: 'percent'; p: number } | { kind: 'minus'; n: number } | { kind: 'default' }

/** The build tools whose flags are read. */
export type JobsTool = 'cargo' | 'make' | 'ninja' | 'cmake' | 'msbuild' | 'gradle' | 'maven' | 'pytest' | 'go' | 'node' | 'jest' | 'playwright' | 'deno'

const DEFAULT: JobsAsk = { kind: 'default' }
const PERCENT = 100

/** A positive whole number from text, or undefined. */
const positive = (text: string | undefined): number | undefined => {
  const n = Number(text)
  return Number.isInteger(n) && n > 0 ? n : undefined
}

/** The first pattern of `forms` that matches `segment`, mapped to an ask; DEFAULT when none does. */
const firstOf = (segment: string, forms: ReadonlyArray<readonly [RegExp, (m: RegExpExecArray) => JobsAsk | undefined]>): JobsAsk => {
  for (const [re, ask] of forms) {
    const m = re.exec(segment)
    const got = m ? ask(m) : undefined
    if (got) return got
  }
  return DEFAULT
}

/** A number group as a given ask. */
const given = (m: RegExpExecArray): JobsAsk | undefined => {
  const j = positive(m[1])
  return j === undefined ? undefined : { kind: 'given', j }
}

const ALL = (): JobsAsk => ({ kind: 'all' })

/** A percentage group as an ask. */
const percent = (m: RegExpExecArray): JobsAsk | undefined => {
  const p = Number(m[1])
  return p > 0 ? { kind: 'percent', p } : undefined
}

/** What follows a flag given alone, or with a count the shell works out (`$(nproc)`, `$JOBS`): mostly every core, and never known to be fewer. */
const OPEN = String.raw`(?:=?[$%\x60]|\s|$)`

/** cargo's short flags that may stand before a `j` in one word: `-rj16`. */
const CARGO_J = '-[hqrvV]*j'

/** cargo: `-j N`, `-jN`, `--jobs N`, `--jobs=N`, `-j -N` (all cores but N), `CARGO_BUILD_JOBS=N` (also as a PowerShell `$env:`). */
const cargoJobs = (s: string): JobsAsk => firstOf(s, [
  [new RegExp(String.raw`(?:^|\s)(?:${CARGO_J}|--jobs)(?:=|\s+)?-(\d+)(?=\s|$)`), m => { const n = positive(m[1]); return n === undefined ? undefined : { kind: 'minus', n } }],
  [new RegExp(String.raw`(?:^|\s)(?:${CARGO_J}(?:=|\s*)|--jobs(?:=|\s+))(\d+)(?=\s|$)`), given],
  // A count that cannot be read here still wins over the variable, and so does --config.
  [new RegExp(String.raw`(?:^|\s)(?:${CARGO_J}|--jobs)`), ALL],
  [/\bCARGO_BUILD_JOBS\s*=\s*['"]?(\d+)(?!.*\s--config)/, given],
])

/** make's short options that take no argument, which may stand before a `j`: the `j` of `-Cobj2` is part of a folder. */
const SHORT = '[bBdehikLmnpqrRsStvw]'

/** make: `-j N`, `-jN`, `-kjN`, `--jobs=N`, else the same in MAKEFLAGS; a bare `-j` or `--jobs`, or a count the shell works out, means no limit. */
const makeJobs = (s: string): JobsAsk => firstOf(s, [
  [new RegExp(String.raw`(?:^|\s)(?:-${SHORT}*j\s*|--jobs(?:=|\s+))(\d+)(?=\s|$)`), given],
  [new RegExp(String.raw`(?:^|\s)(?:-${SHORT}*j|--jobs)${OPEN}`), ALL],
  // The spaces of a quoted value are read as `_`.
  [new RegExp(String.raw`\bMAKEFLAGS=(?:\S*_)?(?:-?${SHORT}*j_?|--jobs[=_])(\d+)(?=_|\s|$)`), given],
  [new RegExp(String.raw`\bMAKEFLAGS=(?:\S*_)?(?:-?${SHORT}*j|--jobs)(?=_|\s|$)`), ALL],
])

/** ninja: `-j N`; `-j 0` means no limit. */
const ninjaJobs = (s: string): JobsAsk => firstOf(s, [
  [/(?:^|\s)-j\s*0(?=\s|$)/, ALL],
  [/(?:^|\s)-j\s*(\d+)(?=\s|$)/, given],
])

/** cmake --build: `--parallel N`, `-j N`, else CMAKE_BUILD_PARALLEL_LEVEL; a bare `--parallel` or `-j` lets the native tool use every core. */
const cmakeJobs = (s: string): JobsAsk => firstOf(s, [
  [/(?:^|\s)(?:--parallel|-j)(?:=|\s+)?(\d+)(?=\s|$)/, given],
  [new RegExp(String.raw`(?:^|\s)(?:--parallel|-j)${OPEN}`), ALL],
  [/\bCMAKE_BUILD_PARALLEL_LEVEL=(\d+)/, given],
])

/** msbuild and dotnet: `/m:N`, `-m:N`, `/maxcpucount:N`; a bare `/m` means every core. */
const msbuildJobs = (s: string): JobsAsk => firstOf(s, [
  [/(?:^|\s)[/-](?:m|maxcpucount):(\d+)(?=\s|$)/i, given],
  [/(?:^|\s)[/-](?:m|maxcpucount)(?=\s|$)/i, ALL],
])

/** gradle: `--max-workers=N`. */
const gradleJobs = (s: string): JobsAsk => firstOf(s, [[/--max-workers(?:=|\s+)(\d+)/, given]])

/** maven: `-T N` or `-TN`; `-T NC` is N per core. */
const mavenJobs = (s: string): JobsAsk => firstOf(s, [
  [/(?:^|\s)-T\s*(\d*\.?\d+)C(?=\s|$)/, m => ({ kind: 'percent', p: Number(m[1]) * PERCENT })],
  [/(?:^|\s)-T\s*(\d+)(?=\s|$)/, given],
])

/** pytest (xdist): `-n N`; `-n auto` and `-n logical` mean every core. */
const pytestJobs = (s: string): JobsAsk => firstOf(s, [
  [/(?:^|\s)(?:-n\s*|--numprocesses(?:=|\s+))(?:auto|logical)(?=\s|$)/, ALL],
  [/(?:^|\s)(?:-n\s*|--numprocesses(?:=|\s+))(\d+)(?=\s|$)/, given],
])

/** go test: `-p N`, else GOMAXPROCS. */
const goJobs = (s: string): JobsAsk => firstOf(s, [[/(?:^|\s)-p(?:=|\s+)(\d+)(?=\s|$)/, given], [/(?:^|\s)-p(?=[=\s])/, ALL], [/\bGOMAXPROCS=(\d+)/, given]])

/**
 * node --test: `--test-concurrency=N`; `--test-isolation=none` runs every file in the one process. Node ignores a flag
 * that stands after a file, so only those before the first one are read.
 */
const nodeJobs = (s: string): JobsAsk => firstOf(nodeOptions(s), [
  [/(?:^|\s)--(?:experimental-)?test-isolation(?:=|\s+)none(?=\s|$)/, () => ({ kind: 'given', j: 1 })],
  [/(?:^|\s)--test-concurrency(?:=|\s+)(\d+)(?=\s|$)/, given],
])

/** jest and vitest: `--maxWorkers=N`, `-w N`; in band (or with no file parallelism) one. Either may be a percentage of the cores. */
const jestJobs = (s: string): JobsAsk => firstOf(s, [
  [/(?:^|\s)(?:-i|--runInBand|--no-file-parallelism)(?=\s|$)/, () => ({ kind: 'given', j: 1 })],
  [/(?:^|\s)(?:--maxWorkers|-w)(?:=|\s+)(\d+)(?=\s|$)/, given],
  [/(?:^|\s)(?:--maxWorkers|-w)(?:=|\s+)(\d+(?:\.\d+)?)%/, percent],
])

/** playwright: `--workers=N`, `-j N`, or a percentage of the cores. */
const playwrightJobs = (s: string): JobsAsk => firstOf(s, [
  [/(?:^|\s)(?:--workers|-j)(?:=|\s+)(\d+)(?=\s|$)/, given],
  [/(?:^|\s)(?:--workers|-j)(?:=|\s+)(\d+(?:\.\d+)?)%/, percent],
])

/** deno test: `--parallel` runs on DENO_JOBS cores, or on every core; without the flag that variable does nothing. */
const denoJobs = (s: string): JobsAsk => (/(?:^|\s)--parallel(?=\s|$)/.test(s) ? firstOf(s, [[/\bDENO_JOBS=(\d+)/, given], [/^/, ALL]]) : DEFAULT)

/** The parallelism `segment` (one command, quoted text removed, the counts set for it by variable in front) asks of `tool`. A flag wins over a variable. */
export const jobsOf = (tool: JobsTool, segment: string): JobsAsk => {
  switch (tool) {
    case 'cargo': return cargoJobs(segment)
    case 'make': return makeJobs(segment)
    case 'ninja': return ninjaJobs(segment)
    case 'cmake': return cmakeJobs(segment)
    case 'msbuild': return msbuildJobs(segment)
    case 'gradle': return gradleJobs(segment)
    case 'maven': return mavenJobs(segment)
    case 'pytest': return pytestJobs(segment)
    case 'go': return goJobs(segment)
    case 'node': return nodeJobs(segment)
    case 'jest': return jestJobs(segment)
    case 'playwright': return playwrightJobs(segment)
    case 'deno': return denoJobs(segment)
  }
}

/** cargo test's `--test-threads N` (after `--`), else RUST_TEST_THREADS, or undefined when neither is given: it then runs as many test threads as cores. */
export const testThreadsOf = (segment: string): number | undefined =>
  positive((segment.includes('--test-threads') ? /--test-threads(?:=|\s+)(\d+)/ : /\bRUST_TEST_THREADS=(\d+)/).exec(segment)?.[1])

/**
 * The parallelism an ask comes to on a machine with `cores` cores: a given number as it is, every core, every core but N
 * (at least 1), or `fallback` (the tool's own default) when not given.
 */
export const jobsCount = (ask: JobsAsk, cores: number, fallback: number): number => {
  switch (ask.kind) {
    case 'given': return ask.j
    case 'all': return cores
    case 'percent': return Math.max(Math.floor((cores * ask.p) / PERCENT), 1)
    case 'minus': return Math.max(cores - ask.n, 1)
    case 'default': return fallback
  }
}
