// The parallelism a build command asks for, read from its own flags. Pure.

import { nodeOptions } from './runners'

/** How a command gave its parallelism: a number, all cores, all cores but N (cargo's `-j -N`), or not at all. */
export type JobsAsk = { kind: 'given'; j: number } | { kind: 'all' } | { kind: 'minus'; n: number } | { kind: 'default' }

/** The build tools whose flags are read. */
export type JobsTool = 'cargo' | 'make' | 'ninja' | 'cmake' | 'msbuild' | 'gradle' | 'maven' | 'pytest' | 'go' | 'node' | 'jest' | 'playwright' | 'deno'

const DEFAULT: JobsAsk = { kind: 'default' }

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

/** cargo: `-j N`, `-jN`, `--jobs N`, `--jobs=N`, `-j -N` (all cores but N), `CARGO_BUILD_JOBS=N` (also as a PowerShell `$env:`). */
const cargoJobs = (s: string): JobsAsk => firstOf(s, [
  [/(?:^|\s)(?:-j|--jobs)(?:=|\s+)?-(\d+)(?=\s|$)/, m => { const n = positive(m[1]); return n === undefined ? undefined : { kind: 'minus', n } }],
  [/(?:^|\s)(?:-j\s*|--jobs(?:=|\s+))(\d+)(?=\s|$)/, given],
  [/\bCARGO_BUILD_JOBS\s*=\s*['"]?(\d+)/, given],
])

/** make: `-j N`, `-jN`, `--jobs=N`; a bare `-j` or `--jobs` means no limit. */
const makeJobs = (s: string): JobsAsk => firstOf(s, [
  [/(?:^|\s)(?:-j\s*|--jobs(?:=|\s+))(\d+)(?=\s|$)/, given],
  [/(?:^|\s)(?:-j|--jobs)(?=\s|$)/, ALL],
])

/** ninja: `-j N`; `-j 0` means no limit. */
const ninjaJobs = (s: string): JobsAsk => firstOf(s, [
  [/(?:^|\s)-j\s*0(?=\s|$)/, ALL],
  [/(?:^|\s)-j\s*(\d+)(?=\s|$)/, given],
])

/** cmake --build: `--parallel N`, `-j N`; a bare `--parallel` or `-j` lets the native tool use every core. */
const cmakeJobs = (s: string): JobsAsk => firstOf(s, [
  [/(?:^|\s)(?:--parallel|-j)(?:=|\s+)?(\d+)(?=\s|$)/, given],
  [/(?:^|\s)(?:--parallel|-j)(?=\s|$)/, ALL],
])

/** msbuild and dotnet: `/m:N`, `-m:N`, `/maxcpucount:N`; a bare `/m` means every core. */
const msbuildJobs = (s: string): JobsAsk => firstOf(s, [
  [/(?:^|\s)[/-](?:m|maxcpucount):(\d+)(?=\s|$)/i, given],
  [/(?:^|\s)[/-](?:m|maxcpucount)(?=\s|$)/i, ALL],
])

/** gradle: `--max-workers=N`. */
const gradleJobs = (s: string): JobsAsk => firstOf(s, [[/--max-workers(?:=|\s+)(\d+)/, given]])

/** maven: `-T N` or `-TN`; `-T NC` (N per core) means every core. */
const mavenJobs = (s: string): JobsAsk => firstOf(s, [
  [/(?:^|\s)-T\s*\d+(?:\.\d+)?C(?=\s|$)/, ALL],
  [/(?:^|\s)-T\s*(\d+)(?=\s|$)/, given],
])

/** pytest (xdist): `-n N`; `-n auto` and `-n logical` mean every core. */
const pytestJobs = (s: string): JobsAsk => firstOf(s, [
  [/(?:^|\s)-n\s*(?:auto|logical)(?=\s|$)/, ALL],
  [/(?:^|\s)(?:-n\s*|--numprocesses(?:=|\s+))(\d+)(?=\s|$)/, given],
])

/** go test: `-p N`. */
const goJobs = (s: string): JobsAsk => firstOf(s, [[/(?:^|\s)-p(?:=|\s+)(\d+)(?=\s|$)/, given]])

/**
 * node --test: `--test-concurrency=N`; `--test-isolation=none` runs every file in the one process. Node ignores a flag
 * that stands after a file, so only those before the first one are read.
 */
const nodeJobs = (s: string): JobsAsk => firstOf(nodeOptions(s), [
  [/(?:^|\s)--(?:experimental-)?test-isolation(?:=|\s+)none(?=\s|$)/, () => ({ kind: 'given', j: 1 })],
  [/(?:^|\s)--test-concurrency(?:=|\s+)(\d+)(?=\s|$)/, given],
])

/** jest and vitest: `--maxWorkers=N`, `-w N`; in band (or with no file parallelism) one. A percentage is not read. */
const jestJobs = (s: string): JobsAsk => firstOf(s, [
  [/(?:^|\s)(?:-i|--runInBand|--no-file-parallelism)(?=\s|$)/, () => ({ kind: 'given', j: 1 })],
  [/(?:^|\s)(?:--maxWorkers|-w)(?:=|\s+)(\d+)(?=\s|$)/, given],
])

/** playwright: `--workers=N`, `-j N`. */
const playwrightJobs = (s: string): JobsAsk => firstOf(s, [[/(?:^|\s)(?:--workers|-j)(?:=|\s+)(\d+)(?=\s|$)/, given]])

/** deno test: `--parallel` runs on every core. */
const denoJobs = (s: string): JobsAsk => firstOf(s, [[/(?:^|\s)--parallel(?=\s|$)/, ALL]])

/** The parallelism `segment` (one command, quoted text removed) asks of `tool`. */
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

/** cargo test's `--test-threads N` (after `--`), or undefined when not given: it then runs as many test threads as cores. */
export const testThreadsOf = (segment: string): number | undefined => positive(/--test-threads(?:=|\s+)(\d+)/.exec(segment)?.[1])

/**
 * The parallelism an ask comes to on a machine with `cores` cores: a given number as it is, every core, every core but N
 * (at least 1), or `fallback` (the tool's own default) when not given.
 */
export const jobsCount = (ask: JobsAsk, cores: number, fallback: number): number => {
  switch (ask.kind) {
    case 'given': return ask.j
    case 'all': return cores
    case 'minus': return Math.max(cores - ask.n, 1)
    case 'default': return fallback
  }
}
