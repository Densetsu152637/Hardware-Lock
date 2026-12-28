# Hardware Lock

Hardware Lock coordinates foreground jobs across Claude Code, Codex and other shell-capable agents. Claude Code can lock jobs automatically. [Use the Node.js runner](docs/agents.md) for explicit requests from other clients. Since 0.4 it admits jobs by **weighted leases**: each job is granted an amount of each resource it needs (cpu cores, MiB of RAM and of each GPU's memory, load units of each GPU's compute and of each physical disk), many small jobs or one large job run at once, and admission never knowingly overflows RAM, VRAM, a disk's I/O or a GPU's compute. Estimates start from static priors and are then learned from measurements on this machine. Sessions never message each other to take turns. The 0.3 model (one mutex per resource) stays available with `lockModel: mutex`.

- **Shares of each resource.** `cpu`, `ram`, `gpu`/`vram` (and `gpu-<i>`/`vram-<i>` for further GPUs), `device`, and one `disk-<id>` per physical disk. A job takes only what it needs, in the resource's unit; two `cargo build -j 8` on a 16-core machine both run, a third waits.
- **Locked automatically.** A hook around Bash and PowerShell classifies each command: benchmarks, GPU and training jobs, stress and load tests, emulators, flashing, disk-heavy copies and archives, builds and full test suites. A foreground command takes the locks it needs, runs, and gives them back; a background command keeps them until released. A command whose resources another owner holds waits a few seconds in the hook (never past the hook's time cap: the plugin's own 10 s, or the host's budget when that is smaller; reaching the cap refuses the command, and only overrunning the host's budget would let it run unlocked, so on doubt it is refused) and is then refused, naming the holders, and its owner is queued. Quick commands get nothing.
- **Serial admission, shared holding.** Every admission decision, in every session, runs inside one machine-wide serial section (the ledger guard, held for the decision only); committed leases then coexist up to capacity. A lease counts its full grant for its whole life, except for a share of a solid-state disk that has gone unused for minutes (see *Idle disk shares*).
- **All or nothing.** A set of resources is granted whole or not at all, in one decision, so there is no deadlock. An owner queues for a set and its own mod polls (a file read every 15 s, no model tokens); when all of it is free and the owner is first in line, the mod takes the set for it as a reservation (2 minutes, released if unused) and tells it: a running turn gets a short note, an idle session a short prompt, a subagent a message to its running loop. Only owners that queued are ever woken, and nobody else can take what is reserved.
- **Crash-safe.** The holder refreshes a heartbeat every 30 seconds; a lock with none for 2 minutes is stale and is taken over. Locks are released when the session ends.
- **Measured.** RAM, VRAM, GPU compute and disk load are sampled outside the guard (every 8 s while leases or waiters exist); RAM and VRAM admissions need a reading at most 10 s old wherever a probe works, and measured use beyond the grants counts as outside use.
- **Advisory load check.** In both lock models, free RAM, CPU load and free VRAM are read before a locked job runs (a shell command that only builds skips this); a loaded machine gets a note, never a refusal. Lease mode also enforces the RAM and VRAM margins.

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
| With `lockBuilds` on: a test program Cargo built, started directly (`<target>/debug/deps/<name>-<hash>`), on `cpu` and `ram` with `--test-threads` as its cores | `cpu`, `ram` |
| A `cargo test` or such a program that uses the graphics card (see below) | also `gpu`, `vram`, `ram` |
| With `lockBuilds` on: `cargo build/test`, `npm run build`, `npm test`, `pytest` (not `-k`, a file or a test id), `dotnet build/test`, `gradle`, `mvn`, `msbuild`, `make`, `ninja`, `cmake --build`, `go test ./...` | `cpu` and the disk of the paths or of the working directory |
| With `lockBuilds` on: a whole test suite: `node --test`, `tsx --test`, `jest`, `vitest run`, `playwright test`, `deno test`, `python -m unittest`. One named test file (also with a name filter) and listings are free. `bun test` counts as `npm test` does | `cpu`, `ram` and the disk of the paths or of the working directory |

