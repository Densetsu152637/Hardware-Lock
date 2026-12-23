import { classify } from './resources'
import type { Rules } from './resources'
import { extractPaths } from './disks'

// Which paths a command writes to, for the free space check. A job is judged only by what its text clearly says it writes to:
// a copy, archive or clone by its destination, a build by the folder it runs in or the project it names (and
// CARGO_TARGET_DIR when the line sets it). What the text does not tell is left out, so nothing is refused for it. Pure.

export type Where = { command: string; cwd: string; isWindows: boolean; rules: Rules; builds: boolean }

/** One simple command: its text, its words with quotes removed, and the file its output is redirected to. */
type Segment = { raw: string; words: string[]; out?: string; pipeline: number }
type Part = Segment | '(' | ')'

/** A copy, archive or clone: the destination as written (`.` for the current folder), or `>` when it goes to standard output; none when nothing local is written. */
type Transfer = { to?: string; stdout?: boolean; from?: string }

/** Data fed to `cat` or `tee` through a here-document is not commands. */
const DATA_HEREDOC = /^([^\n]*\b(?:cat|tee)\b[^\n]*<<-?[ \t]*(['"]?)(\w+)\2[^\n]*)\n[\s\S]*?\n[ \t]*\3(?=\n|$)/gm

function split(command: string, isWindows: boolean): Part[] {
  const text = command.replace(/\r\n/g, '\n').replace(DATA_HEREDOC, '$1').replace(/[\\`]\n/g, ' ')
  const parts: Part[] = []
  let words: string[] = [], word = '', has = false, start = 0, pipeline = 0
  let out: string | undefined
  /** Per open brace: whether it opens a block (`try {`, `{cp`), not `${a}`, `@{u}`, `{}` or `{a,b}`. */
  const braces: boolean[] = []
  /** What the next word is: a redirect target, or one to drop. */
  let next: 'out' | 'drop' | undefined
  const endWord = () => {
    if (!has) return
    if (next === 'out') out = word
    else if (!next) words.push(word)
    next = undefined
    word = ''
    has = false
  }
  const endSegment = (at: number, piped: boolean) => {
    endWord()
    if (words.length > 0 || out !== undefined) parts.push({ raw: text.slice(start, at).trim(), words, out, pipeline })
    words = []
    out = undefined
    next = undefined
    start = at + 1
    if (!piped) pipeline++
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string
    if (c === '"' || c === "'") {
      has = true
      for (i++; i < text.length && text[i] !== c; i++) {
        if (!isWindows && c === '"' && text[i] === '\\' && /["\\]/.test(text[i + 1] ?? '')) i++
        word += text[i]
      }
    } else if (!isWindows && c === '\\') {
      has = true
      word += text[++i] ?? ''
    } else if (c === '#' && !has) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++
    } else if (c === '>' || c === '<') {
      // `2>file` and `2>&1` are not the output of the job.
      const fd = /^[2-9*]$/.test(word)
      if (/^[0-9*&]$/.test(word)) { word = ''; has = false }
      endWord()
      while (text[i + 1] === '>') i++
      if (text[i + 1] === '&') { i++; next = 'drop' } else next = c === '>' && !fd ? 'out' : 'drop'
    } else if (c === ' ' || c === '\t') {
      endWord()
    } else if (c === '|') {
      const or = text[i + 1] === '|'
      endSegment(i, !or)
      if (or) start = ++i + 1
    } else if (c === ';' || c === '\n' || c === '&') {
      endSegment(i, false)
    } else if (c === '{') {
      const block = !/[$@]$/.test(word) && !/^\{[^\s;{]*\}/.test(text.slice(i))
      braces.push(block)
      if (block) endSegment(i, true)
      else { has = true; word += c }
    } else if (c === '}') {
      if (braces.pop() ?? true) endSegment(i, true)
      else { has = true; word += c }
    } else if (c === '(' || c === ')') {
      endSegment(i, true)
      parts.push(c)
    } else {
      has = true
      word += c
    }
  }
  endSegment(text.length, false)
  return parts
}

/** A word whose value the text does not tell: a variable, a substitution, the home folder, a placeholder. */
const UNREADABLE = /[$`{}]|%\w+%|^[~@]/
/** Somewhere that takes no disk space. */
const NOWHERE = /^(?:-|nul:?|\/dev\/.*)$/i

/** `p` as an absolute local path, seen from the folder `base`; undefined when it cannot be told or is not a local file. */
function resolve(p: string, base: string | undefined, isWindows: boolean): string | undefined {
  if (!p || UNREADABLE.test(p) || NOWHERE.test(p) || /^[^\\/]{2,}:/.test(p)) return undefined
  const drive = /^[A-Za-z]:/.exec(p)
  if (drive) return /^.:[\\/]/.test(p) ? p : `${drive[0]}/${p.slice(2)}`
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

/** The words that are not options; `valued` are the options whose value is the next word. */
function operands(words: readonly string[], valued: RegExp, isSwitch: (w: string) => boolean = w => w.length > 1 && w.startsWith('-')): string[] {
  const out: string[] = []
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string
    if (w === '--') return [...out, ...words.slice(i + 1)]
    if (valued.test(w)) i++
    else if (!isSwitch(w)) out.push(w)
  }
  return out
}

/** A robocopy or xcopy switch (`/E`, `/XD`, `/e/y`, `-y`), not the Git Bash path `/c/dir`. */
const isWindowsSwitch = (w: string): boolean => w.startsWith('-') || (w.startsWith('/') && (!/^\/[A-Za-z]\//.test(w) || /^\/[A-Za-z](?:\/[A-Za-z]{1,2})+$/.test(w)))

/** The value of the option `name`: `-o dir`, `-odir`, `--output=dir`. */
function valueOf(words: readonly string[], name: RegExp): string | undefined {
  for (let i = 0; i < words.length; i++) {
    const m = name.exec(words[i] as string)
    if (m) return m[1] || words[i + 1]
  }
  return undefined
}

const PS_VALUED = /^-(?:pa|lit|dest|fil|inc|exc|err|ea$|cred|comp|warn|toses|froms)[a-z]*$/i

/** Copy-Item, Compress-Archive, Expand-Archive: -Destination(Path), else the second positional (the first when the source is named). */
function powershell(words: readonly string[], otherwise: string | undefined): Transfer {
  const named = valueOf(words, /^-dest[a-z]*(?::(.*))?$/i)
  if (named !== undefined) return { to: named }
  // `a, b` is one list of sources.
  const joined = words.reduce<string[]>((all, w) => (all.length > 0 && (all[all.length - 1] as string).endsWith(',') ? [...all.slice(0, -1), all[all.length - 1] + w] : [...all, w]), [])
  const args = operands(joined, PS_VALUED)
  const sourceNamed = words.some(w => /^-(?:path|lit)/i.test(w))
  return { to: args[sourceNamed ? 0 : 1] ?? otherwise }
}

const RSYNC_VALUED = /^(?:-[efTB]|--(?:exclude|include|filter|exclude-from|include-from|rsh|log-file|rsync-path|temp-dir|bwlimit|port|password-file|chmod|chown|max-size|min-size|timeout))$/

function copy(program: string, words: readonly string[]): Transfer {
  // Listing and dry runs write nothing.
  if ((program === 'robocopy' || program === 'xcopy') && words.some(w => /^\/l$/i.test(w))) return {}
  if (program === 'rsync' && words.some(w => /^(?:--dry-run|--list-only|-[A-Za-z]*n[A-Za-z]*)$/.test(w))) return {}
  if (program === 'robocopy') return { to: operands(words, /(?!)/, isWindowsSwitch)[1] }
  if (program === 'xcopy') return { to: operands(words, /(?!)/, isWindowsSwitch)[1] ?? '.' }
  if (program === 'rsync') {
    const args = operands(words, RSYNC_VALUED)
    return { to: args.length > 1 ? args[args.length - 1] : undefined }
  }
  if (program === 'copy-item' || program === 'cpi' || words.some(w => /^-(?:rec|dest|path|lit|force)/i.test(w))) return powershell(words, '.')
  const target = valueOf(words, /^(?:-[A-Za-z]*t|--target-directory(?:=(.*))?)$/)
  if (target !== undefined) return { to: target }
  const args = operands(words, /^(?:-S|--suffix)$/)
  return { to: args.length > 1 ? args[args.length - 1] : undefined }
}

function tar(words: readonly string[]): Transfer {
  let mode: 'write' | 'read' | 'list' | undefined, file: string | undefined, folder: string | undefined, stdout = false
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string
    const long = /^--([a-z-]+)(?:=(.*))?$/.exec(w)
    if (long) {
      const [, name, value] = long
      if (name === 'create' || name === 'append' || name === 'update') mode = 'write'
      else if (name === 'extract' || name === 'get') mode = 'read'
      else if (name === 'list') mode = 'list'
      else if (name === 'to-stdout') stdout = true
      else if (name === 'file') file = value ?? words[++i]
      else if (name === 'directory') folder = value ?? words[++i]
      continue
    }
    // `-czf`, or the old form without a dash as the first word.
    const bundle = w.startsWith('-') ? w.slice(1) : i === 0 ? w : undefined
    if (bundle === undefined) continue
    for (let k = 0; k < bundle.length; k++) {
      const letter = bundle[k] as string
      if ('cru'.includes(letter)) mode = 'write'
      else if (letter === 'x') mode = 'read'
      else if (letter === 't') mode = 'list'
      else if (letter === 'O') stdout = true
      else if (letter === 'f' || letter === 'C') {
        const attached = w.startsWith('-') ? bundle.slice(k + 1) : ''
        const value = attached || words[++i]
        if (letter === 'f') file = value
        else folder = value
        if (attached) break
      }
    }
  }
  if (mode === 'write') return file === undefined || file === '-' ? { stdout: true } : { to: file, from: folder }
  if (mode === 'read') return stdout ? { stdout: true } : { to: folder ?? '.' }
  return {}
}

function sevenZip(words: readonly string[]): Transfer {
  const [verb, archive] = operands(words, /(?!)/)
  if (verb === 'x' || verb === 'e') return words.includes('-so') ? { stdout: true } : { to: valueOf(words, /^-o(.+)$/) ?? '.' }
  if (verb === 'a' || verb === 'u' || verb === 'd' || verb === 'rn') return words.includes('-so') ? { stdout: true } : { to: archive }
  return {}
}

function unzip(words: readonly string[]): Transfer {
  if (words.some(w => /^-[A-Za-z]*[lvtZ]/.test(w))) return {}
  if (words.some(w => /^-[A-Za-z]*[pc]/.test(w))) return { stdout: true }
  return { to: valueOf(words, /^-d(.*)$/) ?? '.' }
}

function zip(words: readonly string[]): Transfer {
  const archive = operands(words, /^(?:-b|-P|-n|-t|-tt)$/)[0]
  return archive === '-' ? { stdout: true } : { to: archive }
}

function gitClone(words: readonly string[]): Transfer | undefined {
  let from: string | undefined
  let i = 0
  for (; i < words.length && (words[i] as string).startsWith('-'); i++) {
    if (words[i] === '-C') from = words[++i]
    else if (words[i] === '-c') i++
  }
  if (words[i] !== 'clone') return undefined
  const args = operands(words.slice(i + 1), /^(?:-[bocju]|--(?:branch|depth|origin|reference|reference-if-able|config|jobs|filter|template|upload-pack|separate-git-dir|shallow-since|shallow-exclude|server-option|bundle-uri))$/)
  return { to: args[1] ?? '.', from }
}

const TRANSFERS: Record<string, (words: string[], program: string) => Transfer | undefined> = {
  robocopy: (w, p) => copy(p, w), xcopy: (w, p) => copy(p, w), rsync: (w, p) => copy(p, w), cp: (w, p) => copy(p, w),
  cpi: (w, p) => copy(p, w), 'copy-item': (w, p) => copy(p, w), tar: w => tar(w), '7z': w => sevenZip(w), '7za': w => sevenZip(w),
  unzip: w => unzip(w), zip: w => zip(w), git: w => gitClone(w),
  dd: w => { const of = valueOf(w, /^of=(.*)$/); return of === undefined ? { stdout: true } : { to: of } },
  'compress-archive': w => powershell(w, undefined), 'expand-archive': w => powershell(w, '.'),
}

/** Words that run the command that follows them. */
const WRAPPERS = /^(?:sudo|doas|time|nice|ionice|nohup|env|command|stdbuf|timeout|start|cmd|call|xargs|then|do|else|if|!|bash|sh|zsh|pwsh|powershell|wsl|winpty)$/
const SHELL = /^(?:bash|sh|zsh|pwsh|powershell|cmd|wsl)$/
const nameOf = (word: string): string => (word.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '')

/** A shell word that a command follows. */
const KEYWORD = /^(?:then|do|else|elif|if|while|until|!|command|exec)$/

/** The words from the command on: past shell keywords and a PowerShell assignment (`$r =`). */
function unwrap(words: readonly string[]): string[] {
  const list = [...words]
  for (;;) {
    const [first = '', second = ''] = list
    if (KEYWORD.test(first)) list.shift()
    else if (/^\$[\w:.]+$/.test(first) && /^\+?=$/.test(second)) list.splice(0, 2)
    else if (/^\$[\w:.]+\+?=./.test(first)) list[0] = first.slice(first.indexOf('=') + 1)
    else return list
  }
}

/** The options by which a build tool names the folder of the project it builds. */
const PROJECT_OPTIONS: Record<string, RegExp> = {
  cargo: /^--manifest-path(?:=(.*))?$/,
  cmake: /^--build(?:=(.*))?$/,
  make: /^(?:-C(.*)|--directory(?:=(.*))?)$/,
  gmake: /^(?:-C(.*)|--directory(?:=(.*))?)$/,
  ninja: /^-C(.*)$/,
  npm: /^--prefix(?:=(.*))?$/,
  pnpm: /^(?:-C|--dir(?:=(.*))?)$/,
  yarn: /^--cwd(?:=(.*))?$/,
  go: /^-C(?:=(.*))?$/,
  gradle: /^(?:-p|--project-dir(?:=(.*))?)$/,
  gradlew: /^(?:-p|--project-dir(?:=(.*))?)$/,
  mvn: /^(?:-f|--file(?:=(.*))?)$/,
  mvnw: /^(?:-f|--file(?:=(.*))?)$/,
}

/** Build tools that take the project as a plain word, with the options whose value is the next word. */
const PROJECT_WORDS: Record<string, RegExp> = {
  dotnet: /^(?:-[acforv]|--(?:arch|os|output|configuration|framework|runtime|verbosity|filter|logger|settings|results-directory|artifacts-path|diag))$/,
  msbuild: /(?!)/,
  pytest: /^(?:-[ckmnoprW]|--(?:rootdir|config-file|junitxml|maxfail|deselect|ignore|basetemp|log-file|cov|cov-report|override-ini))$/,
}

/** The project folder or manifest a build names, as written. */
function projectOf(words: readonly string[]): string | undefined {
  const named = words.findIndex(w => Object.hasOwn(PROJECT_WORDS, nameOf(w)))
  if (named >= 0) {
    const tool = nameOf(words[named] as string)
    const args = words.slice(named + (tool === 'dotnet' ? 2 : 1))
    return operands(args, PROJECT_WORDS[tool] as RegExp, tool === 'msbuild' ? isWindowsSwitch : undefined)[0]
  }
  const at = words.findIndex(w => Object.hasOwn(PROJECT_OPTIONS, nameOf(w)))
  if (at < 0) return undefined
  const option = PROJECT_OPTIONS[nameOf(words[at] as string)] as RegExp
  const end = words.indexOf('--', at)
  const args = words.slice(at + 1, end < 0 ? undefined : end)
  for (let i = 0; i < args.length; i++) {
    const m = option.exec(args[i] as string)
    if (m) return m[1] || m[2] || args[i + 1]
  }
  return undefined
}

/** The program of a simple command and the words after it: behind assignments and wrappers such as sudo. */
function programOf(all: readonly string[], known: (name: string) => boolean): { name: string; rest: string[] } | undefined {
  const words = unwrap(all)
  const first = words.findIndex(w => !/^\w+=/.test(w))
  if (first < 0) return undefined
  const wrapped = WRAPPERS.test(nameOf(words[first] as string))
  const at = wrapped ? words.findIndex((w, i) => i > first && known(nameOf(w))) : first
  return at < 0 ? undefined : { name: nameOf(words[at] as string), rest: words.slice(at + 1) }
}

/** A command that runs what follows it in a container or on another host: its build does not write to the folder here. */
const ELSEWHERE = /^(?:(?:\w+=\S*|sudo|doas|time|nice|nohup|env|timeout|\d+[smhd]?) +)*(?:ssh|docker|podman|kubectl)(?:\.exe)? /
const CHANGES_FOLDER = /^(?:cd|chdir|pushd|popd|set-location|sl|push-location|pop-location)$/
const isKnown = (name: string): boolean => name in TRANSFERS || CHANGES_FOLDER.test(name) || /^(?:docker|fio|diskspd)$/.test(name)

/** The value a simple command gives CARGO_TARGET_DIR, and whether it stays set for the rest of the line. */
function targetDirOf(words: readonly string[]): { value: string; stays: boolean } | undefined {
  const list = words.filter((x, i) => !(i === 0 && KEYWORD.test(x)))
  const at = list.findIndex(x => /^(?:\$env:)?CARGO_TARGET_DIR(?:=|$)/i.test(x))
  // Only assignments and the words that introduce them come before one.
  if (at < 0 || !list.slice(0, at).every(x => /^(?:\w+=.*|export|set|declare|env|-x)$/.test(x))) return undefined
  const word = list[at] as string, powershell = word.startsWith('$')
  // `X=dir`, or PowerShell's `$env:X = dir` and `$env:X= dir`.
  const attached = word.includes('=') ? word.slice(word.indexOf('=') + 1) : undefined
  const value = attached || (attached === '' ? list[at + 1] : powershell && list[at + 1] === '=' ? list[at + 2] : undefined)
  if (value === undefined) return undefined
  // Exported, or with no program after it, it holds for the commands that follow.
  const stays = powershell || /^(?:export|set|declare)$/.test(list[0] ?? '') || list.slice(at + 1).every(x => /^\w+=/.test(x))
  return { value, stays }
}

/** What a disk job that is neither a build nor a recognised copy clearly writes to, as written; `.` is the folder it runs in. */
function jobTargets(name: string, rest: readonly string[], raw: string, isUser: boolean, isWindows: boolean): string[] {
  const unnamed = extractPaths(raw, isWindows).length === 0 ? ['.'] : []
  // The context is the last word; the engine's own storage is not measured.
  if (name === 'docker') return rest.includes('.') ? ['.'] : rest.slice(-1).filter(x => !x.startsWith('-'))
  if (name === 'diskspd') return rest.slice(-1).filter(x => !isWindowsSwitch(x))
  if (name === 'fio') {
    const named = rest.flatMap(x => /^--(?:filename|directory)=(.+)$/.exec(x)?.[1] ?? [])
    return named.length > 0 ? named : unnamed
  }
  // A user's rule: with a path in it, the text does not tell which one is written.
  return isUser ? unnamed : []
}

/** The paths whose volumes the command writes to. */
export function writtenPaths(w: Where): string[] {
  const { isWindows } = w
  const userRules: Rules = { compiled: w.rules.compiled.filter(r => r.isUser) }
  const written: string[] = []
  const write = (p: string | undefined, base: string | undefined) => {
    const path = p === undefined ? undefined : p === '.' ? base : resolve(p, base, isWindows)
    if (path) written.push(path)
  }
  /** CARGO_TARGET_DIR as the line has set it so far. */
  let target: string | undefined

  const walk = (command: string, from: string | undefined) => {
    let base = from
    const outer: (string | undefined)[] = [], pushed: (string | undefined)[] = []
    const parts = split(command, isWindows)
    parts.forEach((part, index) => {
      if (part === '(') { outer.push(base); return }
      if (part === ')') { base = outer.pop() ?? base; return }
      const assigned = targetDirOf(part.words)
      if (assigned?.stays) target = assigned.value
      const inner = part.words.findIndex((x, i) => /\s/.test(x) && /^(?:-l?c|-command|\/c)$/i.test(part.words[i - 1] ?? '') && part.words.slice(0, i).some(s => SHELL.test(nameOf(s))))
      if (inner >= 0) {
        const outside = target
        target = assigned?.value ?? target
        walk(part.words[inner] as string, base)
        target = outside
        return
      }
      const program = programOf(part.words, isKnown)
      if (program && CHANGES_FOLDER.test(program.name)) {
        const to = operands(program.rest, /(?!)/, x => x.startsWith('-') || (isWindows && /^\/d$/i.test(x)))[0]
        if (/^pop/.test(program.name)) base = pushed.pop()
        else {
          if (/^push/.test(program.name)) pushed.push(base)
          base = to === undefined ? undefined : resolve(to, base, isWindows)
        }
        return
      }
      const cls = classify(part.raw, w.rules, { builds: w.builds })
      if (!cls.wantsDisk) return
      if (cls.wantsCwdDisk) {
        if (ELSEWHERE.test(unwrap(part.words).join(' '))) return
        const project = projectOf(part.words)
        write(project ?? '.', base)
        write(assigned?.value ?? target, base)
        return
      }
      const isUser = classify(part.raw, userRules, { builds: w.builds }).wantsDisk
      const transfer = !isUser && program ? TRANSFERS[program.name]?.(program.rest, program.name) : undefined
      if (!transfer) {
        for (const p of jobTargets(program?.name ?? '', program?.rest ?? [], part.raw, isUser, isWindows)) write(p, base)
        return
      }
      const at = transfer.from === undefined ? base : resolve(transfer.from, base, isWindows)
      // Standard output lands where the pipeline redirects it, if anywhere.
      const to = transfer.stdout
        ? parts.slice(index).find((p): p is Segment => typeof p !== 'string' && p.pipeline === part.pipeline && p.out !== undefined)?.out
        : transfer.to
      // tar -C while creating names the source folder; the archive is still relative to the current one.
      write(to, program?.name === 'tar' && transfer.from !== undefined ? base : at)
    })
  }
  walk(w.command, w.cwd || undefined)
  return [...new Set(written)]
}
