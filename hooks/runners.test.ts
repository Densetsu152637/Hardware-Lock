import { expect, test } from 'claude-code/testing'

import { bashLater, rig, shell } from './harness'
import { LEASES, leaseAs, machineIs } from './leaserig'
import { classify, compileRules } from './resources'
import { amountsAt, countFlag, defaultJobs } from './demand'

// Test runners that run a whole suite by default: node --test and the like. One named file is free.

const RULES = compileRules([])
const of = (command: string) => classify(command, RULES, { builds: true })
const labels = (command: string) => of(command).labels.join(',')
const all = (label: string, commands: readonly string[]) => expect(commands.map(c => [c, labels(c)])).toEqual(commands.map(c => [c, label]))
const cpu = (command: string, cores = 16) => {
  const d = of(command).demands[0]
  return d?.jobs ? amountsAt(d, defaultJobs(d.jobs, cores), cores).cpu : undefined
}

test('node --test over no path, a folder, a glob or several files takes a lease', () => {
  all('node --test', [
    'node --test', 'node --test test/', 'node --test test', 'node --test "test/**/*.test.js"', "node --test 'test/*.test.ts'",
    'node --test test/**/*.test.js', 'node --test a.test.js b.test.js', 'node --test "a.test.js" "b.test.js"', 'node --test $FILES',
    'node --test --test-concurrency=4', 'node --import tsx --test test/', 'node --import "tsx" --test', 'node -r ./setup.js --test',
    'node --test --test-reporter spec', 'node --test --test-reporter=dot test/', 'node --test --test-name-pattern "parses a|b"',
    'node --test --watch', '/usr/local/bin/node --test', 'C:/nodejs/node.exe --test', 'node.exe --test test',
    "& 'C:/Program Files/nodejs/node.exe' --test", '& "C:\\Program Files (x86)\\nodejs\\node.exe" --test',
    'npx tsx --test', 'npx --yes tsx --test test/*.test.ts', 'tsx --test', 'pnpm exec tsx --test', 'NODE_ENV=test node --test',
    'env CI=1 node --test', 'cross-env NODE_ENV=test node --test', "$env:CI='1'; node --test", 'cd packages/x && node --test',
    'cat x | node --test', 'node --test 2>&1 | tail -5', 'node --test > out.log', 'timeout 600 node --test', '(node --test)',
    'node --test  # the whole suite',
  ])
})

test('node: one file, another use of node, or the words as text take no lease', () => {
  all('', [
    'node --test test/a.test.js', 'node --test "test/a.test.ts"', 'node --test --test-name-pattern "adds" test/a.test.mjs',
    'node --test --test-name-pattern=adds a.test.js', 'npx tsx --test src/a.test.tsx', "& 'C:/nodejs/node.exe' --test 'a b/a.test.js'", 'node --test --test-name-pattern "adds (a|b); c" a.test.js',
    'node --test --test-reporter spec a.test.js', 'cd x && node --test a.test.cjs 2>&1 | tail -3',
    'node --watch', 'node --watch server.mjs', 'node script.mjs', 'node script.mjs --test', 'node "my script.mjs" --test',
    'node -e "console.log(1)"', 'node -e "run()" --test', 'node --test --help', 'node --version', 'node --test-only a.js',
    'mocha --test-reporter spec', 'echo node --test', 'echo "node --test"', 'grep -rn "node --test" src', "rg 'node --test' .",
    'grep node --test file', 'git commit -m "run node --test in CI"', "git commit -F - <<'EOF'\nnode --test\nEOF",
    "gh pr create --body \"$(cat <<'EOF'\nnode --test\nEOF\n)\"", "cat > a.md <<'EOF'\nnode --test\nEOF",
  ])
})

