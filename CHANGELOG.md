# Changelog

## 0.5.3

Jobs booked more than they use. This release books what a command really runs with.

- An ordinary build or test run books 5 % of a solid-state disk instead of 20 to 30 %, a bulk copy, archive or clone 20 % instead of 80 %, and a names-only `acquire` 5 % instead of 25 % (`defaultShares`: new key `ssd`, which follows a `disk` you have set). Mechanical and unknown disks are booked as before. What was learned for solid-state disks starts anew under its own key, which older sessions never read.
- `hardware_lock acquire` with `amounts` and a `hardware` label but no `resources` takes exactly those amounts. Until now a label that named no known hardware also took the device, half the graphics card and shares of RAM and graphics memory.
- Job counts are read where they were missed: `CARGO_BUILD_JOBS`, `RUST_TEST_THREADS`, `CMAKE_BUILD_PARALLEL_LEVEL`, `MAKEFLAGS`, `GOMAXPROCS` and `DENO_JOBS` in front of the command, exported before it or set by `$env:`; `cargo -j=N`; percentages for `jest`, `vitest` and `playwright`; `mvn -T 0.5C`. Cargo's counts from the environment and its configuration are also booked while the owner is away. Such builds booked every core. A count that cannot be read, or that may not be in force, never lowers what is booked.
- `cargo test --no-run` books its build only. `msbuild` without `/m` books 1 core and `mvn` without `-T` 2, instead of every core.
- `cargo test` is learned apart from `cargo build`, so a test run is no longer sized by builds or the other way round. Until it has 3 runs of its own the builds' factor stands in.
- Learning leaves out the load that other programs had before the job. On a machine in use, the estimates of small jobs crept up run by run. A tool lease no longer teaches the command class that its label happens to name, and the load of an external holder is no longer booked to the lease beside it.
- Text in a program given to `node -e` or `python -c` that only names a build takes no lease, as in a here-document already.
- Too little was booked for `make -j$(nproc)` and `make -kjN` (1 core), for `make -j$(sysctl -n hw.ncpu)` on macOS (nothing) and for a line of several commands of one tool (only the first counted).
- Linux containers: capacity and free memory follow the container's own memory limit and CPU quota, not the host's.
- The runner for other agents (`cli/run.mjs`) reclaims external holders whose process is gone on Linux and macOS. A holder that gives its image as a full Windows path is no longer taken for gone while it runs.

## 0.5.1

