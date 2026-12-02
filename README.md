# Hardware Lock

A Claude Code mod that gives the whole machine one lease for heavy local runs, so concurrent sessions do not skew each other's benchmarks, fight over the GPU, or start two emulators at once, and do not have to message each other to take turns.

- **One lease, every session.** A session calls the `hardware_lock` tool with `acquire` before a heavy run (benchmarks, GPU or training jobs, stress and soak tests, emulators, flashing, attached devices) and `release` when it is done. Only one session holds it at a time.
- **No messages, no wasted turns.** A session that finds the lock held is queued and told to do other ready work. Its own mod polls the lock every 15 seconds (a file read, no model tokens). When the lock frees, a session whose turn is running gets a short note; an idle one gets a short prompt to acquire it and continue. Only sessions that queued are ever woken.
- **Crash-safe.** The holder refreshes a heartbeat every 30 seconds. A lock with no heartbeat for 2 minutes is stale and the next session takes it over. The lock is released when the session ends.
- **Enforced, not just requested.** A `tool.call` hook refuses a Bash or PowerShell command that looks like a heavy run while the session does not hold the lock, with instructions to acquire it first. Ordinary tests and builds pass untouched.

## Install

```
/plugin install hardware-lock --marketplace Densetsu152637/Hardware-Lock
```

## Options

Set in the plugin's settings.

| Option | Default | Meaning |
| - | - | - |
| `enforce` | `deny` | `deny`: a heavy command is refused while the session does not hold the lock. `warn`: it runs, with a reminder. `off`: no check (the tool and `/hwlock` still work). |
| `heavyPatterns` | empty | Regular expressions (case-insensitive), separated by newlines or `;`, tested against each Bash and PowerShell command. Empty uses the built-in set; a value replaces it. An invalid entry is ignored, with a toast. |

The built-in set covers `cargo bench`, `--benchmark`, `hyperfine`, `go test ... -bench`, `npm run bench`, `train*.py`, `torchrun`, `accelerate launch`, `deepspeed`, `stress-ng`, `stress test` and `soak test`, `emulator -avd`, `flutter run`, `espflash`, `esptool`, `avrdude`, `openocd`, `dfu-util`, `probe-rs`, `cargo flash`, `fastboot flash`, and `flash <image>.bin|hex|elf|uf2|img`. `nvidia-smi` as a query is not matched; neither are ordinary `npm test`, `cargo test` or `pytest`.

## The tool

`mcp__hardware-lock__hardware_lock`, with `action`:

- `acquire` (`hardware`, `reason`, `expectedMinutes`): non-blocking. Returns `{ acquired: true }`, or `{ acquired: false, holder: { sessionId, hardware, reason, expectedEndAt }, queued: true }` and records the session as a waiter. Asking again while holding refreshes the description and end time.
- `release`: releases the lock this session holds; refuses (and names the holder) if another session holds it.
- `status`: the holder and the live waiters.

A subagent's command counts as its session's: the lock is per session, not per agent.

## The command

`/hwlock` with:

- `status` (default): the holder, the waiters, the options and the lock folder.
- `release`: releases this session's lock.
- `break`: force-clears a lock held by another session. A user-only escape hatch for a holder you know is wedged; the holder is told on its next heartbeat that it lost the lock.

## How it works

The lock is a directory, `~/.claude/hardware-lock/lock`, created with `mkdir`, which fails if the directory exists: that makes creation exclusive across processes (`cmd /c mkdir` on Windows). `owner.json` inside holds `{ sessionId, hardware, reason, acquiredAt, expectedEndAt, heartbeatAt }`; the heartbeat rewrites it through a temporary file and a rename so a reader never sees half of it. A stale lock is renamed to a unique tombstone name (only one contender wins the rename), checked once more, deleted, and then created. Waiters are files under `~/.claude/hardware-lock/waiters/`; the earliest live waiter is woken first, and a woken waiter that does not take the lock ages out after 2 minutes so the next one is woken.

## Limits

- **Pattern matching is heuristic.** It reads the command text, so a heavy run behind a script (`./run.sh`) or an alias is not seen, and a harmless command that mentions a pattern (`git commit -m "add hyperfine"`) is refused. Tune `heavyPatterns`, or set `enforce` to `warn`.
- **Cooperative.** The lock stops sessions that run the mod; a process started by hand, or in a session without it, is not stopped.
- **Machine-wide means one user account.** Sessions of other accounts have other home folders.
- **No time limit on a live holder.** A holder that keeps heartbeating keeps the lock past its expected end; `/hwlock break` is the way out.
- **The waiter wake needs a live session.** A waiting session that has exited is never woken; its entry ages out after 2 minutes.
- **A very narrow race.** If a stale lock is taken over by two sessions at the instant a third reclaims it, the mod checks the renamed directory and puts a fresh lock back, but the check is not atomic with the rename.

## Development

Tests run with `claude plugin test <folder>`; `claude plugin validate <folder>` checks the manifests and type-checks the hooks. Type declarations are laid in `.claude-plugin/types/` by the engine and are not committed.

MIT licensed.
