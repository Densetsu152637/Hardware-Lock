// What a Python or Node program given to the interpreter on standard input starts. Text that the program only edits or
// writes is no command; where the program cannot be read for certain, the answer is null and its whole text counts. Pure.

export type Language = 'python' | 'node'

/** Python modules that start no process by themselves (`os` and `subprocess` are looked at call by call). */
const PYTHON_MODULES = new Set(('argparse ast base64 bisect codecs collections contextlib copy csv dataclasses datetime decimal difflib enum errno ' +
  'filecmp fnmatch fractions functools glob gzip hashlib heapq html io itertools json logging math mmap operator os pathlib pprint random re shlex ' +
  'shutil sqlite3 stat statistics string struct subprocess sys tarfile tempfile textwrap time tomllib traceback typing unicodedata urllib uuid xml yaml zipfile zlib').split(' '))
const NODE_MODULES = new Set(['fs', 'fs/promises', 'path', 'util', 'os', 'url', 'crypto'])
/** Anything by which a Node program may start a process or run text. */
const NODE_STARTS = /child_process|\bBun\b|\bDeno\b|\beval\b|\bFunction\s*\(|process\s*\.\s*(?:binding|dlopen)|\$`|\bimport\s*\(|\brequire\s*(?!\(\s*['"])[^\s'"]|\bexeca\b|\bzx\b/

const PYTHON_CALL = String.raw`(?:subprocess\s*\.\s*(?:run|Popen|call|check_call|check_output|getoutput|getstatusoutput)|os\s*\.\s*(?:system|popen|startfile|exec\w*|spawn\w*|posix_spawn\w*))\s*\(`
/** Run text or look names up at run time. */
const PYTHON_DYNAMIC = /(?<![\w.])(?:eval|exec|compile|__import__|getattr|globals|locals|vars)\s*\(|__builtins__|__dict__|\bimportlib\b|\bsys\s*\.\s*modules\b/

/** Programs whose own arguments are never run as commands. */
const HARMLESS = /^(?:git|gh|rg|grep|ls|cat|where|which)(?:\.exe)?$/i
const SHELL = /^(?:.*[\\/])?(?:bash|sh|zsh|dash|ksh|pwsh|powershell|cmd)(?:\.exe)?$/i
/** A script the program may itself have written: what it runs is in the program's text. */
const SCRIPT = /^\.{1,2}[\\/]|\.(?:sh|bash|ps1|bat|cmd|py|js|mjs|ts)$/i
/** A shell's option that is followed by the command text. */
const COMMAND_OPTION = /^(?:-[a-z]*c|-command|\/[ck])$/i
/** Arguments by which a program that otherwise runs nothing runs one of them. */
const RUNS_ARGUMENT = /(?:^|\s)(?:bisect\s+run|submodule\s+foreach|filter-branch|-x|--exec(?:=|\s|-path|$)|--pre(?:=|\s|$)|alias\.|!)|\brebase\b.*\s-[a-z]*x/
/** Call arguments that hand the program text or another program to run. */
const FEEDS = /^(?:input|stdin|executable|args)\s*=|^\*/

/** Whether `words` may run something this reading of them does not show. */
const hides = (words: readonly string[]): boolean => {
  const [first = '', ...rest] = words
  if (rest.some(w => SHELL.test(w))) return true
  // A shell given no command text reads it from somewhere else.
  if (SHELL.test(first) && !rest.some(w => COMMAND_OPTION.test(w))) return true
  const program = /^(?:.*[\\/])?(git|rg|gh)(?:\.exe)?$/i.exec(first)?.[1]?.toLowerCase()
  // A search preprocessor, a configuration value that names a command, a shell alias.
  if (program === 'rg') return rest.some(w => /^--pre(?:=|$)/.test(w))
  if (program === 'gh') return rest[0] === 'alias' && rest.some(w => w.startsWith('!'))
  return program === 'git' && (RUNS_ARGUMENT.test(rest.join(' ')) || rest.some(w => /^(?:core|pager|diff|merge|filter|credential|sequence|gpg)\.[\w.-]+=/i.test(w)))
}

type Text = { value: string; isFormatted: boolean }

/** The program with every string literal replaced by `\u0001<index>\u0001` and comments removed; null when a string is open. */
function lift(body: string): { code: string; texts: Text[] } | null {
  const texts: Text[] = []
  let code = ''
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string
    if (c === '#') {
      while (i + 1 < body.length && body[i + 1] !== '\n') i++
      continue
    }
    if (c !== '"' && c !== "'") { code += c; continue }
    const prefix = /(?<![\w])[rRbBuUfF]{1,2}$/.exec(code)?.[0] ?? ''
    if (prefix) code = code.slice(0, -prefix.length)
    const quote = body.startsWith(c.repeat(3), i) ? c.repeat(3) : c
    const from = i + quote.length
    let j = from
    while (j < body.length && !body.startsWith(quote, j)) {
      if (quote.length === 1 && body[j] === '\n') return null
      j += body[j] === '\\' ? 2 : 1
    }
    if (j >= body.length) return null
    const raw = body.slice(from, j)
    const value = /r/i.test(prefix) ? raw : raw.replace(/\\([\\'"nt\n])/g, (_, e: string) => (e === 'n' || e === 't' ? ' ' : e === '\n' ? '' : e))
    code += `\u0001${texts.push({ value, isFormatted: /f/i.test(prefix) }) - 1}\u0001`
    i = j + quote.length - 1
  }
  return { code, texts }
}

/** The items of the list or tuple that opens at `code[at]`, and where it ends; null when it is not closed. */
function items(code: string, at: number): { parts: string[]; end: number } | null {
  const parts: string[] = []
  let depth = 0, from = at + 1
  for (let i = at; i < code.length; i++) {
    const c = code[i] as string
    if ('([{'.includes(c)) depth++
    else if (')]}'.includes(c)) depth--
    if (depth === 0) {
      parts.push(code.slice(from, i))
      return { parts: parts.map(p => p.trim()).filter(p => p !== ''), end: i + 1 }
    }
    if (depth === 1 && c === ',') { parts.push(code.slice(from, i)); from = i + 1 }
  }
  return null
}

/** The command line a call whose argument starts at `at` runs; null when the text does not tell it. */
function commandOf(code: string, at: number, texts: readonly Text[], strip: (command: string) => string): string | null {
  const literal = (part: string): string | null => {
    const m = /^\u0001(\d+)\u0001$/.exec(part)
    const t = m ? texts[Number(m[1])] : undefined
    return t && !(t.isFormatted && t.value.includes('{')) ? t.value : null
  }
  // The whole call: what else it is given decides what the first argument means.
  const call = items(code, at - 1)
  if (!call) return null
  const extras = call.parts.slice(1)
  if (extras.some(p => FEEDS.test(p))) return null
  const inShell = extras.some(p => /^shell\s*=(?!\s*False\b)/.test(p))
  const rest = code.slice(at)
  const start = at + rest.length - rest.trimStart().length
  const single = /^\u0001\d+\u0001/.exec(code.slice(start))?.[0]
  let words: string[], end: number, line: string | undefined
  if (single) {
    const value = literal(single)
    if (value === null) return null
    words = value.trim().split(/\s+/)
    line = strip(value)
    end = start + single.length
  } else {
    const list = code[start] === '[' || code[start] === '(' ? items(code, start) : null
    const first = list ? literal(list.parts[0] ?? '') : null
    if (!list || first === null || inShell) return null
    const values = list.parts.map(literal)
    if (values.includes(null) && !HARMLESS.test(first)) return null
    words = values.map(v => v ?? '_')
    // An argument with spaces is one word here, so what a wrapper in front would make of it is not shown.
    if (!SHELL.test(first) && !HARMLESS.test(first) && words.some(w => /\s/.test(w))) return null
    line = (SHELL.test(first) ? words : words.map(w => w.replace(/\s+/g, '_'))).join(' ')
    end = list.end
  }
  if (!/^\s*[,)]/.test(code.slice(end))) return null
  if (hides(words)) return null
  return words.some(w => SCRIPT.test(w)) && !HARMLESS.test(words[0] ?? '') ? null : line
}

function pythonCalls(body: string, strip: (command: string) => string): string[] | null {
  const lifted = lift(body)
  if (!lifted) return null
  const { texts } = lifted
  // An f-string that calls something inside its braces.
  if (texts.some(t => t.isFormatted && /\{[^{}]*\(/.test(t.value))) return null
  let known = true
  const code = lifted.code.replace(/(^|[;\n:])([ \t]*)(?:from[ \t]+([\w.]+)[ \t]+import[ \t]+([^;\n]+)|import[ \t]+([^;\n]+))/g,
    (_, sep: string, space: string, from: string | undefined, names: string | undefined, list: string | undefined) => {
      if (from !== undefined) {
        const root = from.split('.')[0] as string
        if (!PYTHON_MODULES.has(root) || root === 'subprocess' || (root === 'os' && from === 'os' && !/^(?:path|sep|environ)(?:\s*,\s*(?:path|sep|environ))*\s*$/.test(names ?? ''))) known = false
      } else {
        for (const name of (list ?? '').split(',')) {
          const [module = '', as] = name.trim().split(/\s+as\s+/)
          const root = module.split('.')[0] as string
          if (!PYTHON_MODULES.has(root) || (as !== undefined && (root === 'os' || root === 'subprocess'))) known = false
        }
      }
      return `${sep}${space}`
    })
  if (!known || PYTHON_DYNAMIC.test(code)) return null
  // Every use of `subprocess` and `os` is one that is understood: a call, a constant, or an attribute that starts nothing.
  if (new RegExp(String.raw`\bsubprocess\b(?!\s*\.\s*(?:PIPE|STDOUT|DEVNULL|CalledProcessError|TimeoutExpired)\b)(?!\s*\.\s*(?:run|Popen|call|check_call|check_output|getoutput|getstatusoutput)\s*\()`).test(code)) return null
  if (/(?<![\w.])os\b(?!\s*\.)|\bos\s*\.\s*(?:system|popen|startfile|exec\w*|spawn\w*|posix_spawn\w*)\b(?!\s*\()/.test(code)) return null
  const lines: string[] = []
  for (const m of code.matchAll(new RegExp(PYTHON_CALL, 'g'))) {
    if (/\b(?:exec|spawn|posix_spawn)\w*\s*\($/.test(m[0]) && m[0].startsWith('os')) return null
    const line = commandOf(code, m.index + m[0].length, texts, strip)
    if (line === null) return null
    lines.push(line)
  }
  return lines
}

function nodeCalls(body: string): string[] | null {
  if (NODE_STARTS.test(body)) return null
  const modules = [...body.matchAll(/(?:\brequire\s*\(\s*|\bfrom\s+|^\s*import\s+)['"]([^'"]+)['"]/gm)].map(m => (m[1] as string).replace(/^node:/, ''))
  return modules.every(m => NODE_MODULES.has(m)) ? [] : null
}

/**
 * The command lines a program starts, empty when it starts none; null when that cannot be told for certain. `strip`
 * removes the prose from a command line given to a shell.
 */
export const programCalls = (body: string, language: Language, strip: (command: string) => string): string[] | null =>
  language === 'python' ? pythonCalls(body, strip) : nodeCalls(body)
