// Test programs that Cargo built, started directly from a `deps` folder, and whether a test run uses the graphics card.
// Pure.

/** A test binary's path: `<build folder>/deps/<name>-<16 hex digits>`, a glob over them, or `./<name>-<hash>` inside that folder. */
const BINARY = /(?:(?:^|[\\/])deps[\\/][\w-]+-(?:[0-9a-f]{16}|[0-9a-f]*[*?][0-9a-f*?]*)|^\.[\\/][\w-]+-[0-9a-f]{16})(?:\.exe)?$/i
/** A `deps` folder somewhere in a text. */
const IN_DEPS = /(?:^|[\\/\s"'])deps[\\/]/
/** Words that stand before the program without being it. */
const BEFORE = /^(?:do|then|else|elif|if|while|until|!|sudo|time|nohup|nice|env|timeout|gtimeout|stdbuf|command|exec|start|setsid|measure-command|start-process|-filepath|\.|(?:SIG)?(?:KILL|TERM|INT|HUP|QUIT|ABRT)|(?:bash|sh|zsh|dash|pwsh|powershell|cmd)(?:\.exe)?|\/[ck]|[A-Za-z_]\w*=.*|\$(?:env:)?\w+=.*|-{1,2}[\w=.:-]*|\d+(?:\.\d+)?[smhd]?)$/i

/** The names of the variables the line sets to something in a `deps` folder (the raw text: the value may be quoted). */
const variablesOf = (command: string): Set<string> => new Set([
  ...command.matchAll(/(?:^|[\s;&|({])\$?([A-Za-z_]\w*)[ \t]*=[ \t]*(?=([^;\n]*))/g),
  ...command.matchAll(/(?:^|[\s;&|({])for(?:each)?[ \t]*\(?[ \t]*\$?([A-Za-z_]\w*)[ \t]+in[ \t]+(?=([^;\n]*))/gi),
].filter(m => IN_DEPS.test(m[2] as string)).map(m => m[1] as string))

/** The variable a program word names: `$x`, `${x}`, `$x.FullName`. */
const variableOf = (word: string): string | undefined => /^\$\{?([A-Za-z_]\w*)\}?(?:\.\w+)?$/.exec(word)?.[1]

/**
 * The simple commands of `text` (prose removed) that start a built test program, each from the program on. `command` is
 * the line as written, read for the variables that hold such a path. Listing and help forms are left out.
 */
export const testBinaryRuns = (text: string, command: string): string[] => {
  if (!IN_DEPS.test(command) && !/\.[\\/][\w-]+-[0-9a-f]{16}/i.test(command)) return []
  const variables = variablesOf(command)
  return text.replace(/[\\`]\n/g, ' ').split(/\$\(|[;\n|(){}]|&&|(?<![<>])&(?![\d>])/).flatMap(segment => {
    const words = segment.split(/\s+/).filter(Boolean)
    const at = words.findIndex(w => !BEFORE.test(w))
    const program = words[at]?.replace(/^["']|["']$/g, '')
    if (program === undefined) return []
    const name = variableOf(program)
    if (!BINARY.test(program) && !(name !== undefined && variables.has(name))) return []
    const run = [program, ...words.slice(at + 1)]
    return run.includes('--list') || run.includes('--help') ? [] : [run.join(' ')]
  })
}

/** Words that name a graphics card or its programming interfaces; letters and digits bound a word, `_` and `-` do not. */
const GPU_WORD = /(?<![a-z0-9])(?:gpu|cuda|nvidia|vulkan|wgpu|metal|opengl|directx|dx1[12])(?![a-z0-9])/i

/**
 * Whether a test run uses the graphics card: `HWLOCK_GPU=1` or `HWLOCK_GPU=0` in the line says so; else a GPU word in the
 * test's name or its arguments (`run`), a binary's folders not counted.
 */
export const usesGpu = (run: string, command: string): boolean => {
  const said = /(?:^|[\s;&|({])(?:\$env:)?HWLOCK_GPU[ \t]*=[ \t]*["']?([01])(?![\w.])/i.exec(command)?.[1]
  if (said !== undefined) return said === '1'
  const [program = '', ...args] = run.split(' ')
  const name = BINARY.test(program) ? program.split(/[\\/]/).pop() ?? '' : program
  return GPU_WORD.test([name, ...args].join(' '))
}
