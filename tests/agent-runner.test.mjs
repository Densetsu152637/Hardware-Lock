import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const runner = fileURLToPath(new URL('../cli/run.mjs', import.meta.url))
const node = process.execPath

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'shared ledger '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const run = (...args) => {
    const result = spawnSync(node, [runner, ...args], {
      env: { ...process.env, HARDWARE_LOCK_ROOT: root }, encoding: 'utf8', timeout: 60000,
    })
    assert.ifError(result.error)
    return result
  }
  return { root, run }
}

test('the exit code of a probe is an answer; one that cannot start throws', async () => {
  const { engine } = await import('../cli/node-host.mjs')
  const { process: host } = engine('fixture')
  // `ps` exits 1 for a process that is gone: read as unknown, a dead holder would keep its hardware for good.
  assert.deepEqual(await host.run([node, '-e', 'console.log("gone"); process.exit(1)'], { timeoutMs: 20000 }), { exitCode: 1, stdout: 'gone\n' })
  await assert.rejects(host.run(['missing-hwlock-test-command'], { timeoutMs: 20000 }))
})

test('separate clients share the device, expose a bridge and release after a nonzero exit', t => {
  const { root, run } = fixture(t)
  const job = ['device', '--', node, '-e', 'console.log("unexpected")']
  const denied = run('device', '--', node, runner, ...job)
  assert.equal(denied.status, 75, denied.stderr)
  assert.equal(denied.stdout, '')
  const result = run('device', '--', node, '-e', `
    const fs = require('node:fs')
    const root = process.env.HARDWARE_LOCK_ROOT
    const dir = root + '/v2/leases/'
    const lease = JSON.parse(fs.readFileSync(dir + fs.readdirSync(dir)[0] + '/lease.json'))
    const bridge = JSON.parse(fs.readFileSync(root + '/locks/device/owner.json'))
    if (lease.v !== 2 || !lease.exclusive.includes('device') || bridge.sessionId !== 'hardware-lock-v2') process.exit(2)
    console.log(process.argv[1])
    process.exitCode = 17
  `, 'literal & spaces')
  assert.equal(result.status, 17, result.stderr)
  assert.equal(result.stdout.trim(), 'literal & spaces')
  assert.deepEqual(readdirSync(join(root, 'v2', 'leases')), [])
  assert.deepEqual(readdirSync(join(root, 'locks')), [])
})

test('a fresh Claude mutex prevents launch', t => {
  const { root, run } = fixture(t)
  const dir = join(root, 'locks', 'device')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'owner.json'), JSON.stringify({
    sessionId: 'claude-fixture', acquiredAt: Date.now(), heartbeatAt: Date.now(), token: 'fixture',
  }))
  const result = run('device', '--', node, '-e', 'console.log("unexpected")')
  assert.equal(result.status, 75, result.stderr)
  assert.equal(result.stdout, '')
})

test('bad requests and spawn errors cannot leak a lease', t => {
  const { root, run } = fixture(t)
  for (const spec of ['cpu=0', 'device,device', 'unknown']) {
    assert.equal(run(spec, '--', node, '-e', 'process.exit(42)').status, 1)
  }
  assert.equal(run('device', '--', 'missing-hwlock-test-command').status, 1)
  assert.deepEqual(readdirSync(join(root, 'v2', 'leases')), [])
  const result = run('cpu=1', '--', node, '-e', 'process.exit(42)')
  assert.equal(result.status, 42, result.stderr)
})

test('blank overrides do not silently use the home ledger', t => {
  const { root } = fixture(t)
  const result = spawnSync(node, [runner, 'device', '--', node, '-e', 'console.log("unexpected")'], {
    env: { ...process.env, USERPROFILE: root, HOME: root, HARDWARE_LOCK_ROOT: '   ' },
    encoding: 'utf8', timeout: 30000,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /cannot be blank/)
  assert.equal(result.stdout, '')
  assert.deepEqual(readdirSync(root), [])
})

test('the runner stops a foreground job after a forced lease removal', t => {
  const { root, run } = fixture(t)
  const result = run('device', '--', node, '-e', `
    const fs = require('node:fs')
    const dir = process.env.HARDWARE_LOCK_ROOT + '/v2/leases/'
    fs.rmSync(dir + fs.readdirSync(dir)[0], { recursive: true })
    setTimeout(() => {
      fs.writeFileSync(process.env.HARDWARE_LOCK_ROOT + '/finished', 'unexpected')
      process.exit(42)
    }, 45000)
  `)
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /lost its lease/)
  assert.equal(existsSync(join(root, 'finished')), false)
  assert.deepEqual(readdirSync(join(root, 'v2', 'leases')), [])
})
