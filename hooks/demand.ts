import { jobsCount, jobsOf, testThreadsOf } from './jobs'
import type { JobsAsk, JobsTool } from './jobs'
import type { Amount } from './records'

// What a job demands of each resource in lease mode: the static priors per workload class, the parallelism of elastic
// builds, the default share of a names-only tool acquire, and checking the amounts a tool call names. Pure.

/** The kinds of resource a demand names; `disk` stands for each disk the command needs, `gpu`/`vram` for its GPU. */
export type Kind = 'cpu' | 'ram' | 'disk' | 'gpu' | 'vram' | 'device'

/** One resource's prior: a fixed amount, linear in the parallelism `j`, or the whole resource. */
export type Term = { kind: 'fixed'; n: number; /** Disks: the amount on a solid-state one instead. */ solid?: number } | { kind: 'linear'; base: number; perJob: number } | { kind: 'all' }

/** A tool's own job count: every core, every core but one, half of them, or a number. */
export type Fallback = 'cores' | 'cores-1' | 'half' | number

/** How an elastic job's parallelism is read and defaulted. */
export type Elastic = {
  ask: JobsAsk
  /** The tool's own default when no count is given: every core, or a number. */
  fallback: Fallback
  /** adjustJobs may choose the count (cargo, make, ninja, cmake). */
  adjustable: boolean
  /** cargo test also runs this many test threads (undefined: as many as cores). */
  testThreads?: number | 'cores'
}

/** What one matched rule demands: its workload class, a term per resource kind, and its parallelism when elastic. */
export type RuleDemand = { cls: string; terms: Partial<Record<Kind, Term>>; jobs?: Elastic }

const fixed = (n: number): Term => ({ kind: 'fixed', n })
const linear = (base: number, perJob: number): Term => ({ kind: 'linear', base, perJob })
const ALL: Term = { kind: 'all' }
/** What an ordinary job books of a solid-state disk (the owner's decision): many run side by side on one, and measured builds use less. */
export const SOLID_JOB = 5
/** What a bulk copy, archive or clone books of one: it moves data as fast as it can, but is measured far below a hard disk's 80. */
const SOLID_BULK = 20
/** A disk load: `n` on a mechanical or unknown disk, `solid` on a solid-state one. */
const disk = (n: number, solid = SOLID_JOB): Term => ({ kind: 'fixed', n, solid })

/** A static prior: its terms, and the tool whose flags give `j` when it is elastic. */
type Prior = { terms: Partial<Record<Kind, Term>>; tool?: JobsTool; fallback?: Fallback; adjustable?: boolean }

