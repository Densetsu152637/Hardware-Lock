import { AT, stripProse } from './logic'

// Classifying commands: the built-in and user rules, what a command needs, and the canonical order of lock ids. Pure.

/** The resources that are not disks. A disk is `disk-<id>` per physical disk (or one `disk` when detection failed). */
export const BASE_RESOURCES = ['cpu', 'ram', 'gpu', 'vram', 'device'] as const

/** One rule: a case-insensitive pattern, the resources a command that matches it needs (`disk` for its disks), a label, and whether it is a build. */
export type Rule = { pattern: string; resources: string[]; label: string; kind?: 'build'; /** A command of this rule that also matches this (listing, dry run, help) needs nothing. */ unless?: string }
/** `re` has the g flag: it is matched with matchAll, which works on a copy and leaves this one untouched. */
type Compiled = { re: RegExp; resources: string[]; label: string; kind?: 'build'; unless?: RegExp }

const R = (pattern: string, resources: string[], label: string, kind?: 'build', unless?: string): Rule => ({ pattern, resources, label, kind, unless })

/** Forms that only list or print: never a job, whatever the tool. */
const NOOP = /(?:^|\s)(?:--help|--version)(?:\s|$)/i
const GPU_JOB = ['gpu', 'vram', 'ram']

/**
 * The built-in table: a pattern, the resources a command that matches it needs, and a label. `disk` means the physical
 * disk(s) of the paths in the command, else of the session's directory. A command may match several rules: it needs the
 * union. Quick commands match nothing and need no lock.
 */