With `lockBuilds` on, a `cargo test` or a built test program uses the graphics card when its test name or arguments hold one of the words `gpu`, `cuda`, `nvidia`, `vulkan`, `wgpu`, `metal`, `opengl`, `directx`, `dx11` or `dx12` (`_` and `-` separate words; a program's folders, the values of `--skip`, `--exclude`, `--manifest-path` and `--target-dir`, and redirect targets do not count; `--no-run` uses no card). Say it explicitly with `HWLOCK_GPU=1` in front of the run, or `HWLOCK_GPU=0` when such a name uses no card; `export HWLOCK_GPU=1` or `$env:HWLOCK_GPU=1` holds for the rest of the line. No other test tool is looked at.

The disk is that of the absolute paths in the command (every one, so a copy between two disks takes both; `\\?\` and `\\.\` prefixes are read), else that of the folder the command runs in: the shell's folder, moved by the `cd`, `pushd` and `Set-Location` of the line. A build takes the disks of its paths and of that folder, so the disk of the folder the session was started in counts only when the command runs there or names it. When the folder cannot be told (a here-document, a `cd` to a variable, a subshell), the session's folder is assumed. A refusal says for each disk why it is counted. A command that matches several rows needs the union. Listing, dry-run and help forms (`make help`, `make clean`, `make -n`, `tar -t`, `unzip -l`, `7z l`, `--help`, `--version`) need nothing. A command that leaves a job running (a trailing `&`, `start`, `Start-Process`, `nohup`, `setsid`) keeps its locks like a background command. Quoted prose, comments, here-document bodies that are only written, printed or handed to `gh` or `git commit`, and the unquoted arguments of `echo`, `printf`, `grep` and `rg` are ignored (quotes and escapes follow the rules of the tool the command is given to, Bash or PowerShell, so `'it'\''s'` is one quoted word); text that is executed (`bash -c "..."`, `| bash`, `eval`, `$(...)`) is read. Of a program given to Python on standard input (`python - <<EOF`) only the commands its `subprocess` and `os.system` calls start are read; where that cannot be told for certain (a command in a variable, `exec`, a module outside the standard list), the whole program counts. A Node program on standard input counts not at all without a way to start a process, and whole with one. Add or exempt rules with `resourcePatterns`.

## Lease mode (0.4, the default)

**Capacity** of each resource, in its unit:

| Resource | Unit | Capacity |
| - | - | - |
| `cpu` | logical core | Windows `NumberOfLogicalProcessors` (summed), Linux `nproc`, macOS `sysctl hw.logicalcpu`, cut to `cpuMaxUtil` %; measured as busy cores (Windows `% Processor Time` × cores, Linux `/proc/stat` deltas between samples), outside use up to `cpuMarginCores` counting as noise |
| `ram` | MiB | total less a reserve of the larger of 2 GiB and `minFreeRamPercent` |
| `vram`, `vram-<i>` | MiB | the GPU's `memory.total` (nvidia-smi) less `minFreeVramMiB` |
| `gpu`, `gpu-<i>` | load unit (100 per GPU) | 100 × `gpuMaxUtil` % |
| `disk-<id>` | load unit (100 per disk) | 100 × `diskMaxUtil` % (default 95) |
| `device` | slot | 1 |

A resource whose capacity is not detected (no `nvidia-smi`, an unknown OS) falls back to a 0.3 mutex: capacity 1, every demand 1. The `capacity` option overrides any id. A GPU job runs on GPU 0 unless the command sets `CUDA_VISIBLE_DEVICES`.

**Demand.** Each built-in rule has a prior *(estimates)*: `cargo build/test` `j` cores, `1024 + 768·j` MiB, disk load 30 (disk loads here are for mechanical and unknown disks; of a **solid-state disk** every such job books 5, a bulk copy, archive or clone 20); `make`/`ninja`/`cmake --build` `j`, `512 + 512·j`, 30; `dotnet`/`msbuild` `j`, `1024 + 512·j`, 30; `gradle`/`mvn` `j`, 4096, 30 (without a count `msbuild` runs 1, `mvn` 2); `go test ./...` `j`, `1024 + 256·j`, 30; npm build/test 2 cores, 2048, 20; `pytest` 1 core (`-n N`: N), 1024, 20; benchmarks and load generators the whole cpu and 1024 MiB; `stress` cpu and ram whole; training 2 cores, 4096 MiB, GPU compute 100 and VRAM whole; `vllm serve`/`docker --gpus` the same with compute 60; `llama-bench` and `nvidia-smi` clocks the whole GPU; emulators 4 cores, 4096 MiB and the device; flashing the device; bulk copies, archives, `git clone`, `docker build` disk load 80; `fio`, `diskspd`, `dd` the whole disk. `j` is the build tool's own flag (`-j N`, `--jobs N`, `-jN`, `CARGO_BUILD_JOBS=N`, `/m:N`, `--max-workers=N`, `pytest -n N`; `make -j`, `ninja -j 0`, `/m`, `-n auto` mean every core; cargo's `-j -N` every core but N), else the tool's default (every core; `make` 1). `cargo test` takes at least as many cores as test threads. A user rule may give `demand` (`{"cpu": 4, "ram": 2048}`, numbers or `"all"`); without it each of its resources is taken whole, as in 0.3. A line with several commands takes the larger amount per resource.

Test runners: `j` cores and disk load 20. `node --test`: `j` is `--test-concurrency=N` (default: all cores but one; 1 with `--test-isolation=none`), 2048 MiB. `jest`, `vitest run`: `--maxWorkers=N` (`-i`: 1; default all but one), 2048 MiB. `playwright test`: `--workers=N` (default half the cores), 4096 MiB. `deno test`: 1 core, all with `--parallel`, 1024 MiB. `unittest`: 1 core, 1024 MiB. A refusal writes a count that fits with the runner's own flag.

**The tool.** `hardware_lock acquire` with resource names only takes the **default share**: cpu 1 core, ram and vram 25 %, GPU compute 50 %, disk load 25 % (5 % of a solid-state disk), a device whole (`defaultShares` changes them). `amounts` gives exact figures (`{"cpu": 4, "ram": 8192}` or `"all"`), `exclusive: true` takes every named resource whole, as 0.3 did. An amount of `cpu`, `gpu` or a disk that equals its capacity (24 of 24 cores) means the whole of it, as `"all"` does (since 0.5.0): it is judged by the leases alone, because the desktop always uses a little of a load, and as a plain amount beside that use it could never be granted. `ram` and `vram` stay exact amounts, judged with what is really in use. Answers carry `granted`, `capacity`, and when refused the holders with their amounts and, for a build, `fitsWith` (a job count that fits now).

**Look first, or stay.** `peek` takes the inputs of `acquire` and says whether they would be granted now: what is short, every holder with its own estimate of its end, how many wait before you, and `largestNow`, the most of each resource that fits now. It is the admission's own decision on a look, so it takes, queues and writes nothing, and it can be outdated at once. `wait` is for an agent with nothing else left to do: refused, the call stays open in line, at no token cost, and returns with the lease **held**, not reserved. After a refused command or acquire it needs no `resources`, also when the set has been reserved for you since. It has the place of any queued owner; a main loop and each of its subagents are owners of their own.

- One call waits at most 9 minutes (`maxWaitMinutes` for less), then answers `Still queued, place N`: the owner stays in line and the next `wait` keeps the place, and counts as asking again (see *Backfill* for what happens after 30 minutes without). A subagent that ends its turn leaves the line. The engine drops a hook after 10 s of its own time (40 s in some builds), even for a tool the plugin registered, but does not count a running process, so the wait sleeps in small child processes (`ping` on Windows, else `sleep`). Its time runs also while other lock work of the session is held up. A `wait` refused before it is in line (an unknown resource, an amount above capacity) names in `reservation` what was reserved for its owner meanwhile.
- A cancelled wait, or one whose subagent or session ended, leaves the line; a lease granted at that moment goes back.
- **No hold-and-wait.** `wait` is refused while its owner keeps a lease (or its main loop shares one with it), because nobody could release it meanwhile: release it and wait for the full set. A lease the main loop does not share is not seen, so do not start a subagent that must wait for what you hold. While a `wait` is open its owner's `acquire` is refused, and a wait whose owner comes to hold something ends, its place kept.

**Admission** (one decision inside the guard, all or none): the ledger clause `Σ grants + request ≤ capacity` for every resource (an exclusive lease counts as the capacity, a live 0.3 lock as the whole resource); for measured resources also the live clause `outside + Σ grants + request + margin ≤ total`, where for memory `outside = max(baseline, used − Σ grants)`, the baseline raised at once when `used − Σ grants` exceeds it and otherwise decaying toward it by EWMA at every sample, never under the outside use measured with no lease on the resource; for loads (cpu, disk, GPU compute) `outside = max(used − Σ grants the reading already saw, 0)` from the fresh reading (later grants count in full), so a lease's past overuse never holds waiters out. For memory the total is physical RAM or the GPU's VRAM and the margin `minFreeRamPercent` or `minFreeVramMiB`; for load the total is the ceiling and the margin 0. Waiters ahead claim their demand when they could run now (judged with the live readings, so a head that measured outside load refuses claims nothing), or once they have waited 5 minutes and the leases are what hold them back (a 0.3 waiter wants its resources whole); an owner holding a pinned tool lease on a resource is exempt from aged claims there. See *Backfill* under Known limits. A refusal names the holders and queues the owner with what it asked; the poll commits a reservation lease (2 minutes) when it fits, and the owner's next command or acquire converts it. On a spinning disk, two jobs that are not both read-heavy count 1.3 × their summed load *(est.)*.

**Idle disk shares** (since 0.4.10). A build may hold 25 units of a disk for an hour and touch it only in the first minutes. So a lease that is **more than 5 minutes old** (on an **NVMe** disk: more than 20 seconds) counts on a **solid-state disk** only with what is still used: all such leases together count the busiest load of the last 3 minutes plus 10 units, each of them at least 5 and at most its grant. Example: six leases hold 89 of 95 units and the disk is idle; they count 30, so 65 are free, and a job admitted into that room counts in full for its first 5 minutes (NVMe: 20 seconds).

- *Why 5 minutes*: a build gets to its compile within a couple of minutes, the 3 minutes of evidence then lie wholly within the lease's life, and it is also when a waiter at the head of the line starts to reserve room. A lease taken with the tool may stand idle long before its build starts: every command that needs a disk and runs inside it starts its 5 minutes anew (noted in `used.json` beside the lease; the command waits at most 1.5 s for that note, and a slower one is finished behind it). Not seen: disk work the rules do not recognise, and commands of a session older than 0.4.10; there only the measured load counts.
- *Why 20 seconds on NVMe*: such a disk does the work of many jobs side by side, and overbooking it for a moment only slows them down, while 5 minutes of full grants held jobs back from a disk that was nearly idle. In 20 seconds at least one reading falls into the lease's own life. A SATA disk is some ten times slower and keeps the 5 minutes.
- *Evidence*: the raw disk counters, read about every 8 s and kept as spans in `v2/samples.json`. A span counts the larger of the busy share and the throughput share. The spans must cover the 3 minutes without a gap (none over 30 s) and end at most 10 s ago. No reading, a failed or old one, counters that stand still, run back or never counted anything: every lease counts in full.
- *When the disk gets busy again*, the next reading (at most 10 s later) stops new admissions, and the burst counts for 3 minutes. Nobody's lease is taken away or changed. Jobs that all start using the disk at the same moment share it more slowly until some end: that is the price of the rule, and why it is not applied to memory.
- *Always in full*: younger leases, whole-disk leases (`exclusive`, `"all"`), reservations, external holders, disks that are mechanical (parallel access hurts them most) or of unknown kind, and cpu, RAM, GPU, VRAM and devices.
- *The queue* is unchanged: the room goes to whoever waited longest and fits, and after 5 minutes a large request at the head reserves it. While a session older than 0.4.10 has such a claim, the disk counts in full for everybody behind it (next section); while one of 0.4.10 or 0.4.11 has it, an NVMe disk keeps the 5 minutes.

`status` shows, per resource, `used` (granted), `counted` (what an admission reckons with), `measured` (now) and for a disk `busiestLast3Min`; a job was admitted because `counted` plus its request stayed within `capacity`, even where `used` is above it.

**Older sessions on the same lock folder.** 0.4.0 to 0.4.9 count every grant in full. They never overbook, but where newer sessions filled idle room they see more granted than the capacity and wait until enough of it is released. So that this wait ends, entries in line written by 0.4.10 carry a mark (`idleShares`), and as soon as an entry without it has a claim (it fits by the full grants, or it has waited 5 minutes), newer sessions behind it count that disk in full, as before 0.4.10: no job passes it into idle room, the running ones end, and it is served, at the latest when the jobs admitted before that have ended. `status` then shows `countedInFullFor`. The price: while older sessions keep waiting for a disk, the new rule helps nobody behind them. The samples file they write lacks the disk record; a newer session carries the record on from the counters in it, a session that has just started takes over what the others watched, and where nobody has a record everything counts in full until 3 minutes were watched. Reload the older sessions to get the new rule everywhere.

**"The hardware lock was busy and could not be checked in time."** The command was refused because no decision was reached within the hook's time, not because the hardware is taken (a refusal that was judged keeps its holders, even when a retry runs out of time): another session held the ledger guard (one admission at a time) for the whole wait, another command or subagent of this session was being admitted, a lease or the waiting list could not be read, or starting processes was very slow. The owner is then in line for what the command asks, from the moment of its first refusal; asking again keeps the place, and so does a reload of the plugin in the running session, or a resume within 20 minutes of a crash (for its main loop; from 2 minutes after its last heartbeat until the resume, others do not wait for it). A session that ends normally or is cleared leaves the line, so after resuming it has to ask again and starts at the back. The entry is written in the background and tried again every 15 s, so other sessions may see it a little late. The place holds while the session runs (a subagent's while it runs) and its entry is refreshed; it ends when the set is reserved for the owner, and a reservation not used within 2 minutes goes to the next in line.

