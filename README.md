# Hardware Lock

A Claude Code mod that keeps concurrent sessions from fighting over the machine. It gives each kind of hardware its own lease (cpu, ram, gpu, vram, attached devices, and each physical disk), so several jobs hammering one HDD do not throttle it, while jobs that need different hardware run in parallel. Sessions never message each other to take turns.

- **One lock per resource.** `cpu`, `ram`, `gpu`, `vram`, `device`, and one `disk-<id>` per physical disk (drive letters on one disk share its lock). A job takes only what it needs.
- **Locked automatically.** A hook around Bash and PowerShell classifies each command: benchmarks, GPU and training jobs, stress and load tests, emulators, flashing, disk-heavy copies and archives, builds and full test suites. A foreground command takes the locks it needs, runs, and gives them back; a background command keeps them until released. A command whose resources another owner holds waits a few seconds in the hook (never past its 10 s budget: past it the command would run unlocked, so on doubt it is refused) and is then refused, naming the holders, and its owner is queued. Quick commands get nothing.
- **All or nothing.** A set of resources is taken whole or not at all, in a fixed order, and what was taken is given back when one is busy, so there is no deadlock. An owner queues for a set and its own mod polls (a file read every 15 s, no model tokens); when all of it is free and the owner is first in line, the mod takes the set for it as a reservation (2 minutes, released if unused) and tells it: a running turn gets a short note, an idle session a short prompt, a subagent a message to its running loop. Only owners that queued are ever woken, and nobody else can take what is reserved.
- **Crash-safe.** The holder refreshes a heartbeat every 30 seconds; a lock with none for 2 minutes is stale and is taken over. Locks are released when the session ends.
- **Advisory load check.** Before a locked job runs, free RAM, CPU load and free VRAM are read (about a second, cached 10 s); a loaded machine gets a note, never a refusal.

## Install

```
/plugin install hardware-lock --marketplace Densetsu152637/Hardware-Lock
```

## Resources and classification

| Resource | What it stands for |
| - | - |
| `cpu` | Timing and CPU-bound work |
| `ram` | Memory-hungry jobs |
| `gpu`, `vram` | The GPU and its memory |
| `device` | Attached boards, phones, emulator USB |
| `disk-<id>` | One physical disk: `disk-1` on Windows (the disk number), `disk-sda` on Linux; the label lists its drive letters or mounts and media, such as `D: E: (HDD, Example HDD)` |

Disks are detected in the background at session start (Windows: PowerShell `Get-PhysicalDisk` with `Get-Partition`, and the mapped network drives from `Get-PSDrive`; Linux: `lsblk -J`), cached 12 hours, and looked at again by `/hwlock status`. Until detection is done, and for a drive letter it did not list, a Windows drive letter locks as its own disk (`disk-F`), and the detection is run again (not more than every 5 minutes). Mapped network drives and UNC paths share one lock, `disk-net`. If detection fails, one `disk` lock stands for all disks, with a toast; a command on it also takes every `disk-*` lock another session holds, and a command on a detected disk also takes `disk`, so the two still exclude each other. A path on no listed mount (overlayfs, ZFS, NFS) locks `disk-unmapped` rather than nothing.

| Command | Locks |
| - | - |
| `cargo bench`, `hyperfine`, `go test -bench`, `npm run bench`, `vitest bench`, `cargo criterion`, `--benchmark` | `cpu` |
| `train*.py`, `torchrun`, `accelerate launch`, `deepspeed`, `vllm serve`, `llama-bench`, `docker run --gpus`, `torch.distributed` | `gpu`, `vram`, `ram` |
| `stress`, `stress-ng` | `cpu`, `ram` |
| `locust`, `wrk`, `ab -n`, `k6 run`, `artillery run`, `vegeta attack`, stress/soak/load test scripts | `cpu` |
| `emulator -avd`, `flutter run`, simulators | `cpu`, `ram`, `device` |
| `esptool`, `avrdude`, `openocd`, `dfu-util`, `probe-rs`, `cargo flash`, `fastboot flash`, `flash <image>` | `device` |
| `robocopy`, `xcopy`, `rsync`, `cp -r`, `dd`, `tar`, `7z`, `zip -r`, `unzip`, `fio`, `diskspd`, `docker build`, `git clone`, `Copy-Item -Recurse`, `Compress-Archive` | the disk(s) of the paths |
| With `lockBuilds` on: `cargo build/test`, `npm run build`, `npm test`, `pytest` (not `-k`, a file or a test id), `dotnet build/test`, `gradle`, `mvn`, `msbuild`, `make`, `cmake --build`, `go test ./...` | `cpu` and the disk of the paths or of the working directory |

