#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:os'
import { engine, loadCore } from './node-host.mjs'

const usage = 'Usage: node cli/run.mjs cpu=4,ram=4096,device -- executable [args...]'
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
const interrupted = signal => 128 + constants.signals[signal]

function parse(spec) {
  const amounts = Object.create(null)
  for (const item of spec.split(',')) {
    const match = /^([a-z][a-z0-9-]*)(?:=([1-9][0-9]*|all))?$/.exec(item)
    if (!match || match[1] in amounts) throw new Error(usage)
    const [, id, value = 'all'] = match
    amounts[id] = value === 'all' ? value : Number(value)
  }
  return amounts
}

function foreground(argv, cancelled, healthy) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: 'inherit', shell: false })
    let lost = false
    let sent = false
    let killTimer
    const monitor = setInterval(() => {
      if (!healthy() && !lost) {
        lost = true
        console.error('Hardware Lock lost its lease or could not renew it. Stopping the command.')
      }
      if (!sent && (lost || cancelled())) {
        sent = true
        child.kill(cancelled() || 'SIGTERM')
        killTimer = setTimeout(() => child.kill('SIGKILL'), 5000)
      }
    }, 250)
    let failed = false
    child.on('error', () => { failed = true })
    child.once('close', (code, signal) => {
      clearInterval(monitor)
      clearTimeout(killTimer)
      if (failed) reject(new Error('Could not start or control the requested executable'))
      else if (lost || !healthy()) reject(new Error('Lease lost during command'))
      else resolve(cancelled() ? interrupted(cancelled()) : code ?? interrupted(signal))
    })
  })
}

async function run(amounts, argv, cancelled) {
  const core = await loadCore()
  const ctx = core.newCtx()
  const root = process.env.HARDWARE_LOCK_ROOT
  if (root !== undefined && !root.trim()) throw new Error('HARDWARE_LOCK_ROOT cannot be blank')
  ctx.cfg.lockRoot = root ?? ''
  const who = { sessionId: 'cli-' + randomUUID(), agentId: '' }
  const host = engine(who.sessionId)
  const layout = await core.layout(ctx, host)
  if (layout.rejected || layout.isWindows !== (process.platform === 'win32')) {
    throw new Error('HARDWARE_LOCK_ROOT must be an absolute local path for this platform')
  }
  if (Object.keys(amounts).some(id => id.startsWith('disk-'))) {
    await core.detectDisks(ctx, host, layout, 'cached')
  }
  const request = await core.leaseRequestOf(ctx, host, { amounts }, [])
  if (!request.ok) throw new Error(JSON.parse(request.answer.result).error)
  const { ids, want } = request.req
  const ask = {
    who, ids, want, hardware: ids.join(', '), reason: 'Foreground command',
    minutes: 30, shared: false, deadline: Date.now() + 15000, abandoned: () => !!cancelled(),
  }
  let result = await core.acquireLease(ctx, host, ask)
  // Linux needs two /proc/stat samples to measure busy cores on a cold ledger.
  // Retry only a missing CPU measurement, within the original admission budget.
  if (process.platform === 'linux' && result.kind === 'busy' && result.waiting?.includes('cpu') &&
      !cancelled() && Date.now() + 1000 < ask.deadline) {
    await host.clock.sleep(1000)
    if (!cancelled() && Date.now() < ask.deadline) result = await core.acquireLease(ctx, host, ask)
  }
  if (!result.ok) {
    if (cancelled()) return interrupted(cancelled())
    console.error('Hardware Lock denied ' + ids.join(', ') + ': ' + (result.ownerBusy || result.why || result.kind))
    return 75
  }
  const { hold } = result
  const healthy = () => ctx.s.leases.get(hold.lease.leaseId) === hold &&
    Math.abs(Date.now() - hold.lease.heartbeatAt) < 90000
  try {
    if (cancelled()) return interrupted(cancelled())
    if (!healthy()) throw new Error('Lease expired before launch')
    return await foreground(argv, cancelled, healthy)
  } finally {
    ctx.s.ended = true
    ctx.s.sampler?.cancel()
    ctx.s.leaseBeat?.cancel()
    ctx.s.learnBeat?.cancel()
    if (!await core.releaseLease(ctx, host, hold)) throw new Error('Lease release failed. Check the shared ledger.')
  }
}

async function main([spec, separator, ...argv]) {
  if (spec === '--help') { console.log(usage); return 0 }
  if (!spec || separator !== '--' || !argv[0]) throw new Error(usage)
  let signal
  const cancel = name => { signal ??= name }
  for (const name of signals) process.on(name, cancel)
  try { return await run(parse(spec), argv, () => signal) }
  finally { for (const name of signals) process.off(name, cancel) }
}

try { process.exitCode = await main(process.argv.slice(2)) }
catch (error) {
  console.error('Hardware Lock: ' + error.message)
  process.exitCode = 1
}
