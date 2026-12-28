import { registerHooks } from 'node:module'
import { execFile } from 'node:child_process'
import * as fs from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

const probe = promisify(execFile)
const hooks = new URL('../hooks/', import.meta.url).href

// Only Claude renders these panes. Keep the real busy switch and admission logic.
export const PANE = '', PANE_TITLE = '', BUSY_PANE = '', BUSY_TITLE = '', OFF_KEY = '', ON_KEY = ''
export async function showLocks() {}
export async function showBusy() {}
export function registerBusyPane() {}

// Resolve the plugin's extensionless imports only while loading its dependency graph.
export async function loadCore() {
  const loader = registerHooks({
    resolve(name, context, next) {
      if (!context.parentURL?.startsWith(hooks) || !name.startsWith('./')) return next(name, context)
      if (name === './pane' || name === './busypane') return { url: import.meta.url, shortCircuit: true }
      return next(name + '.ts', context)
    },
  })
  try {
    const modules = await Promise.all(['state', 'lockfs', 'leaseclaim', 'leasehold', 'leasetool', 'rules', 'probes']
      .map(name => import(hooks + name + '.ts')))
    return Object.assign({}, ...modules)
  } finally {
    loader.deregister()
  }
}

async function exists(path) {
  try { await fs.stat(path); return true }
  catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

async function list(path) {
  const entries = await fs.readdir(path, { withFileTypes: true })
  return entries.map(entry => ({ name: entry.name, kind: entry.isDirectory() ? 'dir' : 'file' }))
}

async function write(path, text) {
  await fs.mkdir(dirname(path), { recursive: true })
  await fs.writeFile(path, text)
}

// Translate the core's file operations directly, including cmd's implicit parent
// creation. Only the final mkdir may decide ownership, and must fail on EEXIST.
async function run(argv, { timeoutMs }) {
  const windows = argv[0] === 'cmd'
  const [op, ...args] = windows ? argv.slice(2) : argv
  const path = args.at(-1)
  switch (op) {
    case 'mkdir':
      if (windows) await fs.mkdir(dirname(path), { recursive: true })
      await fs.mkdir(path, { recursive: args[0] === '-p' })
      break
    case 'move':
    case 'mv':
      await fs.rename(args.at(-2), path)
      break
    case 'del':
    case 'rmdir':
    case 'rm':
      await fs.rm(path, { recursive: op === 'rmdir' || args[0] === '-rf', force: true })
      break
    default: {
      if (windows) throw new Error('Unsupported file operation')
      try {
        const { stdout } = await probe(op, args, { timeout: timeoutMs, windowsHide: true })
        return { exitCode: 0, stdout }
      } catch (error) {
        // An exit code is an answer (`ps` exits 1 for a process that is gone); not starting, or a time-out, is none.
        if (typeof error.code !== 'number') throw error
        return { exitCode: error.code, stdout: error.stdout ?? '' }
      }
    }
  }
  return { exitCode: 0, stdout: '' }
}

function timer(start, ms, fn) {
  const handle = start(fn, ms)
  // Periodic plugin tasks must never keep a one-shot client alive.
  if (start === setInterval) handle.unref()
  return { cancel: () => clearTimeout(handle) }
}

export function engine(sessionId) {
  return {
    fs: { exists, stat: fs.stat, list, read: path => fs.readFile(path, 'utf8'), write },
    process: { run },
    env: { get: key => process.env[key] },
    session: { id: () => sessionId, cwd: process.cwd, append() {} },
    ui: { toast: message => console.error(message), status() {}, panes: () => [] },
    clock: {
      now: Date.now, sleep,
      after: (ms, fn) => timer(setTimeout, ms, fn),
      every: (ms, fn) => timer(setInterval, ms, fn),
    },
  }
}