**Measurement.** Windows: one PowerShell call reads free RAM, the `\Processor(_Total)\% Processor Time` counter (LoadPercentage where it is absent) and the raw `Win32_PerfRawData_PerfDisk_PhysicalDisk` counters (deltas between two readings, so it is locale-independent); Linux: `/proc/meminfo`, `/proc/stat` (busy cores from the jiffies delta to the previous sample), `/proc/diskstats` (io_ticks and sectors); everywhere `nvidia-smi --query-gpu=index,utilization.gpu,memory.used,memory.total`. Disk load is the busy share for HDD, SATA SSD and unknown media, and for NVMe and SCM the throughput share of the disk's learned peak (decaying 1 % a day; priors NVMe 2000 MB/s, SATA SSD 450, unknown 150). Samples go to `v2/samples.json`, shared by every session. A resource measured before on this machine but without a fresh reading queues ('waiting for a reading'); one never measured here (no probe, macOS disks and GPUs) is admitted on the ledger alone, which status reports as "ledger only (no probe)".

**The owner at the PC** (`ownerActive`, on by default). Every sample also carries when mouse or keyboard were last used: on Windows the same PowerShell call asks `GetLastInputInfo`, on macOS `ioreg` is read; Linux has no cheap way that every desktop answers, so it is unknown there and counts as not active. For `ownerActiveMinutes` (5) after the last input, new admissions leave cores free (`ownerReserveCores`; by default one in six and at least 2, so 4 of 24) and the same share of the RAM. Then the full capacity counts again.

- Nothing that runs is stopped or shrunk, so right after you come back the reserve can still be in use; it fills as jobs end.
- A `cargo` or `ninja` build without a job count, also a line of several `cargo` commands, is held to the cores left (`CARGO_BUILD_JOBS`, `-jK`, `RUST_TEST_THREADS`), unless your permission rules allow only the command as written (see `lowPriority`; the limit itself does not depend on that option). This only lowers a count: one that is already at or below the cores left, in the environment or in Cargo's configuration (`build.jobs`), stays. Where that configuration names `jobs` in a form the lock does not read, or includes another file, the command is left as written, and its result names the file.
- The count a build was queued with stays its limit once you have left the PC: what was reserved for it is sized for that. In a lease taken with the tool such a build runs no more jobs than the lease holds cores, whether you are there or not, unless the lease is too small to build in (under a quarter of the cores); a command that can use more cores than its lease holds says so in its result.
- The reserve cannot hold any other command that uses every core: `dotnet build`, `msbuild -m`, `cmake --build` without a count, `pytest -n auto`, `gradle`, `go test`, one that names a larger count (`-j 24`), and a build whose text may not be changed. Its lease says all it uses, and it runs alone: it waits until no other job holds cores, and none that needs cores is started beside it, also after you left. Give it a count to keep the cores free.
- No job starves. The reserve of cores and RAM holds beside other jobs and gives way to a job that could not run beside it even alone; that one runs once the others are done, and what your own programs use of the reserve does not hold it out. The line works as always: a job that has waited 5 minutes has the next capacity kept for it. A `hardware_lock` acquire for more cores than are left is one of those: it holds all it asked for, runs alone, and its answer says how many cores are left. A command that can use more cores than the tool lease it runs in says so in its result.
- `/hwlock status` reads the last input anew when no sample is fresh and says `owner active, 4 cores and 10922 MiB of RAM reserved`. The tool's status and a refusal go by the latest sample; when that is old, status says how old.
- Input an agent makes counts only when it goes through the system's own mouse or keyboard, as desktop control does: it then looks like yours, and the reserve stays for 5 minutes after it. Browser automation inside the page (DevTools protocol) does not count. The cost is only the reserve; no job is refused for good.
- A job in line that has to wait for you to leave, or for the load of other programs to pass, keeps its place however often it is asked for again.
- Sessions before 0.5.1 on the same lock folder know no reserve and may fill it. Their leases and places in line count as before. They write the samples without the last input; a newer session then keeps what it knows and measures again at most once a minute.
- This is separate from the switch "I'm using the PC" below, which is stricter; with both on, the lower core limit counts.