test('other runners: the whole suite takes a lease, one file or a listing does not', () => {
  all('jest', ['jest', 'npx jest', 'yarn jest src/', 'pnpm exec jest --coverage', 'jest a.test.js b.test.js', 'jest -t "adds"', 'node_modules/.bin/jest'])
  all('vitest run', ['vitest run', 'npx vitest run', 'pnpm vitest run src/', 'vitest run parser'])
  all('playwright test', ['playwright test', 'npx playwright test', 'npx playwright test tests/ --project chromium'])
  all('deno test', ['deno test', 'deno test --allow-all tests/', 'deno test a_test.ts b_test.ts'])
  all('unittest', ['python -m unittest', 'python3 -m unittest discover', 'py -3 -m unittest discover -s tests', 'python -m unittest tests/', 'uv run python -m unittest'])
  all('', [
    'jest src/a.test.js', 'npx jest "src/a.test.ts" -t "adds"', 'jest --listTests', 'jest --version',
    'vitest run src/a.test.ts', 'vitest', 'npx playwright test tests/a.spec.ts:12', 'npx playwright test --list', 'npx playwright install',
    'deno test a_test.ts', 'deno run main.ts', 'python -m unittest tests.test_a', 'python -m unittest test_a.py -v', 'python -m unittest -k adds test_a',
    'grep -rn jest src', 'npm install jest', 'echo "vitest run"',
  ])
})

test('cpu follows the worker flag, else the runner default; memory and disk are fixed', () => {
  expect(cpu('node --test')).toBe(15)
  expect(cpu('node --test', 1)).toBe(1)
  expect(cpu('node --test --test-concurrency=4')).toBe(4)
  expect(cpu('node --test --test-concurrency 3 test/')).toBe(3)
  expect(cpu('node --test --experimental-test-isolation=none')).toBe(1)
  expect(cpu('jest --maxWorkers=2')).toBe(2)
  expect(cpu('jest -i')).toBe(1)
  expect(cpu('vitest run')).toBe(15)
  expect(cpu('npx playwright test')).toBe(8)
  expect(cpu('npx playwright test --workers 3')).toBe(3)
  expect(cpu('deno test')).toBe(1)
  expect(cpu('deno test --parallel')).toBe(16)
  expect(of('node --test').demands[0]?.terms).toMatchObject({ ram: { kind: 'fixed', n: 2048 }, disk: { kind: 'fixed', n: 20 } })
  expect(of('node --test')).toMatchObject({ resources: ['cpu', 'ram'], wantsDisk: true, buildOnly: true })
  expect(countFlag(of('node --test').demands, 4)).toBe('node --test --test-concurrency=4 <files>, the flag before the files')
  expect(countFlag(of('cargo build').demands, 4)).toBe('-j 4')
  expect(countFlag(of('deno test').demands, 4)).toBeUndefined()
  expect(classify('node --test', RULES, { builds: false }).labels).toEqual([])
})

test('node reads its flags only before the first file', () => {
  expect(cpu('node --test tests/ --test-concurrency=4')).toBe(15)
  expect(cpu('node --test tests/ --test-concurrency 4')).toBe(15)
  expect(cpu('node --test a.test.js b.test.js --test-isolation=none')).toBe(15)
  expect(cpu('node --test -- --test-concurrency=4')).toBe(15)
  expect(cpu('node --test --test-reporter spec --test-concurrency 4 tests/')).toBe(4)
  expect(cpu('node --test > out.log --test-concurrency=4')).toBe(4)
  // The other runners take their flags anywhere.
  expect(cpu('jest src/ --maxWorkers=2')).toBe(2)
  expect(cpu('vitest run src/ --maxWorkers 2')).toBe(2)
  expect(cpu('npx playwright test tests/ --workers=2')).toBe(2)
  expect(cpu('deno test tests/ --parallel')).toBe(16)
})

test('one file over a continued line or a loop is one file', () => {
  all('', [
    'node --test \\\n  test/a.test.js', 'node --test --test-name-pattern adds \\\n  test/a.test.js', "node --test `\n test/a.test.js",
    'for f in test/*.test.js; do node --test "$f"; done', 'for f in a.test.js b.test.js; do node --test "${f}" || exit 1; done',
    'for f in $(ls test/*.test.ts)\ndo\n  npx tsx --test $f\ndone', 'node --test "$ROOT/a.test.js"',
  ])
  all('node --test', [
    'node --test \\\n  test/', 'cd C:\\x\\\nnode --test', 'node --test "$f"', 'for d in packages/*/; do node --test "$d"; done',
  ])
  expect(cpu('node --test --test-concurrency=3 \\\n  test/')).toBe(3)
})

test('a refused node --test is told a concurrency that fits', LEASES, async ($, on) => {
  const seen = shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  leaseAs(w, 'other', { cpu: 12 })
  const got = await bashLater($, w, 'node --test')
  expect(got.deny).toContain('for example node --test --test-concurrency=4 <files>, the flag before the files)')
  expect(seen.ran).toEqual([])
})