The disk is that of the absolute paths in the command (every one, so a copy between two disks takes both; `\\?\` and `\\.\` prefixes are read), else that of the session's working directory; a build takes the disks of its paths and the working directory's. A command that matches several rows needs the union. Listing, dry-run and help forms (`make help`, `make clean`, `make -n`, `tar -t`, `unzip -l`, `7z l`, `--help`, `--version`) need nothing. A command that leaves a job running (a trailing `&`, `start`, `Start-Process`, `nohup`, `setsid`) keeps its locks like a background command. Quoted prose, here-document bodies that are only written or printed, and the like are ignored; text that is executed (`bash -c "..."`, `| bash`, `eval`) is read. Add or exempt rules with `resourcePatterns`.

## Options

Set in the plugin's settings.

| Option | Default | Meaning |
| - | - | - |
| `enforce` | `deny` | `deny`: commands take locks and are refused when another owner holds one. `warn`: they run without locks, with a note. `off`: no check (the tool and `/hwlock` still work). |
| `lockBuilds` | `on` | Lock builds and full test suites (`cpu` and the project's disk). `off`: only benchmarks, GPU jobs, emulators, flashing and disk-heavy jobs are locked. |
| `lockRoot` | empty | Folder for the locks and the waiter queue: an absolute local path (`C:/dir` on Windows, `/dir` elsewhere; relative, `~` and network paths are refused, with a toast, and the default is used). Empty: `.claude/hardware-lock` under your home folder. Every session that should share the locks needs the same value. |
| `resourcePatterns` | empty | A JSON array checked before the built-in table: `[{"pattern": "regex", "resources": ["gpu", "disk"], "label": "my job"}]`. Resources: `cpu`, `ram`, `gpu`, `vram`, `device`, `disk`. An empty `resources` list exempts a matching command. Invalid entries are ignored, with a toast. Replaces the `heavyPatterns` option of 0.1.x. |
| `minFreeRamPercent` | `10` | Load check: note when less RAM than this is free. |
| `minFreeVramMiB` | `1024` | Load check: note when the fullest GPU has less memory free (read with `nvidia-smi` when present). |
| `maxCpuPercent` | `90` | Load check: note when the CPU is busier than this. |

## The locks pane

`/hwlock pane` opens a live pane beside the chat with every lock on the machine.

- **Summary line**: how many locks are held (and how many are yours), how many owners wait, how many resources are free.
- **By holder** (`h`, the default): one card per owner, session then main loop or subagent (named by its task and type, with a running/idle/completed dot for this session's subagents), listing each lock it holds. **By resource** (`r`): one card per held resource. The choice is kept for the session.
- **Each lock**: what it is for, a time bar of held time against the expected end (red once past it), how this session holds it (a running command, taken with the tool or a background job, or a reservation not used yet), and its queue of waiters.
- **Release** on a lock this session took on purpose frees it; a lock a running command uses is freed when that command ends. **Refresh** (`u`) reads the locks at once.
- Free resources are listed on one line; a free resource being handed to a waiter, or with a stale holder, is called out.
- Minimized to a widget in the desktop app, it shows the summary and the first holders only.

It reads the lock folder every 5 seconds while open and right after this session takes or frees a lock, and stops when closed. Subagent names are written into the lock and waiter records, so another session's pane names your subagents too (records from 0.2.x sessions show the agent id instead).

## The command

`/hwlock` with:

- `status` (default): every resource lock, its holder and waiters, the disks, the load, the options and the lock folder.
- `pane`: opens the live [locks pane](#the-locks-pane).
- `release [resources]`: releases this session's locks.
- `break [resources]`: force-clears locks held by other sessions (all of them with no argument). A user-only escape hatch for a holder you know is wedged; the holder is told on its next heartbeat that it lost the lock. It is refused unless it came from the person's own prompt: the terminal (`composer`), Remote Control (`bridge`) or an SDK host such as the desktop app (`sdk`).

## How it works

Each resource lock is a directory, `~/.claude/hardware-lock/locks/<id>`, created with `mkdir`, which fails if the directory exists: that makes creation exclusive across processes (`cmd /c mkdir` on Windows). The owner record (`owner.json`: `{ sessionId, agentId, hardware, reason, acquiredAt, expectedEndAt, heartbeatAt, token, shared, agentName }`) is never written inside the directory: it is written to a temporary file in the root and renamed in, so a write can never recreate a lock that was removed, and the rename fails if the directory is gone. The random `token` is read back after acquiring, and an owner holds the lock only if it reads its own. The heartbeat rewrites each record the same way, and abandons the write if the hold was released meanwhile or the record is no longer its own.

A set is taken in sorted order; when one is held by someone else, the ones just taken are released again and the answer names every holder. A stale lock is renamed to a unique tombstone (`stale-*`; only one contender wins a rename), examined there, and deleted; if what was moved is not stale (a live lock, or one whose owner record is not written yet and whose directory is young) it is put back. A rename that fails while the directory still exists (a virus scanner or indexer on Windows) is retried a few times; if it still fails the session is queued instead of getting an error. At session end the mod does one rename per lock (only if the record is its own) and marks its waiter entries dead; leftover tombstones are swept by the next session that acquires or polls.

If this session's own timers stop for more than 30 seconds (the machine slept or hibernated), no lock is judged stale for the next 2 minutes, so holders that slept too have time to heartbeat again.

Waiters are files under `~/.claude/hardware-lock/waiters/`, one per owner, naming the set it waits for. A waiter keeps its place on a resource only while it could be served now: when everything else it waits for is free (or its own). One that waits on a busy resource keeps no claim on the idle ones, so a cpu-only job runs while a `cpu`+`disk-1` waiter waits for a busy `disk-1`, and an owner holding `disk-1` is never held back from the cpu by a waiter that also needs `disk-1` (no deadlock). Once a waiter could run, newcomers do not take its resources, and the poll takes the whole set for it as a reservation as soon as it is first among the live waiters that could run. A reservation that is not used ages out after 2 minutes. A woken session is no longer queued: if `acquire` then finds something taken, it queues again.

A 0.1.x lock (`~/.claude/hardware-lock/lock`) that is live (fresh heartbeat) counts as holding every resource; it is never written, and a stale one is ignored.

## Limits

- **Classification is heuristic.** It reads the command text, so a heavy job behind a script (`./run.sh`) or an alias is not seen, and a harmless command that names a tool outside quotes (`echo hyperfine`) can still take a lock. Scripts and tools match only when run, not when installed or read. A command with an unclosed quote or heredoc is read as written. Tune `resourcePatterns`, or set `enforce` to `warn`.
- **Per-disk resolution is a heuristic too.** The disk comes from absolute paths in the command or the working directory: relative paths inside a command resolve against the working directory only when no absolute path is present, a path in a variable or a network share is not resolved (that job is not disk-locked), and RAID, spanned or mapped volumes are treated by what the OS reports. Without detection every disk job shares one lock.
- **The load check is advisory.** It reads free RAM, CPU load and `nvidia-smi` free VRAM, cached 10 seconds, and only adds a note; it never refuses a job, and disk activity is not measured. CPU load on Linux is the 1-minute load average over the CPU count.
- **Builds contend.** With `lockBuilds` on, two builds of one project (or of two projects on one disk) take turns; set it to `off` if that is too much, or exempt a command in `resourcePatterns`.
- **Cooperative.** The locks stop sessions that run the mod; a process started by hand, or in a session without it, is not stopped.
- **Machine-wide means one user account.** Sessions of other accounts have other home folders.
- **No time limit on a live holder.** A holder that keeps heartbeating keeps its locks past their expected end; `/hwlock break` is the way out.
- **The waiter wake needs a live session.** A waiting session that has exited is never woken; its entry ages out after 2 minutes.
- **Fairness is best effort, with aging.** A waiter that could run now is served before later ones on the same resources. A waiter that cannot run yet (one of its resources is busy) keeps no claim on the idle ones, so it cannot hold hardware idle or deadlock a holder; but once it has waited 5 minutes it claims its place on all its resources, so jobs that overlap its set one at a time cannot starve it. An owner that holds a lock it took on purpose (with the tool, or kept for a background job) is never held back by that claim, since holding it back could close a cycle of waits. Only the first 8 waiters of a resource are looked at.
- **The hook's wait is short.** A hook that overran its 10 second budget would let the command run unlocked, so the hook waits at most 6 seconds (and only while its budget has more than 2.5 seconds left), then refuses and queues. A command refused while others hold the hardware is retried by the model, or by the person, later; the reservation keeps the hardware for the queued owner meanwhile.
- **Wake delivery.** The main loop is woken with a note (turn running) or a prompt (idle). A subagent is sent a message to its running loop (`$.session.send` to its agent id); if that is not delivered the reservation alone suffices, because the refusal told it to retry the command later and the retry uses the reservation. A subagent that has ended releases its locks and leaves the queue (when its turn completes); the main loop's `release` and `/hwlock release` free its subagents' locks too. The locks a subagent took for a background job are released when it ends, even if the job it started keeps running (a job that must outlive its subagent should be started by the main loop). Before reserving for or messaging a subagent the mod checks that it is still queued and `$.agent.list()` shows it running; if not, nothing is reserved and nothing is sent.
- **A guessed disk can duplicate a known one.** Until the first detection is done, and for a drive letter the detection did not list, the mod locks `disk-<LETTER>`; that placeholder may duplicate a known disk's lock (two ids for one physical disk, so two jobs can overlap there) until the detection is run again, at most 5 minutes later.
- **Races that remain.** A heartbeat checks the record just before renaming its update in, but the check and the rename are two steps: if another session takes the lock over in between, the old holder's record can replace the new one's, and the new holder finds out at its next heartbeat that it lost the lock. A tombstone put back after a takeover race can find a new lock already created; the displaced holder then learns at its next heartbeat that it lost the lock. A holder frozen for over 2 minutes (a stopped process, not a sleeping machine) can lose a lock to a takeover. In every one of these cases a displaced holder is only told it lost the lock; a job it had already started is not stopped, so the two jobs overlap for as long as that job lasts, not just until the next heartbeat.
- **Clock jumps.** Staleness uses the wall clock; a session notices its own sleeps, not another process's clock being changed by hand.

## Upgrading

Reload every session after upgrading. A session still running 0.1.x does not see the 0.2 resource locks, and a 0.2 session sees a live 0.1.x lock only as the old single lock that holds every resource. The `heavyPatterns` option of 0.1.x is gone: `resourcePatterns` replaces it.

## Development

Tests run with `claude plugin test <folder>`; `claude plugin validate <folder>` checks the manifests and type-checks the hooks. Type declarations are laid in `.claude-plugin/types/` by the engine and are not committed. The tests run against an in-memory file system and process runner, so the real `cmd` and file-system behaviour is covered only by the manual check below. The disk and load commands were run once by hand on Windows to confirm the JSON the parsers read.

### Modules

`hooks/hooks.json` loads `hooks/register.ts`, which only wires the hooks; one context object (`state.ts`), reset in place at every register, carries the session's state to every module as the first argument. The engine's loader follows `$` past an import only into a function declaration it can name at the call site, so every function that takes `$` is a `function` declaration (not an arrow), and handlers are dispatched by a `switch`, never looked up in a table.

| Module | What it holds |
| ------ | ------------- |
| `register.ts` | Hook wiring: each hook delegates to the module that owns it. |
| `state.ts` | The context, session state, holds and waits, shared constants, the serial chains. |
| `io.ts` | Engine call wrappers that never throw; waits bounded by a hook's budget. |
| `agents.ts` | Subagent names and whether one still runs. |
| `lockfs.ts` | The lock protocol on disk: layout, owner records, renaming a lock away, the tombstone sweep. |
| `judge.ts` | Staleness (with the sleep guard), the holder of a lock, which hold covers an owner. |
| `take.ts` | Taking one resource's lock. |
| `waiterfs.ts` | The waiting list files. |
| `probes.ts` | Disk detection and its cache, resource ids, live load readings. |
| `panelive.ts` | The status line and the live locks pane's readings. |
| `holds.ts` | Holds: heartbeat, release policy, counting the commands that use them. |
| `acquire-set.ts` | Taking a whole set, all or none, behind whoever is first in line. |
| `waiting.ts` | Queueing, polling, reserving a freed set and waking its owner. |
| `tool.ts` | The `hardware_lock` tool's actions. |
| `toolviews.ts` | The tool's input, schema, description, answers and status views. |
| `command.ts` | `/hwlock`. |
| `guard.ts` | The shell guard on Bash and PowerShell calls. |
| `lifecycle.ts` | Register reset and options, session start and end, turns, the pane's buttons. |
| `pane.tsx` | Drawing the locks pane. |
| `resources.ts` | Public boundary of `rules.ts` (command classification), `disks.ts` (paths, disks, resource names) and `readings.ts` (load readings and the load check). |
| `logic.ts` | Paths and commands of the lock folder, staleness, queue order, the texts the model reads. |
| `records.ts` | Owner, waiter and lease records and their parsers. |
| `demand.ts` | Lease mode: priors per workload class, default shares, checking a tool call's amounts. |
| `jobs.ts` | The parallelism a build command gives in its own flags. |
| `ledger.ts` | Lease mode: the ledger's sums, the fit of a request under the ledger and live clauses, the outside baseline. |
| `ledgerguard.ts` | Lease mode: the machine-wide ledger guard (`v2/guard`) and the `v2/` layout. |
| `leasefs.ts` | Lease mode: leases on disk (commit by rename, settled reads, reclaim, heartbeat record, sweep). |
| `admitcore.ts` | Lease mode: one admission's serial step inside the guard (scan, decide, commit, recheck). |
| `bridge.ts` | Lease mode: bridge records in the 0.3 lock directories while leases hold a resource. |
| `machine.ts` | Lease mode: reading the machine's cores, RAM and GPUs once per session; the session's capacities. |
| `samples.ts` | Lease mode: the machine-wide samples file, freshness, baselines and live readings (pure). |
| `sampler.ts` | Lease mode: taking samples outside the guard (RAM, GPU memory and compute, disk load), the 8 s machine-wide sampler, and the live inputs of a request. |
| `plan.ts` | Lease mode: a job's demand or a tool call's amounts as a ledger request (elastic, shares, exclusive). |
| `admit.ts` | Lease mode: one admission (0.1 lock, readings, 0.3 locks, bridges, the serial step). |
| `leasehold.ts` | Lease mode: this session's leases: cover, heartbeat (records and bridges), release and shrink. |
| `leaseclaim.ts` | Lease mode: a command's lease or the tool lease that covers it; the tool's own lease. |
| `leaseguard.ts` | Lease mode: the shell guard's path. |
| `leasetool.ts` | Lease mode: the tool's acquire and release, and `/hwlock break` of leases. |
| `leaseviews.ts` | Lease mode: refusals and holders as the texts and answers show them. |
| `shelljob.ts` | What both shell guard paths share: the job, refusal text and queueing, advisory notes. |
| `queueclaims.ts` | Lease mode: what waiters ahead claim (servable or aged; a 0.3 waiter wants its resources whole). |
| `diskload.ts` | Lease mode: disk load from raw counters (Windows perf data, /proc/diskstats), deltas, NVMe peaks (pure). |
| `profiles.ts` | Lease mode: learned profiles: attribution rules, p90 runs, EWMA factor, floor, bounded store (pure). |
| `profilesio.ts` | Lease mode: attribution at the heartbeat and learning at release, under the guard. |
| `seek.ts` | Lease mode: the HDD seek penalty for mixed jobs (pure). |
| `leasestatus.ts` | Lease mode: holders, grants of capacity, measured use and notes per resource, for status, the pane and the tool. |
| `adjust.ts` | Lease mode: the adjustJobs rewrite of a build to the job count that fits (pure). |
| `capacity.ts` | Lease mode: the capacity of each resource and reading the machine's cores and memory. |

### Manual two-session smoke check (Windows)

Use a scratch lock folder so your real locks are untouched: set the `lockRoot` option to a path with a space, for example `C:\Temp\hw lock test`, in both sessions (the same value in each), then restart or reload them. Without `lockRoot` the folder is `.claude\hardware-lock` under `USERPROFILE`, and the only way to move that is to redirect `USERPROFILE`, which also moves Claude Code's own configuration folder; prefer `lockRoot`.

1. Start two Claude Code sessions, A and B, with the mod loaded. In each, run `/hwlock`: both list the resources free, the disks found (with drive letters and HDD/SSD), and the same root.
2. In A call `hardware_lock` with `acquire` for `cpu` and `disk:D:`; in B for `gpu`: both succeed. In B then acquire `disk:E:` (the same physical disk as D): `acquired: false` with A as holder, and B is queued.
3. In B run a build in a folder on D: it is refused naming A and the disk; a build on C runs.
4. Have A release. Within about 15 seconds B is woken (a note if a turn is running, a prompt if idle).
5. With B holding `cpu`, end its process from Task Manager (kill, not `/exit`). In A, queue with `acquire` for `cpu`; after about 2 minutes A is woken and takes the lock over. Check that the lock folder holds no `stale-*` directory a minute or so later.
6. With one session holding a lock, type `/hwlock break` in the other, in the desktop app: it is cleared, and the holder is told it lost it at its next heartbeat (within 30 seconds).
7. Close both sessions normally and confirm the `locks` folder holds no directories.

MIT licensed.