- A build sized by a learned profile runs in the hardware reserved for it. Until now the reservation was compared with the size before learning, never fitted when the build had learned to need less, and the build was refused behind sessions that had queued after it. An owner that needs another amount than was reserved is judged at the place in line it had, its reservation goes back whenever it is refused, and the converted lease is learned from.
- `wait` and `acquire` keep the job count a build was queued with, so the build still runs in what is reserved for it after the `wait` timed out.
- While you use the PC, agents step back: for 5 minutes after the last mouse or keyboard input, new jobs leave 4 of 24 cores free (one in six, at least 2) and the same share of the RAM. Nothing that runs is stopped, and away from the PC the full capacity counts. Windows and macOS; on Linux the last input is not known and nothing is reserved.
- A `cargo` or `ninja` build without a job count, also a line of several `cargo` commands, is held to the cores left while you are active; a lower count in the environment or in Cargo's configuration stays. A build queued or leased for that count keeps to it after you have left the PC, so it still runs in what was reserved for it; a build in a tool lease uses no more jobs than the lease holds cores, and the result says when it could not be held to them. Every other job that uses every core (`dotnet build`, `pytest -n auto`, `-j 24`, a tool lease for 24) is booked with all of them and runs alone. No job starves: such a job gets its turn once the others are done.
- Commands the lock admits run below normal priority, with all they start, in Bash and PowerShell. Where you or auto mode are asked about a command, the question shows the longer text that lowers it; with `lowPriority: on` it runs at normal priority instead. The job limit for the active owner does not depend on `lowPriority`; where a build is asked about, the question shows it. A command that a narrow rule such as `Bash(cargo build:*)` allows runs as written, and where the command as written is asked about, no longer text runs without that question (except up to 5 minutes after you add such a rule, when the engine takes over 20 ms to check the command). The result says when a command ran at normal priority or a `cargo` or `ninja` build ran without the job limit, and why.
- `hardware_lock` `acquire` with a larger amount than the lease you hold is refused and says to release it first and acquire again; until now it answered with the old lease as if granted. The same holds for an acquire that names a resource you hold together with one you do not hold; until now it took a second lease beside the first, or queued you behind your own. What you hold never grows by an acquire, so no acquire passes the line with a small lease. A command still can (known limit): its owner's tool lease on a resource waives the claims of long waiters there.
- A command that can never run beside the lease you took yourself, even at the full capacity of the machine, is refused at once and says to release it; until now it was queued behind your own lease and waited for itself. One that waits for you to leave the PC, for other jobs or for the load of other programs stays in line and keeps its place, also when it is asked for again meanwhile.
- A command or acquire that turns out to need more than was reserved for it goes back in line with the place it had, and the reservation is given back at once; until now it queued anew behind everybody while the reservation stayed idle for up to 2 minutes.
- A `release` that names resources you hold a lease on makes room and no longer takes you out of the line, even when it names all you wait for; the answer says that you are still in line. A `release` without names frees everything and leaves the line, as before.
- Answers that say to release name your background jobs, since a release frees their leases as well: release only after they have ended.
- A release that names part of a lease no longer frees it under a foreground command that runs in the lease; it says so, and the part can be released once the command has ended. A release that meets a starting command waits for it as well.
- New options `ownerActive`, `ownerActiveMinutes`, `ownerReserveCores` and `lowPriority`. `status` and refusals say `owner active, 4 cores and 10922 MiB of RAM reserved`; `/hwlock status` reads the last input anew after a gap.
- The Windows sample asks only for the properties it uses and took about 0.16 s less in a comparison on one PC, the last input included.
- Sessions of an older version on the same lock folder stay correct but know no reserve; reload them to have it everywhere.
- Test scripts of training code (`train_coverage_test.py`, `test-train-scope.py`) and names with constrain, restrain or strain in them (`solve_constraints.py`) no longer count as GPU training. `train.py`, `train_model.py`, `pretrain.py`, the launchers and names that say they train and test (`train_test.py`, `run_train_and_test.py`, `test_and_train.py`, `test_time_training.py`) count as before.
- `peek` for more than the lease you hold says that it would be refused, as the acquire is.

## 0.5.0

- `hardware_lock` with action `peek` (the inputs of `acquire`) answers whether the set would be granted now, by the same decision as `acquire`: what is short, who holds it and when they expect to finish (their estimate), how many wait before you, and the largest amount of each resource that would fit now. It takes, queues and writes nothing; the answer is a snapshot, not a promise.
- Action `wait` (the inputs of `acquire`, or none when already queued) is for an agent with nothing else left to do: the one call stays open in line, without tokens, and returns with the lease held. One call waits at most 9 minutes (`maxWaitMinutes` for less), then answers with the place in line, which the next `wait` keeps. A wait that is cancelled, or whose session or subagent ends, leaves the queue and is given nothing. Its time runs also while other lock work of the session is held up. One that is refused before it is in line (an unknown resource, for example) names in `reservation` what was reserved for its owner meanwhile.
- `wait` is refused while its owner holds something (or its main loop shares a set with it): release it and wait for the full set in one call. While a `wait` is open, its owner's `acquire` is refused.
- A refused `acquire`, build or other heavy command names both ways: go on and be told, or `wait`.
- An `acquire` that uses a reservation made for its owner now also records its own `expectedMinutes` and `shareWithSubagents`; the lease kept the reservation's.
- A waiter for a whole load is served while small jobs keep coming. Seen live on 0.4.12: a wait for 24 of 24 cores stood in line for over an hour while newer leases of 2 to 8 cores went past it. Written as the number 24 it was judged with the desktop's own use added, so it did not fit even on a machine without any lease, and such a waiter reserves nothing. An amount of cpu, GPU compute or a disk that equals the capacity now means the whole resource (`"all"`), in `acquire`, `peek` and `wait`: granted once no other lease holds any of it, and reserved for after 5 minutes in line. Sessions of 0.4 on the same lock folder honour that claim too. RAM and VRAM stay exact amounts.
- An owner that keeps hardware a long waiter needs is no longer refused the rest of its job because of that waiter's claim. Example: one agent keeps a disk and asks for a core, while another has reserved every core and waits for that disk. Before, the claim was waived only on the resources the owner already held, so both waited, with a repeated `wait` for ever. The same holds for the lease of a background job (an emulator, say) taken before the waiter had been in line for 5 minutes. Owners whose leases are not in the waiter's way are held back as before. An owner let past a claim in this way while it waits in line itself reserves what it still lacks, so small jobs do not pass it for ever.
- A wait queued by 0.4 with such a number keeps it when the session is reloaded: ask again to have it reserved for.

