import { expect, test } from 'claude-code/testing'

import { stripProse } from './logic'
import { bash, rig, shell } from './harness'

test('prose: an unclosed quote or heredoc is matched as raw text, so the check is never skipped by a parse failure', async ($, on) => {
  shell(on)
  await rig($, on)
  for (const command of ['echo "unclosed cargo bench', 'cat <<EOF\ncargo bench\n(no terminator)', `echo 'it's cargo bench`]) {
    expect((await bash($, command)).deny, command).toContain('hardware_lock')
  }
})

test('prose: stripProse keeps command words, drops quoted text and bodies, keeps -c and -Command arguments', () => {
  expect(stripProse('git commit -m "stress or soak tests" && cargo bench')).toBe('git commit -m  && cargo bench')
  expect(stripProse('bash -c "cargo bench"')).toBe('bash -c cargo bench')
  expect(stripProse('cat <<EOF\nsoak tests\nEOF\nls')).toBe('cat <<EOF\nls')
  expect(stripProse('echo "a')).toBe('echo "a')
})
