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
| `lockRoot` | empty | Folder for the lock and the waiter queue: an absolute local path (`C:/dir` on Windows, `/dir` elsewhere; relative, `~` and network paths are refused, with a toast, and the default is used). Empty: `.claude/hardware-lock` under your home folder. Every session that should share the lock needs the same value. |
| `heavyPatterns` | empty | Regular expressions (case-insensitive), separated by newlines or `;`, tested against each Bash and PowerShell command. Empty uses the built-in set; a value replaces it. An invalid entry is ignored, with a toast. |

The built-in set covers `cargo bench`, `--benchmark`, `hyperfine`, `go test ... -bench`, `npm run bench`, `train*.py`, `torchrun`, `accelerate launch`, `deepspeed`, `cargo criterion`, `vitest bench`, `llama-bench`, `vllm serve`, `docker run --gpus`, `python -m torch.distributed.run`, `stress`, `stress-ng`, `locust`, `wrk`, `ab -n`, `k6 run`, `artillery run`, `vegeta attack`, `npm run stress-test` and similar scripts, `soak_test.py` and similar, `emulator -avd`, `flutter run`, `espflash`, `esptool`, `avrdude`, `openocd`, `dfu-util`, `probe-rs`, `cargo flash`, `fastboot flash`, and `flash <image>.bin|hex|elf|uf2|img`. `nvidia-smi` as a query is not matched; neither are ordinary `npm test`, `cargo test` or `pytest`.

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

The lock is a directory, `~/.claude/hardware-lock/lock`, created with `mkdir`, which fails if the directory exists: that makes creation exclusive across processes (`cmd /c mkdir` on Windows). The owner record (`owner.json`: `{ sessionId, hardware, reason, acquiredAt, expectedEndAt, heartbeatAt, token }`) is never written inside the directory: it is written to a temporary file in the root and renamed in, so a write can never recreate a lock that was removed, and the rename fails if the directory is gone. The random `token` is read back after acquiring, and the session holds the lock only if it reads its own. The heartbeat rewrites the record the same way, and abandons the write if the session released meanwhile (a generation counter) or the record is no longer its own.

A stale lock is renamed to a unique tombstone (`stale-*`; only one contender wins a rename), examined there, and deleted. If what was moved is not stale (a live lock, or one whose owner record is not written yet and whose directory is young) it is put back. A rename that fails while the directory still exists (a virus scanner or indexer on Windows) is retried a few times; if it still fails the session is queued as a waiter instead of getting an error. At session end the mod does one rename (the lock to a tombstone, only if the record is its own) and marks its waiter entry dead; leftover tombstones are swept by the next session that acquires or polls.

If this session's own timers stop for more than 30 seconds (the machine slept or hibernated), no lock is judged stale for the next 2 minutes, so holders that slept too have time to heartbeat again.

Waiters are files under `~/.claude/hardware-lock/waiters/`; the earliest live waiter is woken first, and a woken waiter that does not take the lock ages out after 2 minutes so the next one is woken. A woken session is no longer queued: if `acquire` then finds the lock taken, it queues again.

## Limits

- **Pattern matching is heuristic.** It reads the command text with prose removed: the contents of quoted strings, and heredoc or PowerShell here-string bodies that are only written to a file or printed (`cat`, `tee`, `>`, `Set-Content`, `Out-File`, `Add-Content`), are ignored. Executed text is kept: a body piped into or named with a shell or interpreter (`bash <<EOF`, `| bash`, `iex`, `<<<`), and quoted text in command position, after an interpreter and its flags (`bash -c "..."`, `python "x.py"`, `powershell -Command "..."`), after `cmd /c`, `eval`, `iex`, `Start-Process` or `-ArgumentList`, or inside `$(...)` or backticks. Wrappers such as `sudo`, `time`, `nohup`, `nice -n N`, `env` and `timeout N` and `VAR=value` prefixes are skipped. A command with an unclosed quote or heredoc is matched as written. A heavy run behind a script (`./run.sh`) or an alias is not seen, and a harmless command that names a tool outside quotes (`echo hyperfine`) can still be refused. Scripts such as `train.py` and tools such as `esptool` or `deepspeed` match only when run (through an interpreter, `./`, or at the start of a command), not when installed or read. Tune `heavyPatterns`, or set `enforce` to `warn`.
- **Cooperative.** The lock stops sessions that run the mod; a process started by hand, or in a session without it, is not stopped.
- **Machine-wide means one user account.** Sessions of other accounts have other home folders.
- **No time limit on a live holder.** A holder that keeps heartbeating keeps the lock past its expected end; `/hwlock break` is the way out. `break` is refused unless it came from the person's own prompt: the terminal (`composer`), Remote Control (`bridge`) or an SDK host such as the desktop app (`sdk`); notifications, schedules, peers, plugins and unclassified origins are refused.
- **The waiter wake needs a live session.** A waiting session that has exited is never woken; its entry ages out after 2 minutes.
- **Races that remain.** A heartbeat checks the record just before renaming its update in, but the check and the rename are two steps: if another session takes the lock over in between, the old holder's record can replace the new one's, and the new holder finds out at its next heartbeat that it lost the lock. A tombstone put back after a takeover race can find a new lock already created; the displaced holder then learns at its next heartbeat that it lost the lock. A holder frozen for over 2 minutes (a stopped process, not a sleeping machine) can lose the lock to a takeover. In every one of these cases a displaced holder is only told it lost the lock; a heavy run it had already started is not stopped, so the two runs overlap for as long as that run lasts, not just until the next heartbeat.
- **Clock jumps.** Staleness uses the wall clock; a session notices its own sleeps, not another process's clock being changed by hand.

## Development

Tests run with `claude plugin test <folder>`; `claude plugin validate <folder>` checks the manifests and type-checks the hooks. Type declarations are laid in `.claude-plugin/types/` by the engine and are not committed. The tests run against an in-memory file system and process runner, so the real `cmd` and file-system behaviour is covered only by the manual check below.

### Manual two-session smoke check (Windows)

Use a scratch lock folder so your real lock is untouched: set the `lockRoot` option to a path with a space, for example `C:\Temp\hw lock test`, in both sessions (the same value in each), then restart or reload them. Without `lockRoot` the folder is `.claude\hardware-lock` under `USERPROFILE`, and the only way to move that is to redirect `USERPROFILE`, which also moves Claude Code's own configuration folder; prefer `lockRoot`.

1. Start two Claude Code sessions, A and B, with the mod loaded. In each, run `/hwlock`: both report the lock free and the same root.
2. Ask both to call `hardware_lock` with `acquire` at about the same time. Exactly one gets `acquired: true`; the other gets `acquired: false` with the holder and `queued: true`. `/hwlock` in either shows one holder and one waiter.
3. In the loser, run a command that matches a heavy pattern (for example `cargo bench`): it is refused. In the winner the same command is allowed.
4. Have the winner call `release`. Within about 15 seconds the loser is woken (a note if a turn is running, a prompt if idle) and can acquire.
5. With the loser now holding the lock, end its process from Task Manager (kill, not `/exit`). In the other session, queue with `acquire`; after about 2 minutes the waiter is woken and takes the lock over. Check that the lock folder holds no `stale-*` directory a minute or so later.
6. With one session holding the lock, type `/hwlock break` in the other, in the desktop app: the lock is cleared, and the holder is told it lost the lock at its next heartbeat (within 30 seconds).
7. Close both sessions normally and confirm the lock folder has no `lock` directory.

MIT licensed.