export const BUILTIN_RULES: readonly Rule[] = [
  // benchmarks and timing: the cpu alone
  R(String.raw`\bcargo\s+(?:\+\S+\s+)?bench\b`, ['cpu'], 'cargo bench'),
  R(String.raw`--benchmark(?!-(?:disable|skip)\b)\b`, ['cpu'], 'benchmark'),
  R(String.raw`\bhyperfine\b`, ['cpu'], 'hyperfine'),
  R(String.raw`\bcargo\s+(?:\+\S+\s+)?criterion\b`, ['cpu'], 'cargo criterion'),
  R(String.raw`${AT}(?:(?:npx|yarn|bunx)\s+|pnpm\s+(?:exec\s+)?)?vitest\s+bench\b`, ['cpu'], 'vitest bench'),
  R(String.raw`\bgo\s+test\b.*-bench`, ['cpu'], 'go test -bench'),
  R(String.raw`\b(npm|pnpm|yarn|bun)\s+(run\s+)?bench(mark)?s?\b`, ['cpu'], 'bench script'),
  // gpu training, inference and serving: the gpu, its memory and ram
  R(String.raw`(?:(?<![\w.-])python[\d.]*(?:\.exe)?|(?<![\w.-])py|\buv\s+run|\bpoetry\s+run(?:\s+python[\d.]*)?)\s+(?:-\S+\s+)*\S*train[\w-]*\.py\b`, GPU_JOB, 'training script'),
  R(String.raw`(?:^|[\s;&|(])\./\S*train[\w-]*\.py\b`, GPU_JOB, 'training script'),
  R(String.raw`\btorchrun\b`, GPU_JOB, 'torchrun'),
  R(String.raw`\baccelerate\s+launch\b`, GPU_JOB, 'accelerate launch'),
  R(String.raw`${AT}deepspeed\b`, GPU_JOB, 'deepspeed'),
  R(String.raw`${AT}(?:\S*[\\/]|[^\s;&|"']*[\\/])?llama-bench(?:\.exe)?\b`, GPU_JOB, 'llama-bench'),
  R(String.raw`${AT}vllm\s+serve\b`, GPU_JOB, 'vllm serve'),
  R(String.raw`\bdocker\s+(?:container\s+)?run\b[^;&|]*--gpus\b`, GPU_JOB, 'docker --gpus'),
  R(String.raw`\bpython[\d.]*(?:\.exe)?\s+-m\s+torch\.distributed\.(?:run|launch)\b`, GPU_JOB, 'torch.distributed'),
  R(String.raw`\bnvidia-smi\s+(-lgc|-pl|-ac)\b`, ['gpu'], 'nvidia-smi clocks'),
  // stress and load: cpu (and memory for the memory stressors)
  R(String.raw`${AT}(?:stress-ng|stress)(?![\w-])`, ['cpu', 'ram'], 'stress'),
  R(String.raw`${AT}(?:locust|wrk|ab\s+-n|(?:k6|artillery)\s+run|vegeta\s+attack)(?![\w-])`, ['cpu'], 'load generator'),
  R(String.raw`\b(?:npm\s+run|pnpm(?:\s+run)?|yarn(?:\s+run)?|bun\s+run)\s+(?:stress|soak|load)[-:]?tests?\b`, ['cpu'], 'stress script'),
  R(String.raw`(?:(?<![\w.-])(?:python[\d.]*(?:\.exe)?|py|bash|sh|zsh|pwsh|powershell(?:\.exe)?|node|tsx|bun|uv\s+run)\s+(?:-\S+\s+)*|(?:^|[\s;&|(])\./)\S*(?:stress|soak|load)[-_]test\.(?:py|sh|ps1|js|ts)\b`, ['cpu'], 'stress script'),
  // emulators and simulators
  R(String.raw`\bemulator(\.exe)?\s+(-avd|@)`, ['cpu', 'ram', 'device'], 'emulator'),
  R(String.raw`\bflutter\s+run\b`, ['cpu', 'ram', 'device'], 'flutter run'),
  R(String.raw`\bxcrun\s+simctl\s+boot\b`, ['cpu', 'ram', 'device'], 'simulator'),
  // flashing and attached devices
  R(String.raw`\bespflash\b`, ['device'], 'espflash'),
  R(String.raw`${AT}(?:python[\d.]*(?:\.exe)?\s+(?:-m\s+)?)?esptool(?:\.py)?\b`, ['device'], 'esptool'),
  R(String.raw`\bavrdude\b`, ['device'], 'avrdude'),
  R(String.raw`\bopenocd\b`, ['device'], 'openocd'),
  R(String.raw`\bdfu-util\b`, ['device'], 'dfu-util'),
  R(String.raw`\bprobe-rs\b`, ['device'], 'probe-rs'),
  R(String.raw`\bcargo\s+(?:\+\S+\s+)?flash\b`, ['device'], 'cargo flash'),
  R(String.raw`\bfastboot\s+flash\b`, ['device'], 'fastboot flash'),
  R(String.raw`\bflash\s+\S*\.(bin|hex|elf|uf2|img)\b`, ['device'], 'flash image'),
  // disk-heavy jobs: the physical disk(s) of the paths involved
  R(String.raw`${AT}(?:robocopy|xcopy|rsync|fio|diskspd)(?:\.exe)?(?![\w-])`, ['disk'], 'bulk copy or disk benchmark'),
  R(String.raw`\bdd\s+(?:\S+\s+)*(?:if|of)=`, ['disk'], 'dd'),
  R(String.raw`${AT}cp\s+(?:-\S+\s+)*-[A-Za-z]*[rRa]`, ['disk'], 'recursive copy'),
  R(String.raw`${AT}(?:tar|7z|7za|unzip)(?:\.exe)?\s`, ['disk'], 'archive', undefined, String.raw`\btar\s+(?:-[A-Za-z]*t[A-Za-z]*|t[A-Za-z]*)(?:\s|$)|\btar\b.*--list|\bunzip\s+(?:-\S+\s+)*-[A-Za-z]*[lvZ]|\b7za?\s+(?:l|t)\b`),
  R(String.raw`${AT}zip\s+(?:-\S+\s+)*-[A-Za-z]*r`, ['disk'], 'archive'),
  R(String.raw`\bCopy-Item\b[^;&|]*-Recurse|\b(?:Compress|Expand)-Archive\b`, ['disk'], 'PowerShell copy or archive'),
  R(String.raw`\bdocker\s+build\b`, ['disk'], 'docker build'),
  R(String.raw`\bgit\s+clone\b`, ['disk'], 'git clone'),
  // builds and full test suites: the cpu and the disk of the project
  R(String.raw`\bcargo\s+(?:\+\S+\s+)?(?:build|test)\b`, ['cpu', 'disk'], 'cargo', 'build'),
  R(String.raw`\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:build|test)\b`, ['cpu', 'disk'], 'npm build or test', 'build'),
  R(String.raw`${AT}(?:python[\d.]*\s+-m\s+)?pytest\b(?![^;&|]*(?:\s-k\b|\s\S+\.py\b|::))`, ['cpu', 'disk'], 'pytest', 'build'),
  R(String.raw`\bdotnet\s+(?:build|test)\b`, ['cpu', 'disk'], 'dotnet', 'build'),
  R(String.raw`${AT}(?:\S*[\\/])?(?:gradlew?|mvnw?)(?:\.bat|\.cmd)?(?![\w-])`, ['cpu', 'disk'], 'gradle or maven', 'build'),
  R(String.raw`\bmsbuild(?:\.exe)?\b`, ['cpu', 'disk'], 'msbuild', 'build'),
  R(String.raw`${AT}make(?![\w-])`, ['cpu', 'disk'], 'make', 'build', String.raw`\bmake\s+(?:-\S+\s+)*(?:help|clean|distclean|-n|--dry-run|--just-print|-p|-q)(?:\s|$)|\bmake\s+-[A-Za-z]*[npq]\b`),
  R(String.raw`\bcmake\s+--build\b`, ['cpu', 'disk'], 'cmake --build', 'build'),
  R(String.raw`\bgo\s+test\s+\./\.\.\.`, ['cpu', 'disk'], 'go test ./...', 'build'),
]

const TOKENS = new Set<string>([...BASE_RESOURCES, 'disk'])

/**
 * User rules from the `resourcePatterns` option: a JSON array of `{ pattern, resources, label? }`; `resources: []` exempts a
 * command. Never throws: entries that are not valid (or a text that is not a JSON array) are returned in `invalid`.
 */