## 0.4.12

- A main loop waiting for more than is left beside its own subagent's lease no longer reserves its whole demand. Seen live: a wait for 23 of 24 cores held everybody behind it up for over two hours while a subagent of the same session held 10. It reserves again once the subagent is done. The same holds for a subagent that waits while its main loop keeps hardware it took with the tool.
- A wait that its owner has not asked for again for 30 minutes stops reserving room. It keeps its place, its owner is told once, asking again brings the claim back at once, and it is still told when the hardware is free for it. Entries in line carry the new optional fields `askedAt` and `lapseTold`, which older versions ignore; entries without `askedAt` claim as before.
- A lease on an NVMe disk counts for admission with what the disk really does after 20 seconds instead of 5 minutes. SATA solid-state disks keep the 5 minutes; mechanical, network and unknown disks always count in full. While a waiter of 0.4.10 or 0.4.11 has a claim on the disk, its 5 minutes apply to everybody behind it, so it is not passed for ever.
- "The hardware lock was busy and could not be checked in time" no longer replaces a refusal that was already judged: a command that did not fit was tried again until its time ran out, and then lost the names of the holders. Older versions keep giving the false answer until their session reloads the plugin.

## 0.4.11

- Text in quotes, in here-documents and in comments no longer counts as a build or other heavy command, read by each shell's own quoting rules.
- What really runs still counts, also inside `bash -c` and inside a substitution (`$(...)`).
- Four rare forms stay open: an escaped quote after a Windows path followed by `#`; a `case` inside a substitution with a substitution as its word; an apostrophe inside a quoted default; a here-document body with a substitution that itself holds quotes.
- The licence changes from MIT + No AI to AGPL + No AI from the next release on; versions already published keep theirs.

## 0.4.10

- A disk lease held for more than 5 minutes no longer keeps units of a solid-state disk it does not use: such leases count for admission, together, with the busiest load measured in the last 3 minutes plus 10, each at least 5 and at most its grant. Seen live: 89 of 95 units of an NVMe disk were granted for up to 50 minutes while nothing was read or written, and more than twelve jobs waited. Only a gapless record of 3 minutes that ends in a fresh reading counts as evidence; without one everything is counted as before. Younger leases, whole-disk leases, reservations, external holders, mechanical and unknown disks, and every other resource count in full. No lease is changed or taken away.
- "Use" is the larger of the busy share and the throughput share here: small synced writes keep an NVMe disk 79 % busy at 8 MB/s, which reads as next to nothing by throughput.
- `status`, `/hwlock` and the pane show what counts (`counted`) beside what is granted and measured; the tool's `status` also shows the busiest load of the last 3 minutes (`busiestLast3Min`).
- A command refused with "busy and could not be checked in time" before an admission could size it was queued for the **whole** of each resource, which it was then hardly ever given. It is queued for what it asks. The README says when that message appears and what the place in line is worth.
- Sessions of 0.4.0 to 0.4.9 on the same lock folder go on counting full grants, so they never overbook, but may see more granted than the capacity. While a waiter of such a session has a claim on a disk, that disk counts in full for everybody behind it, so it is served as before instead of being passed for ever; `status` says so (`countedInFullFor`). Reload older sessions to get the new rule everywhere.
- A tool lease's 5 minutes start anew whenever a command that needs a disk starts inside it, so a build that begins in a lease held idle for long counts in full. The time is kept in `used.json` in the lease's directory; `lease.json` is unchanged. The command waits at most 1.5 s for that note and is never refused for it.
- A session that was in line when the plugin was reloaded in it, or that was resumed soon after a crash, came back waiting for the **whole** of each resource, was hardly ever served, and after 5 minutes held up everybody behind it. It now keeps the amounts and the job count it asked for. A session that ends normally or is cleared leaves the line, as before, and has to ask again after a resume.

