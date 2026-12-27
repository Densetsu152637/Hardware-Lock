// Where the shell's quoted strings and comments are: the parts of a command line that may be data. Pure.

import type { Shell } from './adjust'

/** Whether the character at `i` follows an escape character of the shell, so it is a plain character. */
const isEscaped = (text: string, i: number, shell: Shell): boolean => {
  const escape = shell === 'PowerShell' ? '`' : '\\'
  let n = 0
  while (text[i - 1 - n] === escape) n++
  return n % 2 === 1
}

/** Whether the quote at `open` is Bash's `$'...'`, where a backslash escapes. */
export const isAnsi = (text: string, open: number, shell: Shell): boolean =>
  shell === 'Bash' && text[open] === "'" && text[open - 1] === '$' && text[open - 2] !== '$' && !isEscaped(text, open - 1, shell)

/**
 * The index of the quote that closes the one at `open`, or -1 when none does. Bash: a backslash escapes in `"..."`
 * (except in a Windows path such as "D:\x\", where it separates) and in `$'...'`, never in `'...'`. PowerShell: a
 * doubled quote stands for one, and a backtick escapes in `"..."`.
 */
export const closingQuote = (text: string, open: number, shell: Shell): number => {
  const quote = text[open] as string
  const isWindowsValue = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(text.slice(open + 1, open + 4))
  const escape = shell === 'PowerShell'
    ? (quote === '"' ? '`' : '')
    : isAnsi(text, open, shell) || (quote === '"' && !isWindowsValue) ? '\\' : ''
  for (let j = open + 1; j < text.length; j++) {
    if (text[j] === escape) j++
    else if (text[j] !== quote) continue
    else if (shell === 'PowerShell' && text[j + 1] === quote) j++
    else return j
  }
  return -1
}

/**
 * Whether the escape character at `i`, outside quotes, makes the next one a plain character that would otherwise open a
 * string, a substitution or a comment: `\'`, `\"` and the like in Bash (so `'it'\''s'` is one word), the backtick forms
 * in PowerShell.
 */
export const escapesNext = (text: string, i: number, shell: Shell): boolean =>
  text[i] === (shell === 'PowerShell' ? '`' : '\\') && /["'#\\`]/.test(text[i + 1] ?? '')

/**
 * Whether the position `i` sits in a `${...}`, an arithmetic `((...))` or a `[[ x =~ ...` pattern that its line has
 * not closed: a `#` there is part of the expression and starts no comment.
 */
const isInExpression = (text: string, i: number): boolean => {
  const line = text.slice(text.lastIndexOf('\n', i - 1) + 1, i).replace(/\\.|'[^']*'|"(?:\\.|[^"\\])*"/g, '_')
  const open: string[] = []
  for (const [token] of line.matchAll(/\$\{|\(\(|\)\)|\}|(?<![^\s;&|(])\[\[(?=\s)|\]\]/g)) {
    if (token === '${' || token === '((' || token === '[[') open.push(token)
    else if (open.at(-1) === (token === '}' ? '${' : token === '))' ? '((' : '[[')) open.pop()
  }
  return open.some(o => o !== '[[') || (open.length > 0 && line.includes('=~'))
}

/**
 * Where the comment that starts at `i` ends (exclusive), or `i` when none starts there. A `#` starts one only at the
 * start of a word; `inTicks`: a Bash backtick substitution is open, and its closing backtick ends the comment too.
 */
export const commentEnd = (text: string, i: number, shell: Shell, inTicks: boolean): number => {
  const isBlock = shell === 'PowerShell' && text.startsWith('<#', i)
  if (text[i] !== '#' && !isBlock) return i
  if (i > 0 && (!/[\s;&|(]/.test(text[i - 1] as string) || isEscaped(text, i - 1, shell) || isInExpression(text, i))) return i
  if (isBlock) {
    const close = text.indexOf('#>', i + 2)
    return close < 0 ? i : close + 2
  }
  const end = text.slice(i).search(inTicks ? /[\n`]/ : /\n/)
  return end < 0 ? text.length : i + end
}

/**
 * Whether the position `at` lies inside a quoted string or a comment, so that a `<<` or `@'` there is only text. Inside
 * a command substitution of a double-quoted string it is code again.
 */
export const isInData = (text: string, at: number, shell: Shell): boolean => {
  let inTicks = false
  for (let i = 0; i < at; i++) {
    const c = text[i] as string
    if (escapesNext(text, i, shell)) { i++; continue }
    if (c === '`' && shell === 'Bash') { inTicks = !inTicks; continue }
    const comment = commentEnd(text, i, shell, inTicks)
    if (comment > i) {
      if (comment > at) return true
      i = comment - 1
    } else if (c === '"') {
      const escape = shell === 'PowerShell' ? '`' : /^(?:[A-Za-z]:[\\/]|\\\\)/.test(text.slice(i + 1, i + 4)) ? '' : '\\'
      let depth = 0, j = i + 1
      for (; j < at; j++) {
        if (text[j] === escape) j++
        else if (text.startsWith('$(', j)) { depth++; j++ } else if (depth > 0 && text[j] === ')') depth--
        else if (depth === 0 && text[j] === '"') break
      }
      if (j >= at) return depth === 0
      i = j
    } else if (c === "'") {
      const end = closingQuote(text, i, shell)
      if (end < 0 || end >= at) return true
      i = end
    }
  }
  return false
}