/** Whether `pattern` compiles and matches something: one that matches the empty string would match every command (and with `resources: []` exempt them all). */
const usefulPattern = (pattern: string): boolean => {
  try { return !new RegExp(pattern, 'i').test('') } catch { return false }
}

/** One entry of `resourcePatterns` as a rule, or null when it is not a valid one. */
const userRule = (item: unknown): Rule | null => {
  const o = item as { pattern?: unknown; resources?: unknown; label?: unknown } | null
  if (!o || typeof o.pattern !== 'string' || !Array.isArray(o.resources) || !o.resources.every(r => typeof r === 'string' && TOKENS.has(r))) return null
  if (!usefulPattern(o.pattern)) return null
  return { pattern: o.pattern, resources: o.resources as string[], label: typeof o.label === 'string' ? o.label : o.pattern }
}

/** The JSON value of `text`, or undefined when it is not JSON. */
const jsonOf = (text: string): { value: unknown } | undefined => {
  try { return { value: JSON.parse(text) } } catch { return undefined }
}

export const parseUserRules = (text: string): { rules: Rule[]; invalid: string[] } => {
  if (!text.trim()) return { rules: [], invalid: [] }
  const parsed = jsonOf(text)
  if (!parsed) return { rules: [], invalid: ['resourcePatterns is not valid JSON'] }
  if (!Array.isArray(parsed.value)) return { rules: [], invalid: ['resourcePatterns must be a JSON array'] }
  const checked = parsed.value.map((item: unknown) => ({ item, rule: userRule(item) }))
  return {
    rules: checked.flatMap(x => (x.rule ? [x.rule] : [])),
    invalid: checked.flatMap(x => (x.rule ? [] : [JSON.stringify(x.item)])),
  }
}

/** The rules compiled, user rules first. */
export type Rules = { compiled: Compiled[] }

/** Compiles user rules first, then the built-in table. Throws when a user pattern is not a valid regular expression (parseUserRules drops those). */
export const compileRules = (user: readonly Rule[]): Rules => ({
  compiled: [...user, ...BUILTIN_RULES].map(r => ({ re: new RegExp(r.pattern, 'gi'), resources: r.resources, label: r.label, kind: r.kind, unless: r.unless ? new RegExp(r.unless, 'i') : undefined })),
})

/** What a command needs, as classify reads it. */
export type Classified = {
  /** The non-disk resources the command needs. */
  resources: string[]
  /** It needs the disk(s) of its paths (or of the session's directory). */
  wantsDisk: boolean
  /** It is a build: the disk of the session's directory counts too, beside the disks of its paths. */
  wantsCwdDisk: boolean
  /** Every rule that matched is a build rule: no load readings are taken for it. */
  buildOnly: boolean
  labels: string[]
  /** A user rule with no resources matched: the command is never locked. */
  isExempt: boolean
}

/** The command a match belongs to: from the match to the next separator, past the separator that anchors it (AT matches from the one before the command). */
const segmentAt = (text: string, index: number, matched: string): string => {
  const from = /^[;&|(\n]/.test(matched) ? index + 1 : index
  return text.slice(from).split(/[;&|\n]/)[0] ?? ''
}

/** Whether rule `r` matches a real command in `text`: each command it matches, up to the next separator, counts unless it is a listing, dry-run or help form. */
const matchesReally = (text: string, r: Compiled): boolean => {
  for (const m of text.matchAll(r.re)) {
    const segment = segmentAt(text, m.index, m[0])
    if (!NOOP.test(segment) && !(r.unless && r.unless.test(segment))) return true
  }
  return false
}

/** What a command needs, from its text with prose removed (quoted words, heredoc bodies and the like never count). `options.builds` false skips build rules. */
export const classify = (command: string, rules: Rules, options: { builds: boolean }): Classified => {
  const text = stripProse(command)
  const matched = rules.compiled.filter(r => (r.kind !== 'build' || options.builds) && matchesReally(text, r))
  if (matched.some(r => r.resources.length === 0)) return { resources: [], wantsDisk: false, wantsCwdDisk: false, buildOnly: false, labels: [], isExempt: true }
  const wantsCwdDisk = matched.some(r => r.kind === 'build')
  const labels = [...new Set(matched.map(r => r.label))]
  return {
    resources: sortIds(matched.flatMap(r => r.resources.filter(x => x !== 'disk'))),
    wantsDisk: matched.some(r => r.resources.includes('disk')) || wantsCwdDisk,
    wantsCwdDisk,
    buildOnly: labels.length > 0 && matched.every(r => r.kind === 'build'),
    labels,
    isExempt: false,
  }
}

/** Whether a command leaves a job running after it returns: a trailing &, start, Start-Process, nohup, setsid. */
export const isDetached = (command: string): boolean => {
  const text = stripProse(command).trimEnd()
  return /[^&]&$/.test(text) || /(?:^|[\s;&|(])(?:start|Start-Process|nohup|setsid)(?=\s|$)/i.test(text)
}

/** The canonical order of locks: all-or-nothing takes them in this order, so two sessions cannot wait on each other. */
export const sortIds = (ids: readonly string[]): string[] => [...new Set(ids)].sort()
