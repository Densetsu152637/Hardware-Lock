import { expect, test } from 'claude-code/testing'

import { bash, bashLater, rig, shell } from './harness'
import { LEASES, leaseAs, leasesOn, machineIs } from './leaserig'
import { rewriteJobs } from './adjust'
import { classify, compileRules } from './resources'

// Lease mode (S10): adjustJobs rewrites a build with no job count to the count its lease was sized for; never one that
// gives a count, several builds, or unbalanced quotes. Off (the default), a refusal suggests a count that fits.

const ADJUST = { options: { lockModel: 'leases', adjustJobs: 'on' } }
const demands = (command: string) => classify(command, compileRules([]), { builds: true }).demands

test('S10 pure: cargo, make, ninja and cmake are rewritten in Bash and PowerShell only when no count is given', () => {
  expect(rewriteJobs('cargo build --release', demands('cargo build --release'), 6, 'Bash')).toBe('export CARGO_BUILD_JOBS=6; cargo build --release')
  expect(rewriteJobs('cargo build', demands('cargo build'), 6, 'PowerShell')).toBe("$env:CARGO_BUILD_JOBS='6'; cargo build")
  expect(rewriteJobs('make all', demands('make all'), 4, 'Bash')).toBe('make -j4 all')
  expect(rewriteJobs('cmake --build out', demands('cmake --build out'), 3, 'Bash')).toBe('cmake --build out --parallel 3')
  expect(rewriteJobs('ninja -C out', demands('ninja -C out'), 5, 'Bash')).toBe('ninja -j5 -C out')
  expect(rewriteJobs('ninja -j 0', demands('ninja -j 0'), 5, 'Bash')).toBeNull()
  expect(rewriteJobs('cargo build -j 2', demands('cargo build -j 2'), 6, 'Bash')).toBeNull()
  expect(rewriteJobs('cargo build && make', demands('cargo build && make'), 6, 'Bash')).toBeNull()
  expect(rewriteJobs('cargo build "x', demands('cargo build "x'), 6, 'Bash')).toBeNull()
  expect(rewriteJobs('npm run build', demands('npm run build'), 6, 'Bash')).toBeNull()
})

test('S10: with adjustJobs on, the build runs at the largest count that fits and its grant equals it', ADJUST, async ($, on) => {
  const seen = shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  leaseAs(w, 'other', { cpu: 10 })
  expect((await bash($, 'cargo build --release', 'Bash', { run_in_background: true })).deny).toBeUndefined()
  expect(seen.ran).toEqual(['export CARGO_BUILD_JOBS=6; cargo build --release'])
  const mine = leasesOn(w).find(l => l.lease.sessionId !== 'other')
  expect(mine?.lease).toMatchObject({ jobs: 6, amounts: { cpu: 6 } })
})

test('S10: a build that gives its own count is never rewritten', ADJUST, async ($, on) => {
  const seen = shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  expect((await bash($, 'cargo build -j 2')).deny).toBeUndefined()
  expect(seen.ran).toEqual(['cargo build -j 2'])
})

test('S10: with adjustJobs off a refused build is told a count that fits now, and runs as written', LEASES, async ($, on) => {
  const seen = shell(on)
  const w = await rig($, on)
  machineIs(w, 16, 32_768, 2_048)
  leaseAs(w, 'other', { cpu: 12 })
  const got = await bashLater($, w, 'cargo build')
  expect(got.deny).toContain('-j 4')
  expect(seen.ran).toEqual([])
})
