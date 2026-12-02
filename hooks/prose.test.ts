import { expect, test } from 'claude-code/testing'

import { stripProse } from './logic'
import { classify, compileRules } from './resources'

const rules = compileRules([])
const needs = (command: string) => classify(command, rules, { builds: true })

test('prose: an unclosed quote or heredoc is matched as raw text, so the check is never skipped by a parse failure', () => {
  for (const command of ['echo "unclosed cargo bench', 'cat <<EOF\ncargo bench\n(no terminator)', `echo 'it's cargo bench`]) {
    expect(needs(command).resources, command).toContain('cpu')
  }
})

test('prose: stripProse keeps command words, drops quoted text and bodies, keeps -c and -Command arguments', () => {
  expect(stripProse('git commit -m "stress or soak tests" && cargo bench')).toBe('git commit -m  && cargo bench')
  expect(stripProse('bash -c "cargo bench"')).toBe('bash -c cargo bench')
  expect(stripProse('cat <<EOF\nsoak tests\nEOF\nls')).toBe('cat <<EOF\nls')
  expect(stripProse('echo "a')).toBe('echo "a')
})
