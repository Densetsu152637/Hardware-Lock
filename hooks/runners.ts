import { AT } from './logic'

// Test runners that run a whole suite by default: where each starts, and which forms are one test file and so take no
// lease. Read from the command with its prose removed. Pure.

/** A package runner in front of the program. */
const LAUNCH = String.raw`(?:(?:npx|bunx|pnpx|yarn|pnpm(?:\s+(?:exec|dlx))?|npm\s+exec|uv\s+run|poetry\s+run|cross-env(?:\s+\w+=\S*)+)(?:\s+-[\w=-]+)*\s+)?`

/** A program as the command word: bare, or by any path, past a package runner. */
const at = (program: string): string => String.raw`${AT}${LAUNCH}(?:[^\s;&|"']*[\\/])?(?:${program})(?:\.exe|\.cmd|\.ps1)?`

/** One script file, maybe with a line suffix: not a folder, a glob or a variable. */
const SCRIPT_FILE = /^(?:\$\{\w+\}|[^*?{}[\]`])*\.[cm]?[jt]sx?(?::\d+)*$/i
/** One Python test file or dotted module: a bare folder or package name is not. */
const PYTHON_ONE = /^(?![^*?$`]*[*?$`])(?:\S*\.py|\w+(?:\.\w+)+|test_\w+|\w+_test)$/

const words = (list: string): ReadonlySet<string> => new Set(list.split(' '))

/**
 * The positional arguments among `args`, past flags and the values of `valued` ones; a redirect is left out and a
 * comment ends the line.
 */
const positionals = (args: readonly string[], valued: ReadonlySet<string>): string[] => {
  const found: string[] = []
  for (let i = 0; i < args.length; i++) {
    const word = args[i] as string
    if (word.startsWith('#')) break
    if (/^\d*(?:>>?|<)/.test(word)) { if (/(?:>|<)$/.test(word)) i++ } else if (word.startsWith('-')) {
      if (valued.has(word) && args[i + 1]?.startsWith('-') === false) i++
    } else found.push(word)
  }
  return found
}

/** The words of `segment` after the first one that is `program` (by name, whatever its path). */
const argsAfter = (segment: string, program: RegExp): string[] => {
  const all = segment.split(/\s+/).filter(Boolean).map(w => w.replace(/^["']|["']$|[)}]+$/g, '')).filter(Boolean)
  const found = all.findIndex(w => !w.includes('=') && program.test(w.split(/[\\/]/).pop() ?? ''))
  return found < 0 ? [] : all.slice(found + 1)
}

/** Whether `word` is the variable of a `for` loop of `text` over script files: each turn runs one of them. */
const isLoopFile = (word: string, text: string): boolean => {
  const name = /^\$\{?(\w+)\}?$/.exec(word)?.[1]
  if (name === undefined) return false
  const list = new RegExp(String.raw`(?:^|[;&|(\n])\s*for\s+${name}\s+in\s+([^;\n]*)`).exec(text)?.[1]
  return list !== undefined && /\.[cm]?[jt]sx?(?![\w/\\.])/i.test(list)
}

const isOneFile = (files: readonly string[], one: RegExp, text: string): boolean =>
  files.length === 1 && (one.test(files[0] as string) || isLoopFile(files[0] as string, text))

/** Where the first positional argument of `args` is: past flags, their values and redirects; the end when there is none. */
const firstFile = (args: readonly string[], valued: ReadonlySet<string>): number => {
  for (let i = 0; i < args.length; i++) {
    const word = args[i] as string
    if (word === '--' || positionals(args.slice(i, i + 1), valued).length > 0) return i
    if ((valued.has(word) && args[i + 1]?.startsWith('-') === false) || /^\d*(?:>>?|<)$/.test(word)) i++
  }
  return args.length
}

const NODE_VALUED = words(
  '-r --require --import --loader --experimental-loader --env-file --env-file-if-exists -C --conditions --title --input-type --tsconfig '
  + '--experimental-config-file --test-concurrency --test-name-pattern --test-skip-pattern --test-reporter --test-reporter-destination '
  + '--test-timeout --test-shard --test-coverage-include --test-coverage-exclude --test-coverage-lines --test-coverage-branches '
  + '--test-coverage-functions --test-global-setup --test-isolation --test-random-seed --test-rerun-failures')

/** Not Node's test runner (no `--test` before the script), or a run of one test file. */
const nodeFree = (segment: string, text: string): boolean => {
  const args = argsAfter(segment, /^(?:node|tsx)(?:\.exe|\.cmd|\.ps1)?$/i)
  const flag = args.indexOf('--test')
  if (flag < 0) return true
  const before = args.slice(0, flag)
  // A script (or code to evaluate) ahead of the flag: `--test` is then its argument.
  if (positionals(before, NODE_VALUED).length > 0 || before.some(w => /^(?:-e|-p|--eval|--print)$/.test(w))) return true
  return isOneFile(positionals(args.slice(flag + 1), NODE_VALUED), SCRIPT_FILE, text)
}

/** The part of a `node --test` command whose flags Node reads: what stands before the first file. */
export const nodeOptions = (segment: string): string => {
  const args = argsAfter(segment, /^(?:node|tsx)(?:\.exe|\.cmd|\.ps1)?$/i)
  return args.slice(0, firstFile(args, NODE_VALUED)).join(' ')
}

/** A runner read after its program (and subcommand): a listing, or one file. */
const oneFile = (program: RegExp, sub: string | undefined, valued: ReadonlySet<string>, one: RegExp) => (segment: string, text: string): boolean => {
  const args = argsAfter(segment, program)
  const rest = sub === undefined ? args : args.slice(args.indexOf(sub) + 1)
  return rest.includes('--list') || rest.includes('--listTests') || rest.includes('--showConfig') || isOneFile(positionals(rest, valued), one, text)
}

const JEST_VALUED = words('-t --testNamePattern -c --config -w --maxWorkers --rootDir --reporters --testTimeout --testEnvironment --selectProjects --shard --coverageDirectory --testPathPattern --testPathPatterns')
const VITEST_VALUED = words('-t --testNamePattern -c --config -r --root --dir --reporter --project --environment --pool --maxWorkers --minWorkers --shard --outputFile --testTimeout')
const PLAYWRIGHT_VALUED = words('-g --grep --grep-invert -c --config --project --reporter -j --workers --retries --timeout --output --shard --max-failures --repeat-each --trace')
const DENO_VALUED = words('-c --config --filter --import-map --reporter --junit-path --ignore')
const UNITTEST_VALUED = words('-k')

/** A runner: where its command starts, its label, and which of its forms are free. */
export type Runner = { pattern: string; label: string; free: (segment: string, text: string) => boolean }

export const RUNNERS: readonly Runner[] = [
  { pattern: String.raw`${at('node|tsx')}(?=\s)`, label: 'node --test', free: nodeFree },
  { pattern: String.raw`${at('jest')}(?![\w.-])`, label: 'jest', free: oneFile(/^jest(?:\.cmd|\.ps1)?$/i, undefined, JEST_VALUED, SCRIPT_FILE) },
  { pattern: String.raw`${at('vitest')}\s+run(?![\w-])`, label: 'vitest run', free: oneFile(/^vitest(?:\.cmd|\.ps1)?$/i, 'run', VITEST_VALUED, SCRIPT_FILE) },
  { pattern: String.raw`${at('playwright')}\s+test(?![\w-])`, label: 'playwright test', free: oneFile(/^playwright(?:\.cmd|\.ps1)?$/i, 'test', PLAYWRIGHT_VALUED, SCRIPT_FILE) },
  { pattern: String.raw`${at('deno')}\s+test(?![\w-])`, label: 'deno test', free: oneFile(/^deno(?:\.exe)?$/i, 'test', DENO_VALUED, SCRIPT_FILE) },
  { pattern: String.raw`${at(String.raw`python[\d.]*|py`)}\s+(?:-\S+\s+)*-m\s+unittest(?![\w.-])`, label: 'unittest', free: oneFile(/^(?:python[\d.]*|py)(?:\.exe)?$/i, 'unittest', UNITTEST_VALUED, PYTHON_ONE) },
]