/** The static priors per workload class *(estimates)*; learned profiles scale them. */
export const PRIORS: Readonly<Record<string, Prior>> = {
  cargo: { terms: { cpu: linear(0, 1), ram: linear(1024, 768), disk: disk(30) }, tool: 'cargo', fallback: 'cores', adjustable: true },
  make: { terms: { cpu: linear(0, 1), ram: linear(512, 512), disk: disk(30) }, tool: 'make', fallback: 1, adjustable: true },
  'cmake --build': { terms: { cpu: linear(0, 1), ram: linear(512, 512), disk: disk(30) }, tool: 'cmake', fallback: 'cores', adjustable: true },
  ninja: { terms: { cpu: linear(0, 1), ram: linear(512, 512), disk: disk(30) }, tool: 'ninja', fallback: 'cores', adjustable: true },
  dotnet: { terms: { cpu: linear(0, 1), ram: linear(1024, 512), disk: disk(30) }, tool: 'msbuild', fallback: 'cores' },
  // Without /m it builds one project at a time; `dotnet` passes /m by itself.
  msbuild: { terms: { cpu: linear(0, 1), ram: linear(1024, 512), disk: disk(30) }, tool: 'msbuild', fallback: 1 },
  gradle: { terms: { cpu: linear(0, 1), ram: fixed(4096), disk: disk(30) }, tool: 'gradle', fallback: 'cores' },
  // Without -T it builds one module at a time; the second core is the JVM's own (compiler, collector).
  maven: { terms: { cpu: linear(0, 1), ram: fixed(4096), disk: disk(30) }, tool: 'maven', fallback: 2 },
  'go test': { terms: { cpu: linear(0, 1), ram: linear(1024, 256), disk: disk(30) }, tool: 'go', fallback: 'cores' },
  'npm build or test': { terms: { cpu: fixed(2), ram: fixed(2048), disk: disk(20) } },
  pytest: { terms: { cpu: linear(0, 1), ram: fixed(1024), disk: disk(20) }, tool: 'pytest', fallback: 1 },
  // Test runners: their workers are their cores; memory and disk are fixed.
  'node test': { terms: { cpu: linear(0, 1), ram: fixed(2048), disk: disk(20) }, tool: 'node', fallback: 'cores-1' },
  'jest or vitest': { terms: { cpu: linear(0, 1), ram: fixed(2048), disk: disk(20) }, tool: 'jest', fallback: 'cores-1' },
  playwright: { terms: { cpu: linear(0, 1), ram: fixed(4096), disk: disk(20) }, tool: 'playwright', fallback: 'half' },
  'deno test': { terms: { cpu: linear(0, 1), ram: fixed(1024), disk: disk(20) }, tool: 'deno', fallback: 1 },
  unittest: { terms: { cpu: fixed(1), ram: fixed(1024), disk: disk(20) } },
  // A built test program: its test threads are its cores; nothing is compiled.
  'cargo test binary': { terms: { cpu: linear(0, 1), ram: fixed(2048) } },
  benchmark: { terms: { cpu: ALL, ram: fixed(1024) } },
  'load generator': { terms: { cpu: ALL, ram: fixed(1024) } },
  stress: { terms: { cpu: ALL, ram: ALL } },
  training: { terms: { cpu: fixed(2), ram: fixed(4096), gpu: fixed(100), vram: ALL } },
  serving: { terms: { cpu: fixed(2), ram: fixed(4096), gpu: fixed(60), vram: ALL } },
  'gpu benchmark': { terms: { cpu: fixed(2), ram: fixed(4096), gpu: ALL, vram: ALL } },
  emulator: { terms: { cpu: fixed(4), ram: fixed(4096), device: fixed(1) } },
  flashing: { terms: { device: fixed(1) } },
  'bulk io': { terms: { disk: disk(80, SOLID_BULK) } },
  'disk benchmark': { terms: { disk: ALL } },
}

/** The class of a `cargo test` that runs its tests. */
export const CARGO_TEST_CLASS = 'cargo test run'
/** Whether a class is Cargo's: a build, or a test run. */
export const isCargoClass = (cls: string): boolean => cls === 'cargo' || cls === CARGO_TEST_CLASS

/** Whether the jobs of a class (`+` joins those of one line) book another share of a solid-state disk: the built-in ones, not a user rule's own demand. */
export const booksSolid = (cls: string): boolean => cls.split('+').some(c => {
  const key = isCargoClass(c) ? 'cargo' : c
  const term = Object.hasOwn(PRIORS, key) ? PRIORS[key]?.terms.disk : undefined
  return term?.kind === 'fixed' && term.solid !== undefined
})