## 0.4.9

- With `lockBuilds` on, Node's own test runner takes a lease: `node --test` (and `tsx --test`) over no path, a folder, a glob or several files. One named test file stays free, as do `node --watch`, `node script.mjs --test` and `node -e`. It asks for `--test-concurrency` cores (default: all but one), 2048 MiB of RAM and disk load 20, and a refusal names a concurrency that fits.
- `jest`, `vitest run`, `playwright test`, `deno test` and `python -m unittest` are recognised the same way. `bun test` was already counted.
- Quoted arguments of these runners are read, so a quoted file name or name pattern is told apart from a glob.

## 0.4.8

- The disk of the session's start folder counts only when a command uses it: the disks are those of the paths in the command and of the folder it runs in, following its `cd`, `pushd` and `Set-Location`. When that folder cannot be told, the session's folder is assumed, and a refusal says why each disk is counted (#23).
- Text that only mentions a test command takes no lease: unquoted words of `echo`, `printf`, `grep` and `rg`, here-documents handed to `gh` or `git commit`, and strings a Python program on standard input only edits. What a shell, `$(...)` or a started process runs counts as before (#24).
- A test program Cargo built, started directly from a `deps` folder, is a test run: it takes the cpu (`--test-threads` sets the cores) and RAM. It and `cargo test` also take the graphics card when the test's name or arguments name one, or with `HWLOCK_GPU=1`; `HWLOCK_GPU=0` says they use none (#25).
- `timeout` with options before a command, and `do`, `then` and `else`, no longer hide the command from the rules that look at the command word.
- Reading a long command with many quoted strings no longer takes time that grows with the square of its length.

## 0.4.7

- **"I'm using the PC"**, a switch for the person at the machine. In the desktop app a small widget titled `PC use` opens by itself at the start of a session; if you closed it, `/hwlock busy widget` brings it back. In a terminal, `/hwlock busy on` turns the switch on and `/hwlock busy` shows it.
  - While it is on, every session on the machine runs one heavy job at a time, on at most 4 cores unless you set another number (`/hwlock busy on cores=2`), and graphics card jobs are refused (`gpu=allow` lets them in). Jobs already running go on, refused jobs are queued, and light commands are never held. Only cargo and ninja builds are given the lower job count; other tools run as written, one at a time.
  - Turn it off with the widget's `I'm done` button. A typed `/hwlock busy off` is refused in the desktop app, because a program can send that kind of prompt too; it is accepted from a terminal prompt or Remote Control.
  - It outlives restarts, and it needs the default lease mode: sessions with `lockModel: mutex` do not enforce it.
- `cargo build` and `cargo test` are refused when their target folder is on a nearly full disk: below `minFreeDiskGiB` (default 30), or 10 percent of a disk under 300 GB. When the line does not tell the folder, nothing is refused; no other command is checked. `status` shows the free space per volume.
- A `ninja` build is now a build like the others: it takes the cpu and the disk of the project, and with `adjustJobs` on it gets a `-j` that fits. Dry runs (`-n`), tools (`-t`), `clean`, `help` and `-h` need nothing.
- A `release` from the main loop, by the tool or `/hwlock release`, no longer frees the locks and leases of its subagents: each agent frees only its own. A lease taken with `shareWithSubagents` is the main loop's and is freed by it, and the session's end still frees everything (#18).
- Known limits: a built test program started directly gets no lease (#25); text that only mentions a test command can be taken for a test run (#24); the disk of the session's start folder is counted even when a command does not touch it (#23).

## 0.4.6

- Published the v2 lease schema and documented how readers locate the lock root. Hosted conformance checks cover compatible records, unknown versions and changes to previously published schemas.
- Added issue and pull request templates for contributors.
- Added a hosted pull-request check that validates the plugin and runs every hook test file (`*.test.ts` and `*.test.tsx`) under the pinned Claude Code CLI test runner, on Windows and Linux. It makes no model calls and uses no secrets. The tests' in-memory file system now holds on a Linux host.
- Bounded lock waits inside hooks with the plugin's own cap of 10 seconds (or the host's budget when that is smaller): current hosts report far more, so slow lock work or a held ledger guard was waited out instead of being refused and queued (#15).
- Documentation: the pull request template and the docs now name the `.test.tsx` hook tests and describe the 10 second cap as the plugin's own limit, with the host's budget as the limit when smaller (#16).

## 0.4.5

- Backfill: a head waiter that cannot be admitted no longer blocks smaller requests behind it that fit now. A head the ledger fits but the live readings refuse (an outside program keeping 14 cores busy) used to claim its demand as if it could run, so every later request was refused for as long as the load lasted. Waiter claims are now judged with the live readings.
- Reservation for the head is kept (EASY style) but only where it can help: an aged head (5 minutes) claims its demand only while leases are what hold it back, not when outside load alone refuses it, and not when its owner's own leases (a main loop's shared lease counts for its subagents) are what it waits for: the check keeps those leases and drains the rest, so an owner holding an unrelated lease is still reserved for. Readings are taken over every waiter's resources, so a head refused on a resource the asker does not use claims nothing.
- The poll's pre-check uses the same readings, so a waiting owner is not held out by claims admission would not honour.

## 0.4.4

- External holders: a program that is not a Claude session (Imperium's model runtime, a training daemon) can hold hardware by writing a record into `v2/external/<id>.json`. Lease mode counts it as a lease for as long as the record's process runs, shows it in the status, the tool's answers and the pane by its label, and deletes the record once that process is gone, so a crashed holder never strands capacity. See "External holders" in the README for the record and the rules.
- The outside baseline and idle floor are measured without what external holders hold: a model kept resident in VRAM is a grant, not outside use, and is not held out twice.
- A record may name the process's `image` and `procStartedAt`; a live pid with another image or start time is a reused pid and its record is reclaimed.
- Learning ignores external holders: a resident model no longer makes every RAM lease non-solo, so peak learning goes on.
- `/hwlock break` of a resource also clears an external holder's record on it.

## 0.4.3

- RAM leases are sized for the peak of a run, not its 90th percentile: a `cargo test -j 8` link wave reached about 21 GB against a 14.7 GB lease learned from the p90, which skips link-phase spikes. A ram profile now learns each run's highest sample, with the same 1.2 headroom and 0.5 floor; cpu, disk and GPU keep the p90.
- Holders learn from the newest machine sample every 8 s instead of only at their 30 s heartbeat, which saw about one sample in four.
- An interval is not learned when a lease its sample saw has been released since: that lease's use was booked to the leases left.
- RAM profiles are stored under `class|ram@peak`; entries learned from the p90 (`class|ram`) are dropped on read, so those classes use their prior until three new runs are learned. Sessions still on 0.4.2 keep the new entries but never read them.

## 0.4.2

- Lease mode no longer starves waiters while capacity is free. A job using far beyond its grant (cargo granted 6 cores running on all 24) raised the outside baseline, which then stayed up for as long as any lease on the resource ran. Loads (cpu, disk, GPU compute) now take outside use from the fresh reading, minus the grants of the leases that reading already saw (a grant committed after it counts in full, so back-to-back admissions cannot overcommit); the baseline decays at every sample, also during leases, and memory's never under the outside use measured with no lease (itself capped at the measured use), so the late-growth case still refuses.
- Bridges of leases that ended (released, expired, owner gone) are swept under the guard by every tenure that lists the leases, admissions included; orphaned bridges no longer linger.
- Windows CPU readings come from the `\Processor(_Total)\% Processor Time` counter instead of `Win32_Processor` LoadPercentage, which read far higher (38 % against 21 %); LoadPercentage is the fallback where the counter is absent. Both missing, or an unparsable answer, is still a failed sample.

## 0.4.1

- CPU is a measured resource in lease mode: busy cores of other programs (Windows CPU % × cores, Linux `/proc/stat` deltas between samples, never the lagging load average) count as outside use in the live clause, so a machine whose cores another program keeps busy no longer admits cpu leases on the ledger alone. Fresh readings (at most 10 s, re-checked inside the guard) are required where the probe works; ledger-only where no CPU probe can exist, reported in status; a failed sample queues. Jobs that demand no cpu never wait on CPU readings.
- New options `cpuMaxUtil` (100 %) and `cpuMarginCores` (0.5: outside busy cores counted as noise, since CPU readings are noisy).

## 0.4.0

Weighted, measured leases (docs/semaphores.md). Lease mode is the default; `lockModel: mutex` keeps the 0.3 behaviour.

- **Breaking behaviour:** a names-only `hardware_lock acquire` takes the default share (cpu 1 core, ram and vram 25 %, GPU compute 50 %, disk 25 %, a device whole) instead of every named resource whole. `exclusive: true` restores the 0.3 behaviour; `amounts` gives exact figures.
- Jobs share each resource while their amounts fit: cpu cores, MiB of RAM and of each GPU's memory, load units of each GPU's compute and of each disk. Commands are sized from per-class priors and the build tool's own job count; capacities are detected (or set with `capacity`), and undetected ones fall back to a mutex.
- Admission is serial machine-wide (a short ledger guard in `v2/guard`); leases (`v2/leases`) count their full grant for life. RAM, VRAM, GPU compute and disk load also pass a live clause against measured use, with fresh readings (at most 10 s) required where a probe works; `minFreeRamPercent` and `minFreeVramMiB` become enforced margins. Disk load is measured from raw counters (busy share; throughput share for NVMe and SCM), GPUs with `nvidia-smi`.
- Learned profiles: estimates follow measurements after 3 runs of a class (bounded, floors 0.5 for memory and 0.25 otherwise), shared by every session (`v2/profiles.json`); `learn` turns it off; `/hwlock profiles [reset [class|baseline]]`.
- The weighted queue: waiters record amounts; waiters ahead claim their demand when servable or after 5 minutes; reservations are leases converted by the owner's next command or acquire; a 0.3 waiter counts as wanting its resources whole.
- 0.3 and 0.4 sessions exclude each other: 0.4 keeps bridge records in the 0.3 lock directories it holds through leases and refuses where a live 0.3 or 0.1 lock is.
- `adjustJobs` (off by default) rewrites a cargo, make, ninja or cmake build with no job count to the count that fits; off, refusals suggest one.
- Status, `/hwlock status`, the pane and the tool's answers show capacity, granted and measured use, every holder with its amount (status keeps the deprecated `holder`), `granted`, `fitsWith`, and measured memory beyond a share (`overrun`). Tool input gains `amounts` and `exclusive`.
- New options: `lockModel` (`leases`), `capacity`, `defaultShares`, `adjustJobs` (`off`), `diskMaxUtil` (95), `gpuMaxUtil` (100), `learn` (`on`). User rules accept an optional `demand`.
- Internal: `logic.ts` split into `records.ts`, `tool.ts` into `toolviews.ts`; new lease-mode modules (see the README's module list).

## 0.3.4

- Releasing (the tool's `release` or `/hwlock release`) also takes the owner out of the queue, so a session that gave up waiting is no longer woken and reserved hardware later. With resources named, it leaves only when they cover everything it waits for. The answer reports `leftQueue`.
- Internal: TSDoc on `logic.ts` and the type contract.

## 0.3.3

Internal: the code is reorganised to the coding guides, with no change in behaviour.

- `register.ts` (1,720 lines) is now hook wiring only; its code lives in modules of one responsibility each (state, io, agents, lockfs, judge, take, waiterfs, probes, panelive, holds, acquire-set, waiting, tool, command, guard, lifecycle), none over 400 lines, all sharing one context object that every register resets in place.
- `resources.ts` re-exports `rules.ts`, `disks.ts` and `readings.ts`.
- No function is over 100 lines; the pane's drawing and the `tool.call` hook are split into named steps; the `/hwlock` verbs and the tool's actions are each a function.
- Named constants for timeouts and limits; unions or records instead of boolean flags and long parameter lists; values built with map, filter and reduce; documentation on every exported function and type.
- `hooks/*.js` files emitted by test runs are ignored by Git.

## 0.3.2

A guide-driven audit of every module; fixes for defects that left commands running unlocked or held locks too long:

- A subagent's end is taken from its `turn.complete` (the `agent.report` event exists only in newer engines, so the mod did not load on 2.1.309).
- Hold counting and release run on the one serial chain: a command starting while another's release was queued can no longer run unlocked, and a set that fails part way never lends its tentative holds.
- A background command's hold is pinned only after the command started; a refused or failed one releases it.
- Reading a lock or waiter record that fails is told apart from a missing record: a hold is no longer dropped on one failed read, a release is no longer reported done when the record could not be read, an orphaned lock after a failed read-back is moved away, and waiter files are written atomically.
- Session end and re-registration stop in-flight polls, heartbeats and timers.
- Command classification: no-lock and exception rules apply after `;`, `&&` and `|`; Windows switches such as `/e/y` are no longer read as drives; legacy keywords match whole words; quoted package-manager scripts are not skipped as prose.
- A path on no listed mount locks `disk-unmapped`; a failed disk detection still excludes sessions that did detect disks; `disk:D` on POSIX is unknown, not the root disk.
- A future heartbeat (clock skew) counts as stale; an unreadable owner is flagged, not shown as an id; a failed CPU reading is not 0% busy.

## 0.3.1

- Locks pane redesign: a summary line (held, yours, waiting, free); By holder and By resource views (hotkeys `h`, `r`) as bordered cards colored by owner; time bars against the expected end, red when overdue; running/idle/completed status of this session's subagents; Release buttons for locks this session took on purpose; Refresh (`u`); a glance form when minimized to a desktop widget; narrow panes swap the bars for text.

## 0.3.0

- `/hwlock pane` opens a live pane of every lock: its holder (session, and main loop or subagent by name and type), what for, held time, expected end, how this session holds it, and the waiters of each resource. Refreshed every 5 s while open and after this session's own takes and releases.
- Lock and waiter records carry an optional `agentName` (the subagent's name or task, and type), so any session can name another session's subagents. Older records still parse.

## 0.2.0

- One lock per resource instead of one lock for the machine: `cpu`, `ram`, `gpu`, `vram`, `device`, and one `disk-<id>` per physical disk (drive letters on one disk share a lock). Locks live in `<root>/locks/<id>`, each with the same exclusive-create, token, heartbeat, takeover and sweep machinery as before. Jobs that need different hardware run in parallel; jobs that need the same hardware take turns.
- The hook classifies every Bash and PowerShell command (table-driven, extendable with the `resourcePatterns` option): benchmarks, GPU and training jobs, stress and load tests, emulators, flashing, disk-heavy copies and archives, and (`lockBuilds`, default on) builds and full test suites. A foreground command takes the locks it needs, runs and releases them; a background command keeps them with a note to release; a command whose resources are held elsewhere is refused with every holder named, and nothing is queued or kept.
- Disks are detected at session start (Windows PowerShell `Get-PhysicalDisk` and `Get-Partition`; Linux `lsblk -J`), cached 12 hours and refreshed by `/hwlock status`; the disk of a command comes from its absolute paths, else the working directory. A failed detection leaves one lock for all disks, with a toast.
- `hardware_lock` takes `resources` (ids and aliases such as `disk:D:`, `disk`, `disks`, `all`) and `shareWithSubagents`; an acquire takes all of the set or none of it and queues the session for the whole set, which is woken only when all of it is free (first in line on each of its resources). `hardware` alone still works and maps to resources. `release` takes optional `resources`. `status` lists every resource with holder and waiters.
- Locks are owned per agent (the main loop or one subagent). A main-loop lock covers its subagents only when taken with `shareWithSubagents`.
- Advisory load check before a locked job runs: free RAM, CPU load and free VRAM (`nvidia-smi`), cached 10 seconds, with the options `minFreeRamPercent`, `minFreeVramMiB` and `maxCpuPercent`; a loaded machine gets a note, never a refusal. `/hwlock status` shows the readings.
- `/hwlock release` and `break` take optional resources.
- A live 0.1.x single lock counts as holding every resource and is never written.
- A subagent that ends releases its locks and leaves the queue (on `agent.report`); the main loop's `release` and `/hwlock release` free its subagents' locks too.
- A refused command waits briefly in the hook for the hardware (at most 6 s, only while the hook budget has more than 2.5 s left, otherwise it is refused at once), then is refused with every holder named and its owner queued. Taking a resource whose first live waiter is another owner is refused, so a queue is kept.
- A waiter whose whole set is free and who is first in line gets the set taken for it as a reservation (2 minutes, pinned, released if unused or on explicit release) before it is told: the main loop by note or prompt, a subagent by a message to its running loop. A reserved owner's next command uses the reservation.
- A subagent refused what its own main loop holds is told to ask for `shareWithSubagents`.
- Disks: an unlisted Windows drive letter locks `disk-<LETTER>` (and the detection runs again, at most every 5 minutes); `\\?\` and `\\.\` prefixes are read; mapped network drives and UNC paths share `disk-net`. The first detection runs in the background.
- Builds lock the disks of their paths and the working directory's. Listing, dry-run and help forms (`make help|clean|-n`, `tar -t`, `unzip -l`, `7z l`, `--help`, `--version`) are not locked. Commands that detach a job (trailing `&`, `start`, `Start-Process`, `nohup`, `setsid`) keep their locks. Build commands take no load readings; readings are cached 60 s.
- Acquisitions and releases of a session run one at a time; a session end renames its locks in parallel.
- Upgrade note: reload every session after upgrading; a 0.1.x session does not see the 0.2 locks.
- Aging: a waiter queued for 5 minutes claims its place on all its resources even while it cannot run yet, except against owners that already hold part of its set. Only the first 8 waiters of a resource are looked at. A busy-timed-out tool `acquire` queues the owner, with a longer deadline; a subagent the engine does not list counts as running; the give-back after an aborted take runs detached.
- A queued waiter keeps its place on a resource only while it could be served now (its other resources free or its own), so an idle resource is not held for a waiter blocked elsewhere and a holder is never deadlocked against a waiter; a waiter that could run keeps its place against newcomers.
- The hook's waits stay inside its 10 s budget (each take is given what is left minus 1.5 s, and gives back what it took if abandoned or if the dispatch was cancelled); a slow chain makes the command refused and its owner queued, never run unlocked. The release after a command is bounded the same way and finishes in the background; a subagent's `agent.report` does its cleanup detached.
- Before reserving for, or messaging, a subagent, the mod checks that it is still queued and listed as running.
- Docs: a subagent's background locks are released when it reports, even if its job keeps running; a placeholder `disk-<LETTER>` may duplicate a known disk until re-detection.
- Options: new `lockBuilds`, `resourcePatterns`, `minFreeRamPercent`, `minFreeVramMiB`, `maxCpuPercent`; `heavyPatterns` is replaced by `resourcePatterns`.

## 0.1.1

- Heavy-run matching ignores prose: the body of a heredoc or PowerShell here-string that only writes to a file or prints (`cat`, `tee`, `>`, `Set-Content`, `Out-File`, `Add-Content`) and the contents of quoted strings are removed before the patterns run. Executed text is kept: a body whose line names or pipes into a shell or interpreter (or `iex`, `eval`, `<<<`), and a quoted string in command position, after an interpreter and its flags (`bash -c`, `python "x.py"`, `powershell -Command`), after `cmd /c`, `eval`, `iex`, `Invoke-Expression`, `Start-Process`, `-ArgumentList`, or a double-quoted string with `$(` or a backtick. A command with an unclosed quote or heredoc is matched as written.
- A heredoc body is also stripped when its line reads standard input as data (`git commit -F -`, `--file=-`, `gh ... --body-file -`); `ssh host <<EOF` and `adb shell <<EOF` bodies are kept. An interpreter name inside a file or folder name (`docs/python/x.md`, `~/bash/x.md`) no longer counts as an interpreter.
- Command-position patterns skip wrappers (`sudo`, `time`, `nohup`, `nice -n N`, `env`, `timeout N`) and VAR=value prefixes.
- Script-file patterns (`train.py`, `soak_test.py`) match only when run through an interpreter or `./`, so `cat load_test.py` and `git add x.py train.py` are not refused.
- The stress, soak and load pattern now matches commands (`stress`, `stress-ng`, `locust`, `wrk`, `ab -n`, `k6 run`, `artillery run`, `vegeta attack`) and scripts (`npm run load-test`, `soak_test.py`), not the bare English phrase.
- Command-position patterns also match after a newline.

## 0.1.0

- Machine-wide hardware lock: `hardware_lock` tool (`acquire`, `release`, `status`), `/hwlock` command (`status`, `release`, `break`), heartbeat and stale takeover, queued waiters woken without messaging other sessions, `enforce` and `heavyPatterns` and `lockRoot` options.
