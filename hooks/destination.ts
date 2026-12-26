// Which folders a Cargo build writes to, for the free space check. Only what can be read without guessing: `cargo build`
// and `cargo test` run directly or after plain `cd` and CARGO_TARGET_DIR settings. Anything else on the line before the
// build (another program, another shell, a variable) means the text does not tell, so no folder is given. Pure.

export type Where = { command: string; cwd: string; isWindows: boolean }

/** CARGO_TARGET_DIR and CARGO_BUILD_TARGET_DIR as the session's environment has them. */
export type CargoEnv = { targetDir?: string; buildTargetDir?: string }

/** A folder a build writes to; `project` is the folder the build runs in when no option or variable names the target folder. */
export type Written = { target: string; project?: string }

/** One simple command: its words with quotes removed, and whether what follows it still runs in the same shell state. */
type Segment = { words: string[]; ends: boolean; /** What follows is `||`. */ or?: boolean }

/** The simple commands of a line; undefined when it cannot be split: an open quote or a here-document. */
function split(command: string, isWindows: boolean): Segment[] | undefined {
  const text = command.replace(/\r\n/g, '\n').replace(/[\\`]\n/g, ' ')
  if (text.includes('<<')) return undefined
  const segments: Segment[] = []
  let words: string[] = [], word = '', has = false, redirected = false
  const endWord = () => {
    if (!has) return
    if (!redirected) words.push(word)
    redirected = false
    word = ''
    has = false
  }
  const endSegment = (ends: boolean, or = false) => {
    endWord()
    if (words.length > 0) segments.push({ words, ends, ...(or ? { or } : {}) })
    words = []
    redirected = false
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string
    if (c === '"' || c === "'") {
      has = true
      for (i++; i < text.length && text[i] !== c; i++) {
        if (!isWindows && c === '"' && text[i] === '\\' && /["\\]/.test(text[i + 1] ?? '')) i++
        word += text[i]
      }
      if (i >= text.length) return undefined
    } else if (!isWindows && c === '\\') {
      has = true
      word += text[++i] ?? ''
    } else if (c === '#' && !has) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++
    } else if (c === '>' || c === '<' || (c === '&' && text[i + 1] === '>')) {
      // A redirect, its descriptor and its target are no words of the command.
      if (/^[0-9*]$/.test(word)) { word = ''; has = false }
      endWord()
      while (/[>&]/.test(text[i + 1] ?? '')) i++
      redirected = true
    } else if (c === ' ' || c === '\t') {
      endWord()
    } else if (c === ';' || c === '\n') {
      endSegment(false)
    } else if (c === '&' && text[i + 1] === '&') {
      endSegment(false)
      i++
    } else if (c === '|' || c === '&') {
      // After a pipe, `||` or `&` the folder and the variables are not certain.
      endSegment(true, c === '|' && text[i + 1] === '|')
    } else {
      has = true
      word += c
    }
  }
  endSegment(false)
  return segments
}

/** A word whose value the text does not tell: a variable, a substitution, a block, an escape, the home folder. */
const UNREADABLE = /[$`(){}^]|%\w+%|^[~@]/

/** `p` as an absolute local path, seen from the folder `base`; undefined when it cannot be told. */
function resolve(p: string, base: string | undefined, isWindows: boolean): string | undefined {
  // `-`, devices, `host:path` and `Env:` drives are no local folder.
  if (!p || UNREADABLE.test(p) || /^(?:-|nul:?|\/dev\/.*)$/i.test(p) || /^[^\\/]{2,}:/.test(p)) return undefined
  if (/^[A-Za-z]:/.test(p)) return /^.:[\\/]/.test(p) ? p : undefined
  if (isWindows && /^\\(?!\\)/.test(p)) {
    const on = /^[A-Za-z]:/.exec(base ?? '')
    return on ? `${on[0]}${p}` : undefined
  }
  if (/^[\\/]/.test(p)) return p
  if (!base) return undefined
  const joined = `${base.replace(/[\\/]+$/, '')}/${p}`
  if (isWindows) return joined
  const names: string[] = []
  for (const name of joined.split('/')) {
    if (name === '..') names.pop()
    else if (name && name !== '.') names.push(name)
  }
  return `/${names.join('/')}`
}

const CD = /^(?:cd|chdir|set-location|sl)$/i
/** Options that move the project or the target folder in ways not read here. */
const ELSEWHERE = /^(?:--manifest-path|--config|-C|-Z)(?:=|$|\S)/

/** The target folder a `cargo build` or `test` names: null when it names none, undefined when it cannot be told. */
function targetOption(args: readonly string[]): string | null | undefined {
  let target: string | null = null
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    const a = args[i] as string
    if (UNREADABLE.test(a) || ELSEWHERE.test(a)) return undefined
    if (a === '--target-dir') target = args[++i] ?? ''
    else if (a.startsWith('--target-dir=')) target = a.slice('--target-dir='.length)
  }
  return target
}

/** `p` and its parents up to the root, with `.` and `..` folded. */
export function ancestors(p: string): string[] {
  const root = /^(?:[A-Za-z]:)?[\\/]*/.exec(p)?.[0] ?? ''
  const names: string[] = []
  for (const name of p.slice(root.length).split(/[\\/]+/)) {
    if (name === '..') names.pop()
    else if (name && name !== '.') names.push(name)
  }
  const top = `${root.replace(/[\\/]+$/, '')}/`
  return [...names.map((_, i) => top + names.slice(0, names.length - i).join('/')), top]
}

/**
 * The folders whose volumes the Cargo builds of a command write to: `--target-dir`, else CARGO_TARGET_DIR as the line or
 * the environment sets it, else `target` in the folder the build runs in.
 */
export function writtenPaths(w: Where, env: CargoEnv): Written[] {
  const { isWindows } = w
  const written: Written[] = []
  let base: string | undefined = w.cwd || undefined
  /** CARGO_TARGET_DIR as the line has set it so far. */
  let exported: string | undefined
  for (const { words, ends } of split(w.command, isWindows) ?? []) {
    const powershell = /^\$env:CARGO_TARGET_DIR\0?=\0?([^\0]+)$/i.exec(words.join('\0'))
    const exports = words[0] === 'export' && words.length === 2 ? /^CARGO_TARGET_DIR=(.*)$/.exec(words[1] as string) : null
    const at = words.findIndex(x => !/^\w+=/.test(x))
    const prefixes = words.slice(0, at)
    const program = words[at]
    if (powershell || exports) {
      exported = (powershell ?? exports)?.[1]
    } else if (program !== undefined && CD.test(program)) {
      const to = words.slice(at + 1).filter(x => !(x.length > 1 && x.startsWith('-')) && !(isWindows && /^\/d$/i.test(x)))
      base = to.length === 1 ? resolve(to[0] as string, base, isWindows) : undefined
    } else if (program === 'cargo') {
      const rest = words.slice(at + 1)
      const [verb, ...args] = rest[0]?.startsWith('+') ? rest.slice(1) : rest
      // Cleaning frees space: a line that does it is never refused.
      if (verb === 'clean') return []
      if ((verb === 'build' || verb === 'test') && !args.some(a => /^(?:-h|--help|--version)$/.test(a))) {
        const option = targetOption(args)
        const prefix = prefixes.find(p => p.startsWith('CARGO_TARGET_DIR='))?.slice('CARGO_TARGET_DIR='.length)
        const named = option ?? prefix ?? exported ?? env.targetDir
        // Another CARGO_HOME holds other configuration files than the ones looked at.
        const moved = env.buildTargetDir !== undefined || prefixes.some(p => /^CARGO_(?:BUILD_TARGET_DIR|HOME)=/.test(p))
        if (option !== undefined && named !== undefined) {
          const target = resolve(named, base, isWindows)
          if (target) written.push({ target })
        } else if (option !== undefined && !moved && base) written.push({ target: `${base.replace(/[\\/]+$/, '')}/target`, project: base })
      }
    } else {
      // Any other command may change the folder, the variables or the shell: nothing after it is read.
      break
    }
    if (ends) break
  }
  return written
}

/** Builtins that only set or print: where they run says nothing about the folder a job runs in. */
const NEUTRAL = /^(?:export|set|unset|echo|printf|true|:|exit|return|Write-Host|Write-Output)$/i
const LEAVES = /^(?:exit|return|die|throw)$/i

/**
 * The folders the commands of a line run in, seen from the shell's folder `cwd`, following plain `cd`, `pushd` and
 * `Set-Location`. Undefined when that cannot be told: a here-document or open quote, `popd`, a subshell or block, a `cd`
 * to a variable or a substitution.
 */
export function runFolders(command: string, cwd: string, isWindows: boolean): string[] | undefined {
  const segments = split(command, isWindows)
  if (!segments || !cwd) return undefined
  let base: string = cwd
  const folders = new Set<string>()
  for (let i = 0; i < segments.length; i++) {
    const { words, ends, or } = segments[i] as Segment
    const at = words.findIndex(x => !/^\w+=/.test(x))
    const program = words[at]
    if (program === undefined || /^\$(?:env:)?\w+=/i.test(program) || (/^\$(?:env:)?\w+$/i.test(program) && words[at + 1] === '=')) continue
    if (CD.test(program) || /^(?:pushd|push-location)$/i.test(program)) {
      // In a pipe or behind `&` the change stays in its subshell.
      if (ends && !or) continue
      const to = words.slice(at + 1).filter(x => !(x.length > 1 && x.startsWith('-')) && !(isWindows && /^\/d$/i.test(x)))
      const next = to.length === 1 ? resolve(to[0] as string, base, isWindows) : undefined
      if (next === undefined) return undefined
      // `cd x || something` goes on where it was when the cd fails, unless that something leaves.
      if (or && !LEAVES.test(segments[i + 1]?.words[0] ?? '')) folders.add(base)
      base = next
      continue
    }
    if (/^(?:popd|pop-location|source|\.)$/i.test(program) || /^[({]|^(?:case|function)$/.test(program)) return undefined
    if (!NEUTRAL.test(program)) folders.add(base)
  }
  return folders.size > 0 ? [...folders] : [base]
}
