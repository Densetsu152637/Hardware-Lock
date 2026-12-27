import type { Capacity, MachineInfo } from './capacity'
import { isFresh } from './samples'
import type { Samples } from './samples'
import type { Ctx } from './state'

// Stepping back while the owner is at the machine: each sample of the samples file carries when mouse or keyboard were
// last used, and for `minutes` after that new admissions leave some cores and RAM free. Nothing that runs is stopped.
// The owner's switch (ownerbusy.ts) is separate and stricter; both may be on. Pure but for the reading kept in the Ctx.

/** The options: whether activity counts, for how many minutes after the last input, and the cores kept free (undefined: one in six, at least 2). */
export type OwnerActiveConfig = { on: boolean; minutes: number; cores?: number }

export const OWNER_ACTIVE_DEFAULTS: Readonly<OwnerActiveConfig> = { on: true, minutes: 5 }

/** `inputAt` of a sample that asked and got no answer: this system does not say, which counts as not active. */
export const INPUT_UNKNOWN = 0
/** A samples file without the field (a session before 0.5.0 wrote it) is measured again at most this often to learn it. */
export const INPUT_EVERY_MS = 60_000

const MINUTE_MS = 60_000
/** One core in this many is kept free: 4 of 24. */
const CORES_PER_RESERVED = 6
const MIN_RESERVED_CORES = 2

/** Windows: `$i` is the milliseconds since the last input of this login session, null when it cannot be read. Emitted, not Add-Type: that starts a compiler. */
export const READ_IDLE_WINDOWS =
  '$i = $(try { $b = [AppDomain]::CurrentDomain.DefineDynamicAssembly((New-Object Reflection.AssemblyName \'hwlock\'), \'Run\').DefineDynamicModule(\'hwlock\').DefineType(\'hwlock\', \'Public,Class\'); ' +
  '$m = $b.DefinePInvokeMethod(\'GetLastInputInfo\', \'user32.dll\', \'Public,Static,PinvokeImpl\', \'Standard\', [bool], @([uint32[]]), \'Winapi\', \'Auto\'); $m.SetImplementationFlags(\'PreserveSig\'); ' +
  '$a = [uint32[]](8, 0); if ($b.CreateType()::GetLastInputInfo($a)) { ([int64][Environment]::TickCount - [int64]$a[1]) -band 4294967295 } else { $null } } catch { $null }); '

/** macOS: the registry entry that holds the time since the last input. */
export const READ_IDLE_MACOS = ['ioreg', '-r', '-d', '1', '-k', 'HIDIdleTime'] as const
const NS_PER_MS = 1e6

/** The milliseconds since the last input in READ_IDLE_MACOS's answer (it says nanoseconds), or null. */
export const parseIoregIdle = (text: string | null): number | null => {
  const ns = Number(/"HIDIdleTime"\s*=\s*(\d+)/.exec(text ?? '')?.[1])
  return Number.isFinite(ns) ? ns / NS_PER_MS : null
}

/** Whether the last input at `inputAt` counts as the owner being active at `now`. */
export const isActiveAt = (inputAt: number, now: number, o: OwnerActiveConfig): boolean =>
  o.on && inputAt !== INPUT_UNKNOWN && Math.abs(now - inputAt) < o.minutes * MINUTE_MS

/** Keeps a sample's last input for this session; a sample written without it leaves what was known. */
export const noteInput = (c: Ctx, s: Samples | null): void => { if (s?.inputAt !== undefined) { c.s.inputAt = s.inputAt; c.s.inputReadAt = s.at } }

/** Whether the owner is active at `now`, by the last input this session knows of. */
export const ownerActive = (c: Ctx, now: number): boolean => isActiveAt(c.s.inputAt, now, c.cfg.ownerActive)

/** The cores kept free on a machine of `cores`: the option, else one in six and at least 2; one core always stays usable. */
export const reservedCores = (cores: number, o: OwnerActiveConfig): number =>
  Math.min(o.cores ?? Math.max(Math.round(cores / CORES_PER_RESERVED), MIN_RESERVED_CORES), Math.max(cores - 1, 0))

/** What is kept free: cores, and the same share of the RAM in MiB. */
export const reserveOf = (info: MachineInfo, o: OwnerActiveConfig): { cores: number; ramMiB: number } => {
  const cores = info.cores ? reservedCores(info.cores, o) : 0
  return { cores, ramMiB: info.cores ? Math.floor(((info.ramTotalMiB ?? 0) * cores) / info.cores) : 0 }
}

/**
 * The capacities while the owner is active. The cpu's is cut; a job that takes more cores than that and cannot be lowered
 * keeps its real count (`full`) and runs alone, so its lease never understates it. RAM keeps its capacity and gets a wider
 * margin (ledger.ts). Both give way only to a job that could not run beside them even alone: none starves.
 */
export const withReserve = (caps: Readonly<Record<string, Capacity>>, info: MachineInfo, o: OwnerActiveConfig): Record<string, Capacity> => {
  const { cpu, ram } = caps
  const { cores, ramMiB } = reserveOf(info, o)
  const left = (info.cores ?? 0) - cores
  return {
    ...caps,
    ...(cpu && !cpu.mutex && info.cores && left < cpu.cap ? { cpu: { ...cpu, cap: left, full: cpu.cap } } : {}),
    ...(ram && !ram.mutex ? { ram: { ...ram, reserve: ramMiB } } : {}),
  }
}

/** What status and refusals say of it: `owner active, 4 cores and 10883 MiB of RAM reserved`. */
export const ownerActiveText = (c: Ctx, now: number): string => {
  const o = c.cfg.ownerActive
  if (c.cfg.lockModel !== 'leases') return 'activity not used (lockModel mutex)'
  if (!o.on) return 'activity not used (ownerActive off)'
  if (!ownerActive(c, now)) {
    if (!isFresh(c.s.inputReadAt, now)) return `mouse and keyboard ${c.s.inputReadAt === 0 ? 'not read yet' : `last read ${Math.max(Math.round((now - c.s.inputReadAt) / MINUTE_MS), 1)} min ago`}, read again at the next job`
    return c.s.inputAt === INPUT_UNKNOWN ? 'not known to be active, nothing reserved' : 'not active, nothing reserved'
  }
  const { cores, ramMiB } = reserveOf(c.s.machine?.info ?? {}, o)
  return `owner active, ${cores} core${cores === 1 ? '' : 's'} and ${ramMiB} MiB of RAM reserved (a job that cannot be held to that runs alone)`
}
