// How the time since the last mouse or keyboard input is read. Imports nothing: diskload.ts uses it while it loads, and
// owneractive.ts depends on diskload.ts through samples.ts. Pure.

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