**Low priority** (`lowPriority`, `always` by default, both lock models). A command the lock admits starts below normal priority, whoever is at the PC, and all it starts inherits that. A statement in front of the command lowers its own shell: in Bash `renice`, or `perl` in Git for Windows, which has no `renice`; in PowerShell the process's `PriorityClass`. The command's text follows unchanged, so output, exit code and quoting stay. It takes about 40 ms in Git Bash and 20 ms in PowerShell. A command runs at normal priority, and says so in its result, when a permission rule allows it but not the longer text (such as `Bash(cargo build:*)`), when the longer text is denied, when the engine does not answer within 20 ms and has not answered for the same command in the last 5 minutes, when the command as written is asked about but the longer text is not, and when PowerShell text starts with `param`, `using` or a named block. Work handed to a service that already runs (Docker, a build daemon) keeps that service's priority. Set it `off` for benchmarks.

Where you or the auto-mode classifier are asked about a command, the question is about the longer text, and that is what runs. With `lowPriority` set to `on` the command then runs at normal priority instead, and the question shows at most the job limit for the active owner. A command that a narrow rule allows keeps that rule; to have it lowered as well, allow the longer text too (`Bash`, or the shown statement beside `Bash(cargo build:*)`). PreToolUse hooks of other plugins always see the text that runs. The permission checks (two, three for a build held to the cores left) run at once; two took about 4 ms together in a live session, and reading Cargo's configuration 10 ms more. When they take over 20 ms, the answer for the same command from the last 5 minutes counts: a rule that asks about the command as written, added within that time, can then be passed over.

**Learning** (`learn`, on by default). Each holder attributes the newest machine sample every 8 s: an interval where its lease was the only one on a resource gives a full sample (measured − baseline; for memory the reading at its admission), a shared interval only a raise-only sample when measured use exceeds 1.1 × the summed estimates. At release a lease with at least 2 samples takes its run value (the peak sample for ram, so short link-phase spikes are covered; the p90 for everything else) and updates `v2/profiles.json` under the guard (key `class|resource`, factor over the prior as an EWMA with α 0.3). After 3 runs the estimate is `prior(j) × max(f × 1.2, floor)` (floor 0.5 for ram and vram, 0.25 otherwise), capped at capacity; exclusive classes are never learned down. `/hwlock profiles` lists the entries; `/hwlock profiles reset [class]` and `reset baseline` clear them.

**adjustJobs** (off by default). On, a `cargo`, `make`, `ninja` or `cmake --build` build with no job count is rewritten to the largest count that fits now (`export CARGO_BUILD_JOBS=K;` / `$env:CARGO_BUILD_JOBS='K';`, `-jK`, `--parallel K`); never with a count given, several builds, or unbalanced quotes. The permission prompt sees the rewritten command, so an allow rule such as `Bash(cargo build:*)` may no longer match. Off, a refusal suggests a `-j` that fits.

**On disk**, under the lock root: `v2/guard/` (the ledger guard, stale after 10 s), `v2/leases/<owner>-<ms>-<rand>/lease.json` (built in `v2/tmp/` and committed by renaming the directory), `v2/samples.json`, `v2/profiles.json`. While a lease holds a resource, its 0.3 lock directory `locks/<id>` holds a **bridge** record (`sessionId: hardware-lock-v2`, label `shared leases (0.4)`), so 0.3 sessions see it held; a lease on GPU 0 bridges both `gpu` and `vram`. Leases heartbeat every 30 s and are reclaimed after 2 minutes without one. See the [lease contract](docs/lease-contract.md) for the schema and lock root rules.

## Nearly full disks

A Cargo build or test run (`cargo build`, `cargo test`) is refused when the volume of its target folder has less free space than `minFreeDiskGiB` (30), or less than 10 percent of a volume under 300 GB when that is smaller. The refusal names the volume, its free space and the limit; nothing is taken or queued, since waiting frees nothing, and in `warn` mode the command runs with a note.

Checked is the folder `--target-dir` names, else `CARGO_TARGET_DIR` as the line or the session's environment sets it, else the folder the build runs in, where the line holds only `cd`, `CARGO_TARGET_DIR` settings and Cargo commands up to the build. Nothing else is refused (no other build tool, `docker build`, copy or archive, and no line with another program, shell or variable before the build, `--manifest-path`, `--config` or `cargo clean`). Nothing is refused either when the target folder or a parent of it is a link or junction, or, with neither `--target-dir` nor `CARGO_TARGET_DIR`, when a Cargo config file of the project's folders or of `CARGO_HOME` names a target folder or cannot be read.

Free space is one query of the file system (`df -kP`, or .NET `DriveInfo` on Windows); when it cannot be read, nothing is refused and `status` says `unknown`. With `lockBuilds` `off` builds are not checked.

## External holders

A program that is not a Claude session can hold hardware in lease mode: Imperium's model runtime keeps a model resident in VRAM between sessions, and without a record the lock sees that memory only as unexplained outside use. The holder writes one JSON file, `<lock folder>/v2/external/<id>.json` (the lock folder is `~/.claude/hardware-lock`, or the `lockRoot` option):

```json
{ "v": 1, "id": "imperium-4242", "pid": 4242, "hardware": "imperium runtime: qwen3-coder-30b resident",
  "reason": "model loaded; agents on it ask for gpu compute only", "amounts": { "vram": 12400, "ram": 600 }, "acquiredAt": 1766000000000,
  "image": "llama-server.exe", "procStartedAt": 1765999990000 }
```

- **Written whole.** Write a temp file in the same folder (not ending in `.json`) and rename it onto the final name, so the lock never reads half a record. Rewrite it the same way to change the amounts; delete it to release. The file name must be `<id>.json` with the same `id` (`A-Za-z0-9_-`, at most 64 characters), at most 4 KiB.
- **Keyed to a process.** `pid` is the process whose life the holding lasts (for a model, its server). Optional `image` (its image name) and `procStartedAt` (its start time, ms since the epoch) bind the record to that process and not to the number: the lock checks the pid, the image and the start time (within 10 s) on every scan (`tasklist` on Windows, `ps -p -o comm= -o etime=` elsewhere; on Windows the start time is read with PowerShell once per record per 10 minutes). A pid that is gone, runs another image or started at another time is a reused pid: the record is deleted by the next admission, so a crash never strands capacity. If the check itself cannot run, the holder is kept. Without `image` and `procStartedAt` only the pid is checked, and a reused pid keeps a stale record alive. The writer should delete its record when it stops and clear its old ones when it starts.
- **A lease, not a lock.** `amounts` are in each resource's unit (`vram`, `ram` in MiB; `gpu` and `disk-<id>` in load units of 100). No `exclusive`, no heartbeat: the record counts in full while the process runs. It appears in `/hwlock status`, the tool's `status` and the pane under its `hardware` label, held by no session, so no session releases it; `/hwlock break <resource>` deletes it.
- **Not outside use.** The measured memory of an external holder's amount is taken out of the outside baseline and the idle floor, so it is held out once (as a grant), not twice (as a grant and as unexplained use).
- **Local, same user.** The folder is under the user's home like every other record of the lock; an entry is a number per resource id (at most 16 ids, each above 0 and at most 1e9) and a live pid, so it can claim no more than any process of the user could already claim with a lease record. Invalid records are ignored and never deleted.