/** The class of each built-in rule label. */
const CLASS_OF_LABEL: Readonly<Record<string, string>> = {
  'cargo bench': 'benchmark', benchmark: 'benchmark', hyperfine: 'benchmark', 'cargo criterion': 'benchmark', 'vitest bench': 'benchmark',
  'go test -bench': 'benchmark', 'bench script': 'benchmark',
  'training script': 'training', torchrun: 'training', 'accelerate launch': 'training', deepspeed: 'training', 'torch.distributed': 'training',
  'vllm serve': 'serving', 'docker --gpus': 'serving', 'llama-bench': 'gpu benchmark', 'nvidia-smi clocks': 'gpu benchmark',
  stress: 'stress', 'load generator': 'load generator', 'stress script': 'load generator',
  emulator: 'emulator', 'flutter run': 'emulator', simulator: 'emulator',
  espflash: 'flashing', esptool: 'flashing', avrdude: 'flashing', openocd: 'flashing', 'dfu-util': 'flashing', 'probe-rs': 'flashing',
  'cargo flash': 'flashing', 'fastboot flash': 'flashing', 'flash image': 'flashing',
  'bulk copy or disk benchmark': 'bulk io', dd: 'disk benchmark', 'recursive copy': 'bulk io', archive: 'bulk io',
  'PowerShell copy or archive': 'bulk io', 'docker build': 'bulk io', 'git clone': 'bulk io',
  cargo: 'cargo', 'cargo test binary': 'cargo test binary', 'npm build or test': 'npm build or test', pytest: 'pytest', dotnet: 'dotnet', msbuild: 'msbuild',
  'gradle or maven': 'gradle', make: 'make', ninja: 'ninja', 'cmake --build': 'cmake --build', 'go test ./...': 'go test',
  'node --test': 'node test', jest: 'jest or vitest', 'vitest run': 'jest or vitest', 'playwright test': 'playwright', 'deno test': 'deno test', unittest: 'unittest',
}