**Agents on a resident model ask for gpu compute only.** A job that runs on a model an external holder keeps resident takes `gpu` (load units, for example `amounts: { "gpu": 50 }`) and not `vram`: the model's memory is already granted to its holder, and asking for it again counts it twice and queues the job behind the idle model. Take `vram` only for memory the job itself adds (a second model the runtime does not hold). The shell guard's own classes (`vllm serve`, `llama-bench`, training) still take `vram` for their own processes.

## Options

Set in the plugin's settings.

| Option | Default | Meaning |
| - | - | - |
| `enforce` | `deny` | `deny`: commands take locks and are refused when another owner holds one. `warn`: they run without locks, with a note. `off`: no check (the tool and `/hwlock` still work). |
| `lockBuilds` | `on` | Lock builds and full test suites (`cpu` and the project's disk). `off`: only benchmarks, GPU jobs, emulators, flashing and disk-heavy jobs are locked. |
| `lockRoot` | empty | Folder for the locks and the waiter queue: an absolute local path (`C:/dir` on Windows, `/dir` elsewhere; relative, `~` and network paths are refused, with a toast, and the default is used). Empty: `.claude/hardware-lock` under your home folder. Every session that should share the locks needs the same value. |
| `resourcePatterns` | empty | A JSON array checked before the built-in table: `[{"pattern": "regex", "resources": ["gpu", "disk"], "label": "my job"}]`. Resources: `cpu`, `ram`, `gpu`, `vram`, `device`, `disk`. An empty `resources` list exempts a matching command. Invalid entries are ignored, with a toast. Replaces the `heavyPatterns` option of 0.1.x. |
| `lockModel` | `leases` | `leases`: weighted leases (0.4). `mutex`: one lock per resource, as 0.3 (a 0.3 client; the rollback). Mixed sessions exclude each other correctly. |
| `capacity` | empty | JSON object replacing detected capacities: `{"cpu": 12, "ram": 24576, "disk-2": 100, "gpu": 100}`. |
| `defaultShares` | empty | JSON object with `cpu` (cores) and `ram`, `vram`, `gpu`, `disk`, `ssd` (percent; `ssd` is a solid-state disk's and follows a `disk` you set): the share of a names-only acquire. Default cpu 1, ram 25, vram 25, gpu 50, disk 25, ssd 5. |
| `adjustJobs` | `off` | `on`: rewrite builds without a job count to the count that fits (see above). |
| `minFreeDiskGiB` | `30` | Free space a disk must keep for a Cargo build (see "Nearly full disks"). `0`: no check. |
| `diskMaxUtil` | `95` | Lease mode: the disk load ceiling, percent. |
| `gpuMaxUtil` | `100` | Lease mode: the GPU compute ceiling, percent. |
| `cpuMaxUtil` | `100` | Lease mode: the CPU ceiling, percent of the logical cores. |
| `cpuMarginCores` | `0.5` | Lease mode: busy cores of outside use treated as noise by the CPU live clause. |
| `ownerActive` | `on` | Lease mode: leave some cores and RAM free while mouse or keyboard are in use. |
| `ownerActiveMinutes` | `5` | Lease mode: minutes after the last input for which the owner counts as active. |
| `ownerReserveCores` | empty | Lease mode: the cores kept free then, and the same share of the RAM; empty: one in six, at least 2; `0`: none. |
| `lowPriority` | `always` | Admitted commands run below normal priority; where you or auto mode are asked, the question shows the longer text. `on`: only where your permission rules allow that text by themselves. `off`: normal priority. |
| `learn` | `on` | Lease mode: learn workload profiles from measurements. |
| `minFreeRamPercent` | `10` | Note when less RAM than this is free. Lease mode also keeps it free by admission (enforced). |
| `minFreeVramMiB` | `1024` | Note when the fullest GPU has less memory free than this. Lease mode also keeps it free on each GPU by admission (enforced). |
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

## "I'm using the PC"

A switch for the person at the machine. While it is on, in every session on the machine at once:

- **One heavy job at a time.** A build, test suite, benchmark, copy or tool lease is admitted only when no other job holds a lease. Jobs that were running when the switch went on go on; the next one waits for them all. What an owner keeps with the tool, or a reservation made for it, does not block its own commands, and the record of an outside program (see "External holders") does not count. A refusal names the job that has had the place longest, its session, how long it has run, and that the person can clear a stuck one with `/hwlock break`.
- **On a core limit** (4 unless set). The cpu counts as that many cores, so a job is sized to at most that. The switch only ever lowers what a command would use, and a command whose own flags ask for more (`-j 8`, `-j` alone, `--test-threads=16`) is refused and told the count that fits. The plugin does not pin processes to cores, so what the limit does to a command depends on its tool:

  | Tool | With the switch on |
  | ---- | ------------------ |
  | cargo (`build`, `test`, ...), ninja | **Lowered.** With no job count these use every core, so the command is run at the count admitted (`CARGO_BUILD_JOBS`, `-jN`), whatever `adjustJobs` says. A `cargo test` that names no test threads also gets `RUST_TEST_THREADS` set to the limit, unless the environment already has one. |
  | make, `cmake --build`, ctest, msbuild, maven, pytest | **Left as written, one at a time.** With no count these run one job, or pass none on, so a count from the plugin would raise them. |
  | dotnet, gradle, `go test`, npm scripts | **Left as written, one at a time.** These choose their own parallelism and the plugin has no count to set: such a job can use more cores than the limit while it runs. |

  A line with several builds, or with unbalanced quotes, is never rewritten. With `adjustJobs` on, that option still sizes make and `cmake --build` as it does without the switch, within the limit.
- **No graphics card lease** (unless allowed): every command and tool acquire that needs `gpu` or `vram` is refused. A program already using the card is not stopped.

Every refusal while it is on says that the owner is using the PC, for how long, and the limits; the refused job is queued as usual and has its turn when the limits allow it or the switch goes off. Light commands are never held: only what would take a lock is checked.

A job the switch bars whatever else runs (it needs the graphics card, or asks for more jobs than the limit) waits in line without claiming anything: no capacity is held back for it and no reservation is made for it, so it never stands in the way of a job that may run. When the switch goes off, or its limits change so that the job may run, it is an ordinary waiter again: its session finds out at its next look at the queue, within 15 seconds, and is then served in its turn. Nothing is pushed to waiting sessions at the moment the switch is turned.

**Where it is.** The switch has a pane of its own, separate from the locks pane, so it can stay up while the locks pane is closed:

- On the desktop app it opens by itself at the start of a session as a **widget** (the small form of a minimized pane, which the app anchors at an edge of the chat area or in the session rail): `PC free` or `PC in use` with the minutes, the limits in one line, and one button, `I'm using the PC` or `I'm done`. Expanded, the pane is the same state in full sentences and the one button. If a click on the small form expands the pane instead of pressing the button, the button of the expanded pane does it. It is opened without the keyboard and never takes focus.
- On other surfaces nothing opens unasked; `/hwlock busy widget` opens it as an ordinary pane.
- Closed by the person, it stays closed in later sessions too, and turning the switch does not bring it back; `/hwlock busy widget` does.
- While the switch is on, the line under the prompt says so (`Owner is using the PC: 1 job · 4 cores · no GPU`), beside the lock text when there is one. A switch turned in another session shows within 15 seconds.

**The command.** `/hwlock busy` (or `busy status`) says what the switch is; `busy on` and `busy off` turn it; `busy on cores=2 gpu=allow` sets the limits (`cores=N`, `gpu=block` or `gpu=allow`), which are kept until set again; `busy widget` brings the widget back. The button asks for what its label says: `I'm using the PC` turns it on and `I'm done` turns it off, whatever another window did meanwhile, and a change made in two windows at once keeps both.

**Who can turn it.** The model is offered no way to turn the switch: the tool has no action for it, and the command changes nothing unless the engine stamped the prompt as the person's own (`composer`, the terminal; `bridge`, Remote Control; `sdk`, an SDK host's turn). The host's types define `sdk` as the turn of `claude -p` or the Agent SDK, which is how a prompt typed in the desktop app arrives and also how a program's message to a session arrives, and the plugin cannot tell the two apart. So from `sdk` the switch can be turned on and its limits tightened, but not turned off or loosened: that takes the widget's button, a prompt typed at the terminal, or Remote Control. In the desktop app, `I'm done` is the button. As with `/hwlock break`, this is a guard, not a wall: the record is a plain file, and anything that can write the lock folder can change it.

**The record.** One file, `<lock folder>/owner-busy.json`, replaced by renaming a finished temp file onto it and read again at every admission, so it binds every session and outlives restarts. A file that cannot be understood counts as **off**: each session says so once in a toast, `busy status` and the pane say so, and `busy on` or `busy off` writes it anew.

**Mutex mode.** With `lockModel` `mutex` the switch is **not enforced**: that model has no amounts to limit. The command, the pane and the line under the prompt say so in such a session; sessions in lease mode obey the same record.

## The command

`/hwlock` with:

- `status` (default): every resource, its holder and waiters, in lease mode its capacity, what is granted and measured and each holder's amount, the disks, the load, the options and the lock folder.
- `pane`: opens the live [locks pane](#the-locks-pane).
- `release [resources]`: releases this session's locks.
- `profiles [reset [class|baseline]]`: the learned profiles (lease mode), or clears them or the outside baselines.
- `busy [on [cores=N] [gpu=block|allow] | off | status | widget]`: the owner's switch (see ["I'm using the PC"](#im-using-the-pc)).
- `break [resources]`: in lease mode renames the leases on those resources away (their bridges follow); force-clears locks held by other sessions (all of them with no argument). A user-only escape hatch for a holder you know is wedged; the holder is told on its next heartbeat that it lost the lock. It is refused unless it came from the person's own prompt: the terminal (`composer`), Remote Control (`bridge`) or an SDK host such as the desktop app (`sdk`).

## How it works (mutex mode, and the 0.3 locks lease mode bridges)

Each resource lock is a directory, `~/.claude/hardware-lock/locks/<id>`, created with `mkdir`, which fails if the directory exists: that makes creation exclusive across processes (`cmd /c mkdir` on Windows). The owner record (`owner.json`: `{ sessionId, agentId, hardware, reason, acquiredAt, expectedEndAt, heartbeatAt, token, shared, agentName }`) is never written inside the directory: it is written to a temporary file in the root and renamed in, so a write can never recreate a lock that was removed, and the rename fails if the directory is gone. The random `token` is read back after acquiring, and an owner holds the lock only if it reads its own. The heartbeat rewrites each record the same way, and abandons the write if the hold was released meanwhile or the record is no longer its own.

A set is taken in sorted order; when one is held by someone else, the ones just taken are released again and the answer names every holder. A stale lock is renamed to a unique tombstone (`stale-*`; only one contender wins a rename), examined there, and deleted; if what was moved is not stale (a live lock, or one whose owner record is not written yet and whose directory is young) it is put back. A rename that fails while the directory still exists (a virus scanner or indexer on Windows) is retried a few times; if it still fails the session is queued instead of getting an error. At session end the mod does one rename per lock (only if the record is its own) and marks its waiter entries dead; leftover tombstones are swept by the next session that acquires or polls.

If this session's own timers stop for more than 30 seconds (the machine slept or hibernated), no lock is judged stale for the next 2 minutes, so holders that slept too have time to heartbeat again.

Waiters are files under `~/.claude/hardware-lock/waiters/`, one per owner, naming the set it waits for. A waiter keeps its place on a resource only while it could be served now: when everything else it waits for is free (or its own). One that waits on a busy resource keeps no claim on the idle ones, so a cpu-only job runs while a `cpu`+`disk-1` waiter waits for a busy `disk-1`, and an owner holding `disk-1` is never held back from the cpu by a waiter that also needs `disk-1` (no deadlock). Once a waiter could run, newcomers do not take its resources, and the poll takes the whole set for it as a reservation as soon as it is first among the live waiters that could run. A reservation that is not used ages out after 2 minutes. A woken session is no longer queued: if `acquire` then finds something taken, it queues again.

A 0.1.x lock (`~/.claude/hardware-lock/lock`) that is live (fresh heartbeat) counts as holding every resource; it is never written, and a stale one is ignored.

## Limits

- **Classification is heuristic.** It reads the command text, so a heavy job behind a script (`./run.sh`) or an alias is not seen, and a harmless command that names a tool outside quotes (`which hyperfine`) can still take a lock. Scripts and tools match only when run, not when installed or read. A command with an unclosed quote or heredoc is read as written. Tune `resourcePatterns`, or set `enforce` to `warn`.
- **Per-disk resolution is a heuristic too.** The disk comes from absolute paths in the command or the working directory: relative paths inside a command resolve against the working directory only when no absolute path is present, a path in a variable is not resolved (that job is not disk-locked), and RAID, spanned or mapped volumes are treated by what the OS reports. Without detection every disk job shares one lock.
- **The load check is advisory.** It reads free RAM, CPU load and `nvidia-smi` free VRAM, cached 60 seconds, and only adds a note; it never refuses a job, and disk activity is not measured. CPU load on Linux is the 1-minute load average over the CPU count.
- **Builds contend.** With `lockBuilds` on, in mutex mode two builds of one project (or of two projects on one disk) take turns. In lease mode they do so only when their demands exceed capacity; a build with no job count takes the tool's default (every core; `make` 1). Set `lockBuilds` to `off` if that is too much, or exempt a command in `resourcePatterns`.
- **Cooperative.** The locks stop sessions that run the mod; a process started by hand, or in a session without it, is not stopped.
- **Machine-wide means one user account.** Sessions of other accounts have other home folders.
- **No time limit on a live holder.** A holder that keeps heartbeating keeps its locks past their expected end; `/hwlock break` is the way out.
- **The waiter wake needs a live session.** A waiting session that has exited is never woken; its entry ages out after 2 minutes.
- **Backfill (lease mode).** A request that fits now beside the leases, the live readings and the claims ahead of it is admitted even when waiters are queued before it, so a large head that cannot run never idles the machine. The head is protected the EASY way: after it has waited 5 minutes it claims its whole demand, and later requests are admitted only if they leave that demand free, so as leases drain only the head can take the room. A head claims nothing, however old, when it would not fit even with every lease gone but its owner's own: measured outside load refuses it (reserving would idle capacity for nothing), or its owner's own leases (a main loop's shared lease counts for its subagents, and its subagents' leases for a main loop) are what it waits for. Nor does it claim once its owner has not asked for it for 30 minutes (as long as a lease is assumed to last when nobody says), unless it could run now: it keeps its place, the owner is told once, and asking again restores the claim. An owner holding an unrelated lease is still reserved for. The claim does not hold back an owner whose tool or background lease (or its main loop's) the head waits for, itself or through others in line: that lease is released only when its job is done, so refusing the job the rest of what it needs would keep both waiting for ever. A lease that is not in the head's way gives no such pass, nor does a background lease taken after the head had waited its 5 minutes, so a stream of background jobs cannot pass it for ever. Readings are taken for the resources of every waiter, so a head refused on a resource the asker does not use claims nothing either. Grants stay all or none, exclusive and device requests keep their whole-resource claim, and holders are reclaimed as before. Limits: while outside load refuses the head, backfill goes on without a bound (nothing the others release would help it): a request for nearly all of a load, say 23 of 24 cores, is passed for as long as more than the rest is busy outside the leases, so ask for the whole or leave a few cores; a build sized to every core by its tool's default is such a request too, and a lower `-j` or a tool lease of the whole cpu gets it served; and a lease running above its grant (a build ignoring `-j`) shows as outside load, so while such leases keep cycling an aged head may not be reserved for, though the same overuse also limits the jobs backfilled behind it.
- **Fairness is best effort, with aging (0.3 mutex mode).** A waiter that could run now is served before later ones on the same resources. A waiter that cannot run yet (one of its resources is busy) keeps no claim on the idle ones, so it cannot hold hardware idle or deadlock a holder; but once it has waited 5 minutes it claims its place on all its resources, so jobs that overlap its set one at a time cannot starve it. An owner that holds a lock it took on purpose (with the tool, or kept for a background job) is never held back by that claim, since holding it back could close a cycle of waits. Only the first 8 waiters of a resource are looked at.
- **The hook's wait is short.** A hook's lock waits count against a time cap: the plugin's own 10 second cap (`HOOK_CAP_MS`), counted from the start of the dispatch and not counting time spent running `next(e)`, or the host's remaining budget when that is smaller. Current hosts report 20 minutes or more, so the plugin's cap is the one that usually applies. Overrunning the host's budget would let the command run unlocked, so the hook waits at most 6 seconds (and only while more than 2.5 seconds of its time cap remain), then refuses and queues. Reaching the plugin's own cap refuses the command rather than letting it run unlocked. A command refused while others hold the hardware is retried by the model, or by the person, later; the reservation keeps the hardware for the queued owner meanwhile.
- **Wake delivery.** The main loop is woken with a note (turn running) or a prompt (idle). A subagent is sent a message to its running loop (`$.session.send` to its agent id); if that is not delivered the reservation alone suffices, because the refusal told it to retry the command later and the retry uses the reservation. A subagent that has ended releases its locks and leaves the queue (when its turn completes); Each agent's locks are its own: the main loop's `release` and `/hwlock release` free only what the main loop took (a lock taken with `shareWithSubagents` included), never a subagent's; the session's end frees everything. The locks a subagent took for a background job are released when it ends, even if the job it started keeps running (a job that must outlive its subagent should be started by the main loop). Before reserving for or messaging a subagent the mod checks that it is still queued and `$.agent.list()` shows it running; if not, nothing is reserved and nothing is sent.
- **A guessed disk can duplicate a known one.** Until the first detection is done, and for a drive letter the detection did not list, the mod locks `disk-<LETTER>`; that placeholder may duplicate a known disk's lock (two ids for one physical disk, so two jobs can overlap there) until the detection is run again, at most 5 minutes later.
- **Upgrade window.** While 0.3 sessions still run, an admission that meets a bridge 90 to 120 seconds old is refused as locked for up to 30 seconds, and a holder's heartbeat no longer renews a bridge in that window, so a 0.3 session may take it over (the overlap is reported as below).
- **A probe that keeps failing.** RAM and VRAM are granted only against a reading at most 10 seconds old wherever a probe exists, so if the probe keeps failing (for example PowerShell on Windows), RAM and VRAM requests queue until a reading succeeds rather than risk overflow. `/hwlock status` then shows no current measured use for that resource; `lockModel: mutex` is the way back to 0.3 behaviour.
- **Races that remain.** A heartbeat checks the record just before renaming its update in, but the check and the rename are two steps: if another session takes the lock over in between, the old holder's record can replace the new one's, and the new holder finds out at its next heartbeat that it lost the lock. A tombstone put back after a takeover race can find a new lock already created; the displaced holder then learns at its next heartbeat that it lost the lock. A holder frozen for over 2 minutes (a stopped process, not a sleeping machine) can lose a lock to a takeover. In lease mode, a bridge whose heartbeats stalled long enough for a 0.3 session to take its lock leaves both jobs running: the lease stays counted, nothing of the 0.3 session's is removed, and the overlap is told to the model and shown in `/hwlock status`. In every one of these cases a displaced holder is only told it lost the lock; a job it had already started is not stopped, so the two jobs overlap for as long as that job lasts, not just until the next heartbeat.
- **Lease mode: outside use is estimated, not bounded.** For memory the live clause counts `outside = max(baseline, used − Σ grants)`: outside growth during a lease is booked to the leases until `used − Σ grants` exceeds the baseline, so a later grant can overcommit memory (baseline 10 GiB, A granted 8 GiB using 2 GiB, outside grows to 20 GiB: B's 6 GiB passes). Mitigations: the margin, the fresh-reading rule, re-evaluation at every admission, learned peaks, and the status warning when measured use exceeds `baseline + Σ grants`.
- **Lease mode: a holder can grow past its share after others are admitted.** Only the granted amounts are reserved; a names-only acquire takes a share, and a job that outgrows it can run short. Measured memory beyond a tool lease's share is told in its next tool answer and in status; acquire with `amounts` or `exclusive` for more. CPU and disk overruns count as outside use while they last (refusing waiters until the job's measured use drops) and are not reported.
- **Lease mode: CPU readings are noisy.** Busy cores are an instantaneous Windows `% Processor Time` reading or the Linux `/proc/stat` busy share since the previous sample (at most 10 s; never the lagging load average); a null or unparsable reading queues cpu requests rather than admitting them on the ledger; a short burst of another program can refuse a cpu lease, and a fresh burst after the reading can still overcommit the cores (CPU overcommit slows jobs, it does not crash them). Outside use up to `cpuMarginCores` is ignored as noise.
- **Lease mode: estimates.** Priors, the HDD seek penalty and NVMe peaks are unmeasured estimates; NVMe random I/O is under-measured by the throughput share. Learning is slow when jobs rarely run alone (shared intervals only raise). A memory baseline decays back after a spike within a few samples but not under the outside use last measured with no lease (`/hwlock profiles reset baseline` clears it). Windows sampling costs about a second of PowerShell per 8 s while leases or waiters exist. The macOS probes and the Windows perf-counter formulas were not checked on real hardware by the tests.
- **Lease mode: a crash in an admission** blocks other admissions for at most 10 s plus one guard takeover; a holder that freezes between its commit and its check withdraws before its command runs.
- **Clock jumps.** Staleness uses the wall clock; a session notices its own sleeps, not another process's clock being changed by hand.

## Upgrading

**0.3 to 0.4.** 0.4 runs in lease mode by default. A names-only `hardware_lock acquire` now takes the default share instead of every named resource whole; pass `exclusive: true` for the 0.3 behaviour. `minFreeRamPercent` and `minFreeVramMiB` become enforced margins. 0.3 and 0.4 sessions may run side by side: 0.4 keeps a bridge in each 0.3 lock directory it holds through leases and refuses where a live 0.3 lock is, 0.3 treats bridges as live locks (stale 2 minutes after the last 0.4 heartbeat) and ignores `v2/`, and both read each other's waiter files. To roll back, set `lockModel: mutex` per session (a mutex session is a 0.3 client), or downgrade to 0.3.4; `v2/` (profiles included) may be deleted once no 0.4 session runs. A later release will drop bridges and mutex mode (0.5.0 keeps both); after it there is no rollback.

Reload every session after upgrading. A session still running 0.1.x does not see the 0.2 resource locks, and a 0.2 session sees a live 0.1.x lock only as the old single lock that holds every resource. The `heavyPatterns` option of 0.1.x is gone: `resourcePatterns` replaces it.

## Development

Changes go by pull request into `release/<next version>`, which runs no hosted CI; the full tests run on the train's pull request from that branch into `main`, and each train makes one release.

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
| `waitcall.ts` | One open `wait` call: in line, asleep outside the hook's own time, until the poll hands it its set. |
| `setwait.ts` | Mutex mode: the tool's take of a set, and its `peek` and `wait`. |
| `command.ts` | `/hwlock`. |
| `guard.ts` | The shell guard on Bash and PowerShell calls. |
| `lifecycle.ts` | Register reset and options, session start and end, turns, the pane's buttons. |
| `pane.tsx` | Drawing the locks pane. |
| `ownerbusy.ts` | The owner's switch: its record on disk (read, atomic write) and its words. |
| `busygate.ts` | Lease mode: what the switch changes in an admission (core limit, graphics card, one job at a time). Pure. |
| `owneractive.ts` | Lease mode: reading the last input, whether the owner is active, and the reserve taken from the capacities. |
| `lowpriority.ts` | The statement that lowers an admitted command's shell, and the permission check of a changed command. |
| `busylive.ts` | The switch in this session: reading it, turning it, its widget's opening and closing. |
| `busypane.tsx` | Drawing the switch's pane (widget and expanded). |
| `busycommand.ts` | `/hwlock busy`. |
| `resources.ts` | Public boundary of `rules.ts` (command classification), `disks.ts` (paths, disks, resource names) and `readings.ts` (load readings and the load check). |
| `logic.ts` | Paths and commands of the lock folder, staleness, queue order, the texts the model reads. |
| `programs.ts` | What a Python or Node program given on standard input starts. |
| `testbins.ts` | Built test programs started directly; whether a test run uses the graphics card. |
| `records.ts` | Owner, waiter and lease records and their parsers. |
| `linevars.ts` | Lease mode: the job counts a command line sets by variable. |
| `cgroup.ts` | Lease mode: the memory limit and CPU quota of a Linux container. |
| `demand.ts` | Lease mode: priors per workload class, default shares, checking a tool call's amounts. |
| `jobs.ts` | The parallelism a build command gives in its own flags. |
| `ledger.ts` | Lease mode: the ledger's sums, the fit of a request under the ledger and live clauses, the outside baseline. |
| `ledgerguard.ts` | Lease mode: the machine-wide ledger guard (`v2/guard`) and the `v2/` layout. |
| `external.ts` | Lease mode: external holders (`v2/external/<id>.json`): reading and checking the records, whether their process still runs, reclaiming them. |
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
| `leasewait.ts` | Lease mode: the tool's `peek` and `wait`. |
| `leaseviews.ts` | Lease mode: refusals and holders as the texts and answers show them. |
| `shelljob.ts` | What both shell guard paths share: the job, refusal text and queueing, advisory notes. |
| `queueclaims.ts` | Lease mode: what waiters ahead claim (servable or aged; a 0.3 waiter wants its resources whole). |
| `diskload.ts` | Lease mode: disk load from raw counters (Windows perf data, /proc/diskstats), deltas, NVMe peaks (pure). |
| `diskuse.ts` | Lease mode: what each disk did over the last minutes, and what an old lease's share of it counts for (pure). |
| `profiles.ts` | Lease mode: learned profiles: attribution rules, runs (ram peak, p90 otherwise), EWMA factor, floor, bounded store (pure). |
| `profilesio.ts` | Lease mode: attribution at the heartbeat and learning at release, under the guard. |
| `seek.ts` | Lease mode: the HDD seek penalty for mixed jobs (pure). |
| `leasestatus.ts` | Lease mode: holders, grants of capacity, measured use and notes per resource, for status, the pane and the tool. |
| `adjust.ts` | Lease mode: the adjustJobs rewrite of a build to the job count that fits (pure). |
| `capacity.ts` | Lease mode: the capacity of each resource and reading the machine's cores and memory. |

### Manual lease-mode checklist (0.4)

Not covered by the tests (they run against an in-memory file system, process runner and fixture counters):

1. Two `cargo build` runs on one SSD in two sessions: both admitted when they fit, `/hwlock status` shows both leases with their amounts; a third that does not fit is refused with a `-j` that fits.
2. Two disk-heavy copies on one HDD: the second waits while the first is measured near the ceiling; read-only copies share.
3. Two GPU jobs: admitted while VRAM and compute both fit; an exclusive `llama-bench` waits for an idle GPU.
4. A 0.3.4 session beside a 0.4 one: each refuses the other's resources, in both directions, including after the 0.4 session's lease outlives 2 minutes (the bridge is renewed).
5. On Windows, the raw disk counters read with `Win32_PerfRawData_PerfDisk_PhysicalDisk` against Task Manager's active time and throughput for one HDD and one NVMe disk.
6. The ledger critical section with 10 live leases, bridges on and two builds running: p95 under 2 s (A13).

### Manual two-session smoke check (Windows)

Use a scratch lock folder so your real locks are untouched: set the `lockRoot` option to a path with a space, for example `C:\Temp\hw lock test`, in both sessions (the same value in each), then restart or reload them. Without `lockRoot` the folder is `.claude\hardware-lock` under `USERPROFILE`, and the only way to move that is to redirect `USERPROFILE`, which also moves Claude Code's own configuration folder; prefer `lockRoot`.

1. Start two Claude Code sessions, A and B, with the mod loaded. In each, run `/hwlock`: both list the resources free, the disks found (with drive letters and HDD/SSD), and the same root.
2. In A call `hardware_lock` with `acquire` for `cpu` and `disk:D:`; in B for `gpu`: both succeed. In B then acquire `disk:E:` (the same physical disk as D): `acquired: false` with A as holder, and B is queued.
3. In B run a build in a folder on D: it is refused naming A and the disk; a build on C runs.
4. Have A release. Within about 15 seconds B is woken (a note if a turn is running, a prompt if idle).
5. With B holding `cpu`, end its process from Task Manager (kill, not `/exit`). In A, queue with `acquire` for `cpu`; after about 2 minutes A is woken and takes the lock over. Check that the lock folder holds no `stale-*` directory a minute or so later.
6. With one session holding a lock, type `/hwlock break` in the other, in the desktop app: it is cleared, and the holder is told it lost it at its next heartbeat (within 30 seconds).
7. Close both sessions normally and confirm the `locks` folder holds no directories.

Licensed under the AGPL + No AI License; see [LICENSE](LICENSE).