/** The class a built-in rule's command falls in: its label's class, refined by the command where one label covers two. */
const classOf = (label: string, segment: string): string | undefined => {
  const cls = CLASS_OF_LABEL[label]
  if (cls === 'bulk io' && /(?:^|[\s;&|(\\/])(?:fio|diskspd)(?:\.exe)?(?![\w-])/i.test(segment)) return 'disk benchmark'
  if (cls === 'gradle' && /(?:^|[\s\\/])mvnw?(?:\.cmd|\.bat)?(?![\w-])/i.test(segment)) return 'maven'
  return cls
}

/** The terms of a rule with no prior (a user rule without `demand`): each of its resources whole, as in 0.3. */
const wholeTerms = (resources: readonly string[]): Partial<Record<Kind, Term>> =>
  Object.fromEntries(resources.flatMap(r => (isKind(r) ? [[r, ALL]] : [])))

/** Whether `r` is a resource kind. */
export const isKind = (r: string): r is Kind => ['cpu', 'ram', 'disk', 'gpu', 'vram', 'device'].includes(r)

/** User-given terms (`demand` of a resourcePatterns rule): numbers or "all" per kind; the rule's other resources whole. */
const userTerms = (resources: readonly string[], demand: Readonly<Record<string, Amount>>): Partial<Record<Kind, Term>> => ({
  ...wholeTerms(resources),
  ...Object.fromEntries(Object.entries(demand).flatMap(([k, v]) => (isKind(k) ? [[k, v === 'all' ? ALL : fixed(v)]] : []))),
})

/** What a matched rule names: its label, its resources, its user `demand` if any, and the command it matched. */
export type MatchedRule = { label: string; resources: readonly string[]; demand?: Readonly<Record<string, Amount>>; segment: string; /** The counts set for it by variable (linevars.ts). */ counts?: string; isUser: boolean }

/**
 * The demand of one matched rule: a user rule's own `demand` (its other resources whole), a built-in rule's prior with the
 * parallelism read from its command, or (no prior) each of its resources whole.
 */
export const demandOf = (m: MatchedRule): RuleDemand => {
  if (m.isUser) return { cls: m.label, terms: m.demand ? userTerms(m.resources, m.demand) : wholeTerms(m.resources) }
  const cls = classOf(m.label, m.segment)
  const prior = cls === undefined ? undefined : PRIORS[cls]
  if (cls === undefined || !prior) return { cls: m.label, terms: wholeTerms(m.resources) }
  const terms = { ...wholeTerms(m.resources.filter(r => !(r in prior.terms))), ...prior.terms }
  const asked = m.counts ? `${m.counts} ${m.segment}` : m.segment
  if (cls === 'cargo test binary') {
    const threads = testThreadsOf(asked)
    return { cls, terms, jobs: { ask: threads === undefined ? { kind: 'default' } : { kind: 'given', j: threads }, fallback: 'cores', adjustable: false } }
  }
  if (!prior.tool) return { cls, terms }
  // `--no-run` only compiles.
  const isTest = cls === 'cargo' && /\bcargo\s+(?:\+\S+\s+)?test\b/.test(m.segment) && !/\s--no-run(?=\s|$)/.test(m.segment)
  const jobs: Elastic = {
    ask: jobsOf(prior.tool, asked), fallback: prior.fallback ?? 'cores', adjustable: prior.adjustable === true,
    ...(isTest ? { testThreads: testThreadsOf(asked) ?? 'cores' } : {}),
  }
  // Tests load the cores unlike the build before them: learned apart, or each would be sized by the other's use.
  return { cls: isTest ? CARGO_TEST_CLASS : cls, terms, jobs }
}

/** A term at parallelism `j`: the whole resource, or its amount (capped at capacity where the demand is resolved). */
export const termAt = (t: Term, j: number): Amount => {
  switch (t.kind) {
    case 'all': return 'all'
    case 'fixed': return t.n
    case 'linear': return t.base + t.perJob * j
  }
}

/** The parallelism a rule runs at when nothing chooses it: its given count, or its tool's default, on `cores` cores. */
export const defaultJobs = (e: Elastic, cores: number): number => jobsCount(e.ask, cores, fallbackCount(e.fallback, cores))

const fallbackCount = (f: Fallback, cores: number): number =>
  f === 'cores' ? cores : f === 'cores-1' ? Math.max(cores - 1, 1) : f === 'half' ? Math.max(Math.floor(cores / 2), 1) : f

/** The amount per kind of a rule run at `j`; cargo test's cpu is at least its test threads. */
export const amountsAt = (d: RuleDemand, j: number, cores: number): Partial<Record<Kind, Amount>> => {
  const base: Partial<Record<Kind, Amount>> = Object.fromEntries(Object.entries(d.terms).map(([k, t]) => [k, termAt(t, j)]))
  const threads = d.jobs?.testThreads
  if (threads === undefined || base.cpu === undefined || base.cpu === 'all') return base
  return { ...base, cpu: Math.max(base.cpu, threads === 'cores' ? cores : threads) }
}

/** Two amounts combined for one resource (commands of one line run in turn): the larger; 'all' wins. */
export const maxAmount = (a: Amount | undefined, b: Amount): Amount =>
  a === undefined ? b : a === 'all' || b === 'all' ? 'all' : Math.max(a, b)

/** The kind of a resource id: cpu, ram, device, gpu (`gpu`, `gpu-<i>`), vram (`vram`, `vram-<i>`) or disk (`disk`, `disk-<id>`). */
export const kindOfId = (id: string): Kind | undefined => {
  if (id === 'cpu' || id === 'ram' || id === 'device') return id
  if (/^gpu(?:-\d+)?$/.test(id)) return 'gpu'
  if (/^vram(?:-\d+)?$/.test(id)) return 'vram'
  return id === 'disk' || id.startsWith('disk-') ? 'disk' : undefined
}

/** The default share of a names-only tool acquire: cpu in cores; ram, vram, gpu compute and disk load in percent of capacity (`ssd`: of a solid-state disk's). */
export type Shares = { cpu: number; ram: number; vram: number; gpu: number; disk: number; ssd: number }

/** The user's decision: cpu 1 core, ram and vram 25 %, gpu compute 50 %, disk 25 %, a solid-state one 5 % (a device is always whole). */
export const DEFAULT_SHARES: Readonly<Shares> = { cpu: 1, ram: 25, vram: 25, gpu: 50, disk: 25, ssd: SOLID_JOB }

const PERCENT = 100

/**
 * The `defaultShares` option: a JSON object with any of the keys of Shares (cpu in cores, the others in percent from
 * above 0 to 100). Keys not given keep the default (`ssd` follows a `disk` that is); entries that are not valid are named in `invalid`. Never throws.
 */
export const parseShares = (text: string): { shares: Shares; invalid: string[] } => {
  if (!text.trim()) return { shares: { ...DEFAULT_SHARES }, invalid: [] }
  const parsed = jsonObject(text)
  if (!parsed) return { shares: { ...DEFAULT_SHARES }, invalid: ['defaultShares is not a JSON object'] }
  const valid = (k: string, v: unknown): v is number =>
    k in DEFAULT_SHARES && typeof v === 'number' && Number.isFinite(v) && v > 0 && (k === 'cpu' || v <= PERCENT)
  const entries = Object.entries(parsed)
  const given: Partial<Shares> = Object.fromEntries(entries.filter((e): e is [string, number] => valid(e[0], e[1])))
  return {
    shares: { ...DEFAULT_SHARES, ...(given.disk !== undefined ? { ssd: given.disk } : {}), ...given },
    invalid: entries.filter(([k, v]) => !valid(k, v)).map(([k]) => `defaultShares.${k}`),
  }
}

/** The object of a JSON text, or null when it is not one. */
export const jsonObject = (text: string): Record<string, unknown> | null => {
  try {
    const v: unknown = JSON.parse(text)
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : null
  } catch { return null }
}

/** A resource's capacity as a share sees it: its amount, and whether it fell back to a 0.3 mutex (capacity 1). */
export type ShareBase = { cap: number; mutex: boolean; /** A solid-state disk. */ solid?: true }

/** The default share of resource `id`: a device, or a resource degraded to a mutex, is taken whole (1). */
export const shareOf = (id: string, base: ShareBase, shares: Readonly<Shares>): number => {
  const kind = kindOfId(id)
  if (base.mutex || kind === undefined || kind === 'device') return base.cap
  if (kind === 'cpu') return Math.min(Math.max(Math.round(shares.cpu), 1), base.cap)
  return Math.min(Math.max(Math.ceil((base.cap * shares[kind === 'disk' && base.solid ? 'ssd' : kind]) / PERCENT), 1), base.cap)
}

/** What checking a tool call's `amounts` found: the amounts per id, or why they are refused. */
export type AmountsCheck = { ok: true; amounts: Record<string, Amount> } | { ok: false; error: string }

/**
 * Checks a tool call's `amounts` (resource id to a number or "all"): every id must be one `isKnown` accepts, every number
 * above 0 and at most the resource's capacity (rounded up to a whole unit). Undefined `raw` is no amounts at all.
 */
export const checkAmounts = (raw: unknown, isKnown: (id: string) => boolean, capOf: (id: string) => number): AmountsCheck => {
  if (raw === undefined || raw === null) return { ok: true, amounts: {} }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'amounts must be an object of resource id to a number or "all"' }
  const entries = Object.entries(raw)
  const unknown = entries.filter(([id]) => !isKnown(id)).map(([id]) => id)
  if (unknown.length > 0) return { ok: false, error: `amounts names unknown resource(s): ${unknown.join(', ')}` }
  const bad = entries.filter(([id, v]) => v !== 'all' && !(typeof v === 'number' && Number.isFinite(v) && v > 0 && Math.ceil(v) <= capOf(id)))
  if (bad.length > 0) return { ok: false, error: `amounts must be above 0 and at most the capacity: ${bad.map(([id, v]) => `${id}=${String(v)} (capacity ${capOf(id)})`).join(', ')}` }
  return { ok: true, amounts: Object.fromEntries(entries.map(([id, v]) => [id, typeof v === 'number' ? Math.ceil(v) : 'all'])) }
}

/** The flag that sets a test runner's workers, by class; other elastic classes take `-j`. */
const WORKER_FLAGS: Readonly<Record<string, string>> = { 'node test': '--test-concurrency=', 'jest or vitest': '--maxWorkers=', playwright: '--workers=' }

/** How a refusal writes a count of `k` for this job: its runner's own flag, else `-j k`; undefined when it has no such flag. */
export const countFlag = (demands: readonly RuleDemand[], k: number): string | undefined => {
  const cls = demands.find(d => d.jobs)?.cls
  if (cls === 'deno test') return undefined
  const flag = cls === undefined ? undefined : WORKER_FLAGS[cls]
  if (flag === undefined) return `-j ${k}`
  // Node ignores the flag after a file.
  return cls === 'node test' ? `node --test ${flag}${k} <files>, the flag before the files` : `${flag}${k}`
}
