# Weighted, measured leases for Hardware Lock: decision record and implementation handoff

Status: implemented in 0.4.0 (revision 3 of the design); the implementation notes at the end record where the code reads the design. It folds in the user's decisions, critic round 1
(F1-F9) and critic round 2 (N1-N5). Base: `main` 0adeb96, version 0.3.4. Target: 0.4.0.
Figures marked *(est.)* are estimates that nobody has measured yet.

## 1. Problem, requirements, non-goals

Today every resource is a machine-wide **mutex**: a directory `locks/<id>` created with `mkdir`, an `owner.json` renamed in,
heartbeat 30 s, stale takeover after 2 min (`lockfs.ts`, `take.ts`, `logic.ts` `STALE_MS`). Two `cargo build`s both need
`cpu` + `disk-N`, so they always take turns, even where both fit. Load readings are advisory and cached 60 s
(`probes.ts` `READING_CACHE_MS`), so nothing prevents RAM or VRAM overflow between jobs that hold different locks.

Goal: counting admission that knows the hardware. Many small jobs or one large job run. Admission never knowingly
overflows RAM, VRAM, a disk's I/O or a GPU's compute. Estimates start from static priors and are then learned from
measurements on this machine.

Non-goals: enforcement on processes the mod did not start (it stays cooperative); per-process accounting; a daemon or IPC
other than the shared lock folder; scheduling across user accounts; NUMA placement.

Compatibility: the `hardware_lock` tool, `/hwlock` (status, pane, release, break) and the pane keep working. 0.3.x and 0.4
sessions running side by side exclude each other correctly. User decisions: `adjustJobs` off by default; GPUs shared by VRAM
and by a separate compute capacity; disk capacity measured, not fixed slots; names-only tool acquire takes a default share.

### Acceptance criteria (each backed by a test in section 9 unless marked manual)

| # | Criterion |
| - | - |
| A1 | Two `cargo build -j 8` on a 16-core / 32 GiB / SSD machine are both admitted when the estimates fit; a third that exceeds cpu, ram or disk is refused and queued. |
| A2 | An exclusive job (an `'all'` rule such as `cargo bench`, `fio`; a tool acquire with `exclusive: true`) is admitted only on an unused resource, and while it holds it every other demand there is refused. |
| A3 | Admission never sets `ledgerUsed + grant > capacity` for any resource, also with sessions racing (harness interleavings, guard takeover included). |
| A4 | Measured resources (ram, vram, disk, gpu compute) also pass the live clause of section 2a: `outside + Σ all active grants + request + margin ≤ total`. A job that grows late, or two back-to-back admissions, cannot overcommit. RAM and VRAM need a reading at most 10 s old wherever a probe works, and queue until one arrives. Only a resource with no probe on this machine is admitted on the ledger alone, which status reports. |
| A5 | Disk: per physical disk, capacity is 100 load units with a `diskMaxUtil` ceiling. A job's load comes from its learned profile, or a conservative prior. Several jobs share a disk while their loads fit; a disk measured near its ceiling queues new disk-heavy jobs; one job measured at the ceiling holds the others out. |
| A6 | GPU: per GPU, VRAM (MiB) and compute (100 load units) are separate capacities; several GPU jobs run when both fit; an exclusive job takes both whole. |
| A7 | Learning: after 3 completed runs of a workload class with attributable samples, its estimate follows the measurement (bounded), on every session sharing the lock folder; with learning off, or before then, the priors apply. |
| A8 | A holder that stops heartbeating has its leases reclaimed after `STALE_MS` (2 min). A crash in the middle of an admission blocks others for at most `GUARD_STALE_MS` (10 s) plus one guard takeover (about 4 spawns). |
| A9 | `hardware_lock acquire` with resource names only takes the default share (section 3) and is all or none, and queues. `/hwlock status`, `release`, `break` and the pane work; the status answer still carries `holder`. |
| A10 | Cross-session correctness through the shared folder only (`mkdir`, file rename `move /y` / `mv`, renames to fresh unique directories), on Windows and POSIX. |
| A11 | A 0.3.x and a 0.4 session never hold conflicting capacity at once, in either direction, including the 0.1 legacy lock (tests plus manual check). |
| A12 | A large waiter is not starved by a stream of small jobs, including one session streaming background builds: after `AGING_MS` (5 min) its full demand is claimed. |
| A13 | Ledger critical section: p95 under 2 s on Windows with 10 live leases, bridges on, and two builds running (manual measurement in S2/S3; a gate for S4). |

## 2. Current architecture (from source)

- **Lock**: `locks/<safeId>` via `mkdirArgv` (`cmd /c mkdir`). The owner record is written to `<root>/owner-*.tmp` and
  renamed in with `move /y` (`lockfs.placeOwner`), which fails when the directory is gone. Stale locks are renamed to a
  unique `stale-*` tombstone, then deleted or **put back** if they turn out live (`take.takeOverStale`, lines 82-85).
  Staleness uses the fixed `STALE_MS`, and the sleep guard `judge.canJudge` suspends all judging for `STALE_MS` after a gap
  in this session's ticks.
- **Sets**: `acquire-set.acquireSetNow` first checks `legacyHolder` (the 0.1 `<root>/lock`), then takes ids in sorted order
  and gives back on refusal. It respects `nextInLine` (servable waiters first) and `claimsByAge` (5 min). Owners holding
  any pinned hold are exempt from aged claims (lines 37-40).
- **Holds** (`state.Hold`): `refs` per command, `pinned` (tool, background, reservation), `shared`, `reservedUntil`.
- **Queue**: waiter files (`waiterfs.ts`; `logic.parseWaiter` ignores extra fields), a 15 s poll, and a 2 min reservation.
- **Hook**: `guard.guardShell` takes the set around `next(e)` within the hook's time cap (the plugin's own 10 s `HOOK_CAP_MS`, or the host's budget when smaller), waiting at most 6 s.
- **Readings**: Windows CIM (`ramFreeKb`, `ramTotalKb`, cpu load), Linux `/proc/meminfo` + `nproc`, `nvidia-smi`
  `memory.free,utilization.gpu` (worst GPU). Cached **60 s** per session. Advisory only.
- **Disks**: `disks.ts` records `media` (HDD, SSD, SCM, network, unknown) and, on Windows, `bus` (for example NVMe).
- **Engine** (vendor types `claude-code.d.ts`, `EngineEventOf['tool.call']`, `ToolCallInput`; read from the-crew 2.1.14's
  copy, because this repo's types are laid in by the engine and not committed): a hook may return
  `next({ ...e, command })`, and `next(e)` "runs the hooks beneath, then core (the permission prompt, the tool itself)".
  The permission prompt therefore sees a rewritten command.
- **Size pressure (G8)**: `tool.ts` has 317 lines and `logic.ts` 348; slice S1 splits them first (section 9).

## 2a. Principle and invariant

The user's principle: "the allocation should be serial, but the share of the resource should be a semaphore". It means:

1. **Serial allocation.** Every admission decision, in every session, runs inside one machine-wide serial section: the
   ledger guard (section 7). Inside it the admitter reads the ledger, validates the freshness of the timestamped
   readings it brought in, checks the request against both, and commits the lease. No two admissions ever interleave.
   Reservation commits and conversions to a larger demand also go through it.
2. **Semaphore holding.** Committed leases coexist up to capacity. The guard is held for the decision only (≤ 5 s,
   typically under 1 s *est.*), never while jobs run.
3. **Full grants, for life** (since 0.4.10 with one exception: the idle share of an old lease on a solid-state disk, see
   "0.4.10: idle disk shares"). Every active lease counts its full amount until it is released or reclaimed, both in the
   ledger and in the live clause, whatever it uses at the moment. A job that grows late (a cargo link, a converted
   reservation) is therefore always covered. There is no settle window.
4. **Short and crash-safe.**
   - Leases are built in a temp directory and committed by a unique rename.
   - The guard token is re-checked after commit; a missing or unreadable `guard/owner.json` counts as not ours.
   - Stale takeover is bounded at 10 s, with no put-back.
   - Slow probes (PowerShell, `nvidia-smi`, disk counters) never run inside the section. The sampler or the admitter
     samples first, and the section only checks the readings' age.

**Invariant**, evaluated in one serial step per admission, for every resource `r` in the request:

- Ledger: `Σ amounts of all active leases[r] + request[r] ≤ capacity[r]` (an exclusive lease counts as capacity).
- Live, for measured `r` (ram, each GPU's vram, each disk, each GPU's compute, and since 0.4.1 cpu), with `outside` as estimated below. The
  clause therefore holds against the *estimated* outside use, not a proven bound:
  `outside[r] + Σ amounts of all active leases[r] + request[r] + margin[r] ≤ total[r]`.
  - For memory, `total` is physical RAM or the GPU's VRAM, and `margin` is `minFreeRamPercent` or `minFreeVramMiB`.
  - For utilizations, `total` is the ceiling (`diskMaxUtil`, `gpuMaxUtil`) and `margin` is 0.
  - For cpu (0.4.1), `total` is cores × `cpuMaxUtil`/100, `margin` is 0, and outside busy cores up to `cpuMarginCores` count as noise (see 0.4.1 below).
  - `outside[r] = used[r] − realized[r]`, where `used = total − free` (or the measured load).
  - Memory: `realized[r] = clamp(used[r] − baseline[r], 0, Σ grants[r])` estimates what the active leases use now, so
    `outside[r] = max(baseline[r], used[r] − Σ grants[r])`. `baseline[r]` is raised at once whenever `used − Σ grants`
    exceeds it, and otherwise moves toward `max(used − Σ grants, floor[r])` by EWMA at every sample, also while leases
    are active (0.4.2). `floor[r]` is outside use measured over sample intervals with no active lease on `r` (an EWMA),
    capped at the measured `used` every sample (outside use can never exceed it), so a lease using less than its grant
    never pulls the baseline under it, outside use that shrank while a lease runs does not hold waiters out, and a lease that once used far beyond its
    grant does not keep the baseline up for as long as any lease runs.
  - Loads (cpu, disk, GPU compute; 0.4.2): `outside[r] = max(used[r] − Σ sampled[r], 0)` from the fresh reading, with no
    sticky baseline, where `sampled` are the grants of the active leases that were already active when the reading was
    taken (the sample's `leaseIds`, listed before measuring); a grant committed after the reading counts in full in
    `Σ grants`, so back-to-back admissions against one reading cannot overcommit. A lease's past overuse must not hold waiters out (it starved them for hours in 0.4.1), and
    overcommitting a load only slows jobs.
  - This is **not** a guaranteed upper bound on outside use. Outside growth during a lease is booked to the leases until
    `used − Σ grants` exceeds the baseline. Example: baseline 10 GiB; A is granted 8 GiB and uses 2 GiB; outside use
    actually grows to 20 GiB; B (6 GiB) passes, and 34 GiB is needed of 32 GiB.
  - A strict alternative that ignores realized use (`outside = used`) would count running leases twice and refuse
    concurrent cargo builds, failing G1. So the formula is kept, and the gap is a residual risk (section 10). A lease
    that overruns its grant only inflates `outside`.
- Freshness (N2):
  - **ram and vram**: the reading must be at most `READING_GATE_MS` (10 s) old wherever a working probe exists. Without
    one, the request is refused 'waiting for a reading' and the owner queued; the poll samples and retries.
  - Only when the probe is unavailable on this machine (no `nvidia-smi`, an unsupported OS) does the ledger clause alone
    apply. Status shows "ledger only (no probe)" for that resource.
  - **Disk and GPU compute**, whose overcommit slows jobs but does not crash them, follow the same rule when their probe
    works. When it is missing, the ledger with learned estimates applies, again reported in status.

If any check fails, nothing is committed. If the post-commit token check fails, the lease is withdrawn before the command
runs, so the step either happened whole inside one guard tenure or not at all.

**How tests prove it** (S2, S4, S6):

1. A harness property test runs N sessions with random demands, crashes, guard takeovers and interleavings. After every
   step it asserts the ledger clause over the lease directory.
2. Late growth (N1): 32 GiB, outside use 20 GiB, margin 3.2 GiB. A is granted 8 GiB and uses 2 GiB at t = 90 s;
   B (6 GiB) must be refused. The same holds after A's reservation is converted.
3. Back-to-back (F1): two sessions against one fixed reading; the second is refused where the reading alone would pass.
4. Freshness (N2): with a working probe and a reading 11 s old, a ram request queues and is granted after the next
   sample. With the probe absent it is granted on the ledger, and status reports "ledger only".
5. Guard loss (F4): a holder is pushed past `GUARD_STALE_MS` and a successor commits. The late holder must withdraw, and
   both clauses hold.
6. No probe is spawned in guard tenure: the harness records process runs, and only `mkdir`/`move`/`rmdir` may appear.

## 3. Capacity, demand and live gates

Amounts are integers in base units.

| Resource id | Unit | Capacity | Live gate |
| - | - | - | - |
| `cpu` | logical core | Windows `NumberOfLogicalProcessors` (summed), Linux `nproc`, macOS `sysctl -n hw.logicalcpu`, cut to `cpuMaxUtil` (default 100 %) | busy cores (0.4.1): Windows CPU % × cores, Linux `/proc/stat` deltas between samples; outside use up to `cpuMarginCores` (0.5) counts as noise |
| `ram` | MiB | total − reserve; reserve = `max(2048, total × minFreeRamPercent/100)` | free RAM − margin |
| `vram`, `vram-<i>` | MiB | `nvidia-smi memory.total` of GPU i, minus `minFreeVramMiB` | that GPU's free VRAM − margin |
| `gpu`, `gpu-<i>` | load unit, 100 per GPU | 100 × `gpuMaxUtil`/100 (default 100) | `utilization.gpu` of GPU i |
| `disk-<id>` | load unit, 100 per disk | 100 × `diskMaxUtil`/100 (default 95) | the disk's measured load (section 4) |
| `device` | slot | 1 | none |

- `gpu` and `vram` are GPU 0, which keeps the 0.3 ids. Further GPUs are `gpu-1`, `vram-1`, and so on. A GPU job is
  placed on GPU 0 unless the command names `CUDA_VISIBLE_DEVICES`. Other placement is out of scope.
- An undetected capacity degrades that resource to the 0.3 mutex: capacity 1, every demand 1.
- The `capacity` userConfig option (JSON) overrides any id, for example
  `{"cpu": 12, "ram": 24576, "disk-2": 100, "gpu": 100}`.

**Demand** per rule in `rules.ts`, per resource:

- `n`: a fixed amount.
- `'all'`: exclusive. The lease is flagged, and counts as full whatever the capacity.
- `{ jobs: true }`: elastic in a parallelism `j`.

The static table below gives the **priors**; learned profiles scale them (section 5). *(All values est.)*
Disk loads are for mechanical and unknown disks. Since 0.5.3 a job books 5 of a solid-state disk, and 20 where the table says 80 (the owner's
decision: measured, builds use under 5 of one and bulk copies under 12).

| Rule class | cpu | ram MiB | disk load | gpu load / vram |
| - | - | - | - | - |
| cargo build/test | `j` | `1024 + 768·j` | 30 | |
| make, cmake --build, ninja | `j` | `512 + 512·j` | 30 | |
| dotnet, msbuild (`j` 1 without `/m`); gradle, maven (`j` 2 without `-T`) | `j` | `1024 + 512·j`; 4096 | 30 | |
| go test ./... | `j` | `1024 + 256·j` | 30 | |
| npm/pnpm/yarn build or test; pytest suite | 2; 1 (`-n N`: N) | 2048; 1024 | 20 | |
| benchmarks, load generators, stress | all | 1024 (stress: all) | | |
| training, torchrun, deepspeed, accelerate | 2 | 4096 | | 100 / all |
| vllm serve; docker `--gpus` | 2 | 4096 | | 60 / all |
| llama-bench, nvidia-smi clocks | 2 | 4096 | | all / all |
| emulators; flashing | 4; | 4096; | | device 1 |
| bulk copy, archive, git clone, docker build | | | 80 | |
| fio, diskspd, dd | | | all | |

Unseen I/O-heavy classes start high on purpose (80), so an unmeasured copy on an HDD runs alone until its real load has
been learned.

**Parallelism `j`** comes from the matched build tool's own flag in the command (`-j N`, `--jobs N`, `-jN`,
`CARGO_BUILD_JOBS=N`, `/m:N`, `--max-workers=N`, `pytest -n N`). Unbounded forms (`make -j`, `ninja -j 0`, `/m` with no
number, `-n auto`) and counts the shell works out (`-j$(nproc)`) mean all cores; a percentage is that share of them. A count set by variable (`linevars.ts`:
`CARGO_BUILD_JOBS`, `RUST_TEST_THREADS`, `CMAKE_BUILD_PARALLEL_LEVEL`, `MAKEFLAGS`, `GOMAXPROCS`, `DENO_JOBS`) counts when it certainly is in force: in front of the command, or
exported before it once and outside any block or subshell; a flag wins, also one that cannot be read (every core); and each command of a line is sized; cargo's `-j -N` means `cores − N`. Otherwise, with `adjustJobs` on, `j` is the largest
value in `[max(2, cores/4), cores]` that fits. Otherwise it is the tool's default (cargo, ninja, dotnet, msbuild, gradle:
all cores; make: 1). `cargo test` also runs test threads equal to cores, so its cpu demand is
`max(j, --test-threads or cores)`.

**Names-only tool acquire takes a default share**:

| Resource | Default share |
| - | - |
| cpu | 1 core |
| ram, vram | 25 % of capacity |
| gpu compute | 50 % of capacity |
| disk load | 25 % of capacity, 5 % of a solid-state disk's |
| device | whole (capacity 1) |

These are user decisions, overridable with the `defaultShares` userConfig option (JSON, same keys).

`exclusive: true` takes all named resources whole. `amounts` gives exact figures. Under-reservation is guarded three ways:

1. The live clause counts the holder's full share for life, and measures any use beyond it as `outside`, so later
   admissions are refused rather than admitted into memory the holder took.
2. The sampler compares attributable use against the share. On an overrun, the holder's next tool answer and the status
   note "measured X exceeds your share Y; release the lease and acquire a larger one".
   A held lease never grows (0.5.1): an acquire that names more than the owner's own lease holds, or a resource it holds
   together with one it does not, is refused and says to release first. An acquire of only resources not held yet is a new
   lease. The held lease stays, and the owner is not queued, since a reservation beside it would count both. After the release the
   new acquire waits in line like any other, so an acquire is no way past an aged waiter with a small lease. A command still is
   one, a known limit: aged claims on a resource are waived for a command whose owner holds any of it under a tool lease (F7).
   A release frees nothing under a foreground command that runs in the lease: the whole lease goes when the command ends, a
   named part stays until it is released again. Background jobs are the exception: the lock does not see them end, so a
   release frees their leases, and the lease they run in, at once. Every answer that says to release names the owner's
   background jobs that have a lease of their own.
   Both the command's start and the release read this on the lock chain, so neither overtakes the other.
3. Tool leases are learned by their `hardware` label, as `tool: <label>`, never as the command class of that name (0.5.3).

The residual risk is a holder that grows beyond its share *after* others were admitted. It is stated in the tool
description and in the README limits.

**Live clause**: section 2a defines it, for every measured resource, together with the freshness rule. Readings are taken
outside the guard, and the 60 s cache stays for the advisory note only.

## 4. Measuring disks and GPUs

**Disk load metric** (0-100 per physical disk):

- HDD, SATA SSD, unknown media: busy % (time with I/O in flight).
- NVMe/SCM, where busy % saturates long before the device does: throughput as a share of the disk's learned peak, where
  `peakBps` is the highest 15 s sample seen, decaying 1 % a day. Priors *(est.)*: NVMe 2000 MB/s, SATA SSD 450 MB/s,
  unknown 150 MB/s.
- Read and write bytes are kept apart. A profile records its read share, and on an HDD two jobs that are not both
  ≥ 90 % reads get a 1.3× seek penalty on their summed load *(est.)*. That lets read-only jobs share an HDD while their
  loads fit.
- Known gap: random small I/O on NVMe is under-measured by throughput share.

**Probes**:

- Windows: one PowerShell call (combined with the existing RAM/CPU query to share start-up) reads
  `Win32_PerfRawData_PerfDisk_PhysicalDisk` (`Name` such as `1 D: E:` mapped to `disk-1`, `PercentIdleTime`,
  `DiskReadBytesPersec`, `DiskWriteBytesPersec`, `Timestamp_Sys100NS`, `Timestamp_PerfTime`, `Frequency_PerfTime`).
  Load comes from deltas between two raw readings, so it is locale-independent, unlike `Get-Counter` or `typeperf`
  counter paths. The exact counter formulas are confirmed by hand on Windows in S6, as the disk detection was.
- Linux: `/proc/diskstats` deltas: field 13 (`io_ticks`, ms busy) over the interval, and sectors read/written × 512.
- GPUs, everywhere: `nvidia-smi --query-gpu=index,utilization.gpu,memory.used,memory.total --format=csv,noheader`.
- macOS: no disk or GPU probe; priors and the ledger only.

**Cost and cadence** *(est.)*:

- Windows: about 0.5-1.0 s wall and about 0.3 CPU-seconds per PowerShell sample, plus 0.1-0.3 s for `nvidia-smi`.
- Linux: file reads, under 10 ms.
- A sample is taken every 8 s while any v2 lease or waiter exists on the machine (so most admissions find one at most
  10 s old), by whichever session finds `v2/samples.json` older than 6 s. Collisions are harmless.
- `v2/samples.json` holds `{ at, raw, prev, derived: { disk, gpu, ram, cpuBusyCores }, baseline, released }`
  (`released`: lease ids released in the last interval, so attribution skips intervals that contain a release), written with tmp +
  `move /y` and no guard, last writer wins. The raw counters are machine-global, so any two readings with Δt ≥ 2 s give a
  valid delta.
- An admission whose sample is too old samples first, outside the guard. It takes one raw reading and deltas it against
  the file's (≤ 120 s old), or the tool and the poll take a 1 s two-shot sample. If no fresh reading can be had within the
  hook budget, ram and vram requests queue ('waiting for a reading') per section 2a. Only a resource with no probe on
  this machine is admitted on the ledger, as reported in status.
- `baseline` is outside use per resource as defined in section 2a: raised at once to `used − Σ grants` when that is
  higher, else an EWMA toward it at every sample (memory never under `floor`); `floor` is the memory outside use
  measured with no active lease (an EWMA). The live clause reads the baseline for memory only.

## 5. Learning profiles (all resources)

**Attribution** happens per sample interval `[prev.at, at]` and per resource (each disk, each GPU's compute and VRAM, ram,
cpu). The lease holder's own session does it every 8 s (since 0.4.3; before, only at its 30 s heartbeat, which saw
about one sample in four) and again at the heartbeat, reading the newest sample; each sample counts once per lease.
Most samples are seen; with several sessions sampling (every 6 s at most) some still fall between ticks. It reads
`samples.json` and the lease list, with no spawns. An interval is skipped when a lease the sample saw is no longer
active: its use would otherwise be booked to the leases left.

- **Solo interval**: exactly one live lease had demand on the resource for the whole interval, and no live 0.3 lock is on
  it. The lease records `measured − baseline` as a full sample. For memory, the baseline is the reading taken at its
  admission. For a load it is at least the idle floor (0.5.3): what others used with no lease active, falling at once to a lower idle reading and capped at
  the measured use. That gives the least the job can have used; without the floor, the most, since the others may have stopped. A run moves only a
  factor outside these two, to the nearer one, so load that was there before the job neither raises an estimate nor hides the job's own.
- **Shared interval**: if `measured − baseline > 1.1 × Σ estimates`, each participant records a **raise-only** sample
  `estimate × (measured − baseline) / Σ estimates`. Otherwise it records nothing. Shared intervals can raise estimates
  but never lower them.

**Update**: at release, a lease with at least 2 samples computes its run value: the peak of its samples for ram, the p90
for every other resource (0.4.3, the owner's decision: a build's RAM comes in short link-phase peaks the p90 skips). It
then updates
its profile entry **under the guard** (release takes the guard for bridges anyway; when the guard is unavailable the
update is dropped, not queued).

- Key: `class|resourceId` (`class|ram@peak` for ram). `class` is the rule label, the user rule label, or `tool: ` and the normalized tool `hardware` label. A `cargo test` that runs its tests is the class
  `cargo test run` (0.5.3), for which the factor of `cargo` stands in until it has 3 runs. A solid-state disk's key ends in `@ssd`, with a floor of 1.
- Stored value: a factor `f = run value / prior(j_run)` as an EWMA (α = 0.3) with count `n`, so elastic classes learn
  one factor across `j`.
- Estimate: `prior(j) × max(f × 1.2, floor)` once `n ≥ 3`, else the prior. The floor is 0.25 for cpu, disk and gpu
  compute, and 0.5 for ram and vram (an under-estimate there risks OOM). Capped at capacity.
- Exclusive classes are never learned down.

**Store**: `v2/profiles.json`, `{ v: 1, entries: { key: { f, n, at, r? } } }` (`r` a disk's read share). Ram entries
learned from peaks have their own key, `class|ram@peak` (0.4.3); a `class|ram` entry was learned from the p90 and is
dropped on read, so its class starts again from the prior. A 0.4.2 session on the same machine keeps the `@peak`
entries but never reads them, at most 256 entries (the least recently
updated are dropped), written by read-modify-write under the guard with tmp + `move /y`, so updates are atomic and
shared by every session. `learn` (on/off) turns it off; `/hwlock profiles` shows the entries and
`/hwlock profiles reset [class]` clears them. A corrupt file is read as empty and rewritten.

## 6. Alternatives considered

| | A. Mutexes + N-slot counting | B. Weighted leases in a guarded ledger (**chosen**) | C. Admission by live load only |
| - | - | - | - |
| Mechanism | `capacity` slot directories per resource; a demand takes `n` slots with `tryAcquire` | One lease directory per job with amounts for its set; read-sum-check-commit inside a short `mkdir` guard; measured gates on top | Admit when live readings leave room |
| Races | Good | Good once the token is rechecked after commit (F4) | Fails A3/A4: simultaneous starts see the same free figure |
| Cost on Windows | 20+ slot spawns per admission, the same per heartbeat | 7-8 spawns, 13-15 with three new bridges (section 7) | Low |
| Units | Coarse slots; fixed disk slots (rejected by the user) | MiB and load units, learned | n/a |
| Large job | Slot-by-slot livelock | One decision; aging claims | Starves |

Disk metric alternatives: fixed slots (rejected by the user); MB/s alone (misses HDD seek saturation); busy % alone
(saturates early on NVMe). Chosen: busy % for HDD and SATA, throughput share for NVMe.

Profile storage alternatives: per-session memory (not shared, lost at exit); an append log (unbounded, needs
compaction). Chosen: a bounded shared file under the guard.

Rejected: a tool `size` shortcut (ambiguous across resources).

**Decision: B with measured gates and learned priors.** It alone meets A3-A5 within the hook budget.

**Revisit if**: A13 fails (batch bridge work, or keep 0.3 mutexes for cpu only); about 50 live leases is common; NVMe
random-I/O jobs overrun their admitted load; the engine gains a lock or shared-memory primitive.

## 7. On-disk format and protocol

Under the lock root (`layoutOf`, unchanged). Everything new lives in `v2/`, so a later format takes `v3/`.

```
v2/guard/owner.json           ledger guard (own module, not take.ts)
v2/tmp/<unique>/lease.json    lease being built (swept after 60 s)
v2/leases/<ownerKey>-<ms>-<rand>/lease.json
v2/samples.json  v2/profiles.json  v2/stale-*  v2/*.tmp (swept as today, extended to v2/)
locks/<id>/owner.json         0.3 locks and 0.4 bridges;  lock  (0.1 legacy, read only)
waiters/*.json                as today, plus optional amounts
```

See the [lease contract](lease-contract.md) for the published record schema and lock root rules.

**Guard (F5)**: a new `ledgerguard.ts`, not `take.tryAcquire`, which puts tombstones back.

- Take: `mkdir v2/guard`, then `placeOwner` with a fresh token and `at`, then read the token back.
- Stale when `at` (or the directory's mtime, if there is no record) is older than `GUARD_STALE_MS` = 10 s.
- Sleep rule, replacing `canJudge` for the guard: the Ctx keeps `{ token, firstSeen }` across attempts, measured by this
  process's own tick clock. The guard is also stale once the same token has been seen unchanged for 10 s of this
  process's ticks. A single hook attempt waits at most 6 s, so this can take two attempts.
- Takeover renames to a unique tombstone and deletes it, with **no put-back**. A live holder that loses the guard this way
  finds out at its post-commit check and withdraws (F4).
- Release uses `freeOwnLock` with the token check.

**Admission** (`admit(owner, demand)`, the lease-mode body of `acquireSetNow`):

1. Outside the guard:
   - Check `legacyHolder`; a live 0.1 lock refuses everything, as today.
   - Get readings: ram and vram at most 10 s old where a probe works, sampled here if needed (section 4).
   - Read the waiters and the `locks/<r>` snapshots.
   - Pre-create absent bridges (step 7, the `mkdir` case only) to shorten the critical section.
2. Take the guard, within the hook budget, else refuse 'busy' and queue. Everything up to the commit must finish within
   `GUARD_MAX_MS` = 5 s, else the holder aborts: it removes its tmp directory and refuses 'busy'.
3. List `v2/leases` and read each record with settled retries (N5).
   - Reclaim, by unique tombstone rename, a lease whose `heartbeatAt` is older than `STALE_MS`.
   - Reclaim a lease directory at once **only when its record reads as absent** after the retries. That cannot be
     legitimate, because leases are committed whole by rename (F3).
   - A record that stays unreadable or unparseable (a replace in flight, a scanner) refuses 'busy' while the directory
     is younger than `STALE_MS`, and is reclaimed after that.
4. `used[r]` = Σ amounts of all active leases, at their full amounts (capacity if any lease is exclusive on `r`, or if a
   live **non-bridge** 0.3 lock holds `locks/<r>`).
5. `claimed[r]` = demands of servable waiters ahead of this owner, plus aged waiters. The aged-claim exemption applies
   only to `kind: tool` leases (F7): on the resources the owner already holds under one, and to the whole claim of a waiter
   that waits for such a lease of the owner or its main loop (see *0.5.0: claims and kept leases*). A background lease waives
   nothing on its own resources; it counts for the whole claim only when it was taken before the waiter could claim.
6. Grant all or none: fixed `n`, `'all'` (needs used = claimed = 0) or elastic (largest fitting `j`). The grant must pass
   both clauses of section 2a with `used + claimed` as the sum of grants. A miss refuses the whole set, naming holders
   and, for elastic rules, a `-j K` that fits now.
7. **Bridges (F9, N3)**: each `r` must have a bridge `locks/<r>` while v2 holds it. The bridge record is a 0.3 `Owner`
   with `sessionId: "hardware-lock-v2"`, `hardware: "shared leases (0.4)"`, a reason listing the holders, and its own
   token. Bridges are **create-only**: v2 never writes into a directory whose record is not a young v2 bridge. Cases:
   - Absent: `mkdir`, then place the record with a new token and read it back.
   - Young v2 bridge (`heartbeatAt` less than `STALE_MS/2` = 60 s old): adopt it in place, keeping its token, and read it
     back. 0.3 never judges such a bridge stale, so no 0.3 takeover can be racing the write.
   - Aging v2 bridge (60 s to `STALE_MS`), inside the guard only: rename it to a unique tombstone, then `mkdir` a fresh
     one. If that `mkdir` fails, a 0.3 session got in, so refuse.
   - Stale bridge, or a stale 0.3 owner: take it over with the 0.3 protocol (tombstone, then `mkdir` arbitrates).
   - Live 0.3 owner: refuse.
   - A GPU lease on GPU 0 bridges both `gpu` and `vram`, because 0.3 locks both.
   - On refusal, the bridges this admission created are removed inside the guard, token-checked, so the step stays all
     or none.
8. **Commit (F3, F4)**: write `lease.json` into `v2/tmp/<unique>/`, check elapsed `< GUARD_MAX_MS`, and rename the
   directory to the fresh `v2/leases/<unique>`. A fresh name never nests. Then read `v2/guard/owner.json`. If the token
   is not ours (a missing or unreadable record counts as not ours), rename the lease away and refuse 'busy': the command
   has not run. Then re-read each bridge of this lease (N4): re-make an absent one by `mkdir`; if one is anything but a
   v2 bridge, withdraw and refuse.
9. Release the guard (token-checked).

**Spawn count (F6)**, Windows *(est.)*:

- Steady state: 6 (guard take: `mkdir`, `move`; tmp `mkdir` and commit rename; guard release: rename, `rmdir`).
- Extra per lease reclaim: +2. Guard takeover: +2. New bridge: +2, usually outside the guard. Renewed aging bridge: +3.
  Adopted bridge: +1, outside the guard.
- With three new bridges: 12-14 spawns at 30-150 ms each under load, so 0.4-2 s. A13 measures this with bridges on and
  two builds running.

**Heartbeat** every 30 s, on the session's `serial` chain, so it cannot undo a conversion:

- Each lease: rename a fresh `lease.json` into its existing directory. The rename fails if the lease was reclaimed, so a
  heartbeat never resurrects it. The holder is told it **lost** the lease, as `holds.ts` reports 'lost' today.
- Each bridge `r` on which this session holds a lease (N3): read the record. Refresh it, keeping its token, only if it is
  a v2 bridge less than 60 s old, then read the token back. Otherwise write nothing. If the record is a 0.3 owner, the
  session's leases on `r` are reported lost, and their jobs overlap as in the README's "races that remain".
- An **aging** bridge (60 s or older but still under `STALE_MS` = 120 s, and still a v2 bridge with the token this
  session last saw) is renewed by the holder's own heartbeat: it takes the guard, re-checks the bridge's token and age,
  renames the bridge to a unique tombstone, `mkdir`s a fresh one with a new token, and releases the guard. A bridge
  therefore never goes stale under a running v2 job just because no admission happened. If the guard cannot be had in
  this heartbeat, the holder retries at the next one; at the 15 s heartbeat, two misses still leave 30 s before 0.3
  judges the bridge stale. A bridge already at or past `STALE_MS` is never renamed by v2: from then on 0.3 may take it
  over between a token check and a rename, so v2 follows the 0.3 protocol for it (treats it as stale, reports the lease
  on `r` as lost, and re-admits through the guard), never tombstoning a lock 0.3 may now own.

**Release**: rename the lease directory away; no guard is needed, because this only frees capacity. Then, best effort,
take the guard to update profiles and remove bridges (N4):

- A bridge is removed **only inside the guard**, and only when this tenure's listing shows no active v2 lease on `r`.
- The guard token is re-read immediately before each removal, and the bridge's own token is checked.
- Every tenure that lists the leases in full (release, shrink, `break`, and each admission's serial step) sweeps every
  bridge in `locks/` that no active lease needs (0.4.2), so the bridges of a lease that expired or whose owner went
  away go too, not only those of the lease being released; an admission keeps the bridges it is about to make.
- If the guard cannot be had, the bridge stays, to be swept by the next tenure or to go stale for 0.3 sessions.

**`/hwlock break`** in lease mode renames the chosen leases away without the guard. Bridges follow the release rule.

**Same owner**: each command takes its own lease, so one session's two background builds count twice. The exception is
a command covered by a pinned `tool` lease of the owner (or a shared main-loop lease) that names every resource it needs.
A command that can never fit beside its owner's own tool leases, not even at the full capacity with every other lease gone, is refused at once and not
queued (`ownShareOf`): it would wait for its own owner. It is told to release and to run again. Where the owner's leases only
add to what others hold, to the reserve of an active owner or to the measured load, it is queued and told of them as well:
the advice names the resources to release. Such a release (`resources` with one the owner keeps a lease on) leaves its queue
entry in place; a release without names, or of resources it holds no lease on, takes it out of the line.

**Reservation conversion (F8)**:

- The poll's read-only fit check skips leases past `STALE_MS` and tmp directories. When the check passes, the poll takes
  the guard and commits a `reservation` lease (`reservedUntil = now + STALE_MS`).
- A command or acquire of that owner converts the reservation **on the session's `serial` chain**, only when its demand
  is ≤ the reserved amounts on every resource. It rewrites the record to its kind and demand, which frees the remainder.
- A second concurrent command finds no reservation and is admitted normally.
  The demand is sized as in the admission, learned profiles included, and the record keeps the priors to learn from.
- A larger demand is admitted under the guard, with the reservation's amounts counted as free to it and removed in the
  same critical section. The owner is judged at the time it had registered at before the reservation: who queued after that
  is behind it.
- Refused all the same, the owner goes back in line with that time, and then the reservation is given back, so that an entry
  and a reservation for the same never stand side by side. It stays only when the request leaves out one of its resources
  (it was made for something else).
- A build that was held to a job count when it was queued keeps that count at its next try, also once the owner of the PC
  has left: its entry and its reservation are sized for it. A `wait` or an acquire for the same cores keeps the count.

**Queue**: waiter files gain `amounts`. A waiter without them (0.3) counts as exclusive. Small jobs backfill until a
waiter ages; then its demand is claimed (A12).

**Deadlock**: one lease per set, granted in one decision; one global lock (the guard); the narrowed exemption above.

## 8. Adjusting the command, migration, interfaces

**adjustJobs** (default `off`, user decision). The permission prompt sees rewritten commands, so a rewrite can break an
allow rule such as `Bash(cargo build:*)`. When it is on and no job count is given, the hook rewrites in a named function:

- Bash: `export CARGO_BUILD_JOBS=K; ` for cargo, `-jK` for make/ninja, `--parallel K` for cmake.
- PowerShell: `$env:CARGO_BUILD_JOBS='K'; ` for cargo, and the same flags for the others.

It never rewrites with unbalanced quotes or several build commands. When it is off, refusals suggest a fitting `-j K`.

**Migration** (expand, migrate, contract):

- *Expand (0.4.0)*: `v2/` plus bridges. `lockModel` (`leases`|`mutex`) keeps the 0.3 path, and a mutex-mode session is
  a 0.3 client, so mixed modes are safe.
- *Migrate*: the default flips to `leases` in S11, after A13 has been measured.
- *Contract* (0.5.0 or later, with root's approval): drop bridges, the reading of 0.3 locks, and mutex mode.

**Rollback**: per session, set `lockModel: mutex`. To downgrade to 0.3.4: 0.3 ignores `v2/`, treats bridges as live
locks (stale 2 min after the last 0.4 heartbeat), and reads waiter files with extra fields. While both versions run, 0.4
sessions keep bridges, so exclusion holds in both directions. `v2/` (profiles included) may be deleted once no 0.4 session
runs. After the contract step there is no rollback.

| Surface | Change | Class |
| - | - | - |
| Tool input | adds `amounts` (id → number or `"all"`) and `exclusive` (boolean) | compatible |
| Tool names-only acquire | exclusive → default share (user decision) | **breaking behaviour**: version boundary 0.4.0, changelog, tool description; `exclusive: true` restores it |
| Tool answers | acquire adds `granted`, `capacity`, `fitsWith`, `overrun`; status adds `capacity`, `used`, `unit`, `holders[]` (with amount), `measured` | compatible; status `holder` (largest holder) deprecating, removed at 1.0 |
| `/hwlock` | status shows `used/capacity` and the live load; adds `profiles [reset]` | compatible |
| Pane types | `PaneRow` adds `holders`, `used`, `capacity`, `unit`, `live`; `holder` removed in-mod | internal (only `pane.tsx` and its tests) |
| userConfig | adds `capacity`, `defaultShares`, `adjustJobs`, `lockModel`, `diskMaxUtil` (95), `gpuMaxUtil` (100), `learn` | compatible |
| `minFreeRamPercent`, `minFreeVramMiB` | advisory → enforced margins in lease mode | behaviour change, documented |
| `resourcePatterns` | adds an optional `demand` per rule | compatible |
| Lock folder | adds `v2/`; bridge locks in 0.3 format; waiter `amounts` | compatible (expand) |

**Contract tests**: (1) a names-only acquire takes the default share, and `exclusive: true` matches 0.3;
(2) `amounts` validation (unknown ids, values ≤ 0, values over capacity); (3) status carries `holder` and `holders`;
(4) the bridge record passes 0.3 `parseOwner`, and 0.3 `tryAcquire` is refused by it; (5) a live 0.3 lock, or the 0.1
legacy lock, refuses admission; (6) a 0.3 waiter counts as exclusive; (7) the tool `inputSchema` snapshot changes only
additively.

## 9. Implementation slices (dependency order)

Each slice lands green with `claude plugin test .`, measured against the runner's own count at base. Root states 215;
the critic counted about 206 `test(` calls by grep, so slices compare against what the runner reports. Limits: files
under 400 lines, functions under 100. `$` is passed only to named `function` declarations; imports are relative and
`claude-code` only.

| Slice | Content | Proves it |
| - | - | - |
| S1 Splits and priors (pure) | Split `logic.ts` → `records.ts` (owner, waiter, lease parsers) and `tool.ts` → `toolviews.ts` (answers, status views) first. New `demand.ts` (priors table, `jobsOf` with the edge cases above, default shares, `amounts` validation) and `capacity.ts` (cores, RAM, VRAM, GPU count, `capacity` option). `rules.classify` returns a demand. No behaviour change | the existing suite unchanged; unit tests for `jobsOf`, priors, shares, overrides, and the fallback to 1 |
| S2 Guard and ledger | `ledgerguard.ts` (F5), `leasefs.ts` (tmp build, rename commit, post-commit token check, reclaim, heartbeat, lost lease, sweep of `v2/tmp`), `ledger.ts` (pure: sums, fit, elastic, both clauses of section 2a, `outside`/`realized`). Prerequisite harness work: a directory renamed onto an existing one nests; a read can fail once during a replace | the property test (A3); a crash after the tmp `mkdir` blocks for at most 10 s plus a takeover (F3, A8); a successor guard forces withdrawal (F4); no guard put-back, and the sleep rule across two attempts (F5); a failed read during a replace does not reclaim (N5); reclaim at 2 min. **Manual**: A13 without bridges |
| S3 Bridges and legacy | `bridge.ts`: create-only, young adoption, aging renewal, post-commit re-verify, roll back, token-checked heartbeat, heartbeat renewal of aging bridges under the guard, removal only in the guard; the `legacyHolder` check | contract tests 4-5; a running v2 job with no admissions keeps its bridge live past 120 s; interleavings against 0.3 `tryAcquire`: adoption racing a takeover, and a heartbeat finding a 0.3 owner (N3); a late releaser cannot remove a successor's bridge (N4); rollback of a partial set; downgrade (F9, A11). **Manual**: A13 with bridges and two builds |
| S4 Admission wiring | `acquire-set` dispatches on `lockModel`; the hook passes demand; tool `amounts`, `exclusive`, default share; ledger gates for all resources with priors; the live clause for RAM/VRAM with full grants, `outside`, and the freshness rule (F1, F2, N1, N2) | A1, A2, A9; A4 by tests 2-4 of section 2a (late growth, back-to-back, freshness); the old suite passes under `mutex` |
| S5 Weighted queue | waiter amounts; weighted `servable`/`nextInLine`; aged claims with the narrowed exemption (F7); reservation commit and conversion on the serial chain (F8) | A12, including the streaming-background-builds variant; two concurrent commands converting one reservation; contract test 6 |
| S6 Sampler and live utilization gates | `sampler.ts`: Windows raw perf, `/proc/diskstats`, `nvidia-smi` per GPU; `samples.json`; baseline; disk and GPU-compute live gates; NVMe peak. **Manual**: counter formulas on Windows | delta math from fixture raw readings; the baseline raise rule; an absent probe gives ledger-only with a status note; a disk near the ceiling queues (A5); GPU compute gate (A6) |
| S7 Attribution and profiles (disk, GPU compute) | `profiles.ts`: solo and raise-only attribution, p90 per run, EWMA factor, bounded store under the guard, `/hwlock profiles` | three solo runs move the estimate (A7); shared samples only raise; the 256-entry bound; a corrupt file; learning off |
| S8 Learning for cpu, ram, vram | the same attribution with admission-time baselines; floors 0.5 for memory | A7 for ram; the floor holds; elastic factor across `j` |
| S9 Status, pane, tool answers | `holders[]`, used/capacity/live, `granted`, `fitsWith`, overrun notes | `pane.test`; contract tests 1-3, 7 |
| S10 `adjustJobs` | the rewrite for cargo/make/ninja/cmake on Bash and PowerShell | rewrites only without a job count; never on compound or unbalanced commands; the grant equals K. **Manual**: allow rules |
| S11 Release prep | README (model, measurement, options, limits, upgrading), changelog, default `lockModel: leases`, `plugin.json` 0.4.0; a manual checklist (two cargo builds on one SSD, HDD copies, two GPU jobs, 0.3/0.4 side by side) | full suite plus the checklist |

Order: S1 → S2 → S3 → S4 → {S5, S6} → S7 → S8, with S9 after S5 and S10 after S4, then S11. S1-S3 change no behaviour;
S4-S10 sit behind `lockModel` (default `mutex`) until S11.

## 10. Open items and risks

- **Decided by the user**: the policy and the figures for default shares (cpu 1 core; ram and vram 25 %; gpu compute
  50 %; disk 25 %) and ceilings (disk 95 %, gpu compute 100 %), all configurable. Nothing is open for the user.
- **Risks** *(est.)*:
  - Priors, the HDD seek penalty and NVMe peaks are unmeasured, and NVMe random I/O is under-measured.
  - Learning is slow when jobs rarely run solo; shared samples can only raise estimates.
  - A memory baseline falls back after a spike within a few samples, but never under the outside use last measured
    with no lease (its floor), so a lasting outside drop during leases keeps admissions conservative until an interval
    with no lease (`/hwlock profiles reset baseline` clears both).
  - A tool holder can grow past its share after others are admitted.
  - Windows sampling costs about 1 s of PowerShell per 8 s while leases or waiters exist.
  - The macOS probes are untested.
  - A holder that freezes between commit and recheck withdraws at the recheck, before its command runs.
  - The live memory clause uses an *estimate* of outside use (section 2a), so outside growth during a lease can let a
    later grant overcommit. Mitigations: the margin; the fresh-reading requirement; re-evaluation at every admission; the
    learned per-workload peaks, which keep grants near real use so that `used − Σ grants` reveals outside growth sooner;
    and a status warning when measured used memory exceeds the ledger's expectation (`baseline + Σ grants`).
- **Critique wanted**: the `realized`/`baseline` estimate, the 60 s young-bridge bound against 0.3 heartbeat timing, and
  the guard sleep rule.

## 11. Implementation notes (0.4.0)

Readings the implementation chose where the design left room:

- The lock-model dispatch sits in the shell guard and the tool (`guard.ts`, `tool.ts`), not in `acquire-set.ts`, which stays the mutex path.
- An exclusive request is judged by the ledger clause alone (nothing else may hold the resource); the live clause applies to shared grants.
- The outside baseline's EWMA uses α = 0.3, as the profiles do. A sample keeps only the values measured at its time.
- Freshness is judged twice: before the guard (sampling if needed) and again inside it at decision time. A reading older than `READING_GATE_MS` at the decision grants nothing; the admitter releases the guard, resamples outside it and tries again while the hook's budget allows, else queues.
- Ledger-only applies only where no probe can exist on this machine: RAM with neither PowerShell nor `/proc/meminfo`; a disk that is no detected physical disk, that an answered host query did not list (carried machine-wide as `listed` in `samples.json`), or on a system without `/proc/diskstats`. A GPU with a capacity was listed by nvidia-smi, so it always has a probe. A failed or slow sample means no fresh reading: the job queues ('waiting for a reading').
- Aging bridges are renamed and made afresh only while younger than `STALE_MS` − 30 s (`RENEW_MARGIN_MS`); closer to `STALE_MS` they are left alone, and once stale taken over with the 0.3 protocol (tombstone, examine, put back if live, then `mkdir`).
- A heartbeat never drops a running job's lease. An absent bridge is re-made under the guard, an aging one renewed, a late or stale one restored under the guard with the admission's create-only rules. If a 0.3 session holds the resource now, the lease stays counted, nothing of 0.3 is removed, and the overlap is told to the model and shown in `/hwlock status` (one of the races that remain).
- Bridges an admission made before the guard are removed inside the guard on every exit that grants nothing (refusal, an unreadable lease, a stale reading, a failure); only when the guard itself is not had do they stay, to be adopted or to go stale.
- `fio` and `diskspd` share a built-in rule with bulk copies; their class is refined to `disk benchmark` (the whole disk) by the command. A command matching several rules takes the larger amount per resource, and its class is the classes joined with `+`.
- Overrun notes are reliable for memory (measured from the admission-time reading); for cpu and disk the baseline absorbs use beyond the grants.
- The HDD seek penalty uses the learned read share of the classes involved; a class with none learned counts as not read-heavy.
- Tests drive the protocol through the hooks with other sessions as files: the engine rewrites `$` inside the mod's functions, so tests cannot call them directly with several contexts.

### 0.4.1: CPU in the live clause

CPU is a measured resource like the others. Busy cores come from the Windows `\Processor(_Total)\% Processor Time`
counter (`Win32_PerfFormattedData_PerfOS_Processor`, percent × logical cores; 0.4.2, replacing `Win32_Processor`
LoadPercentage, which read 38 % against the counter's 21 %) or
Linux `/proc/stat`: busy cores = Δ(non-idle jiffies, idle and iowait excluded) / Δ(total jiffies) × cores between
consecutive samples. The load average is never used: it lags by a minute, so a lease ending while another runs would
leave its load in `busy − Σ grants`, ratchet the baseline up and serialize overlapping builds. A first sample, before a
delta exists, is no fresh reading. The clause for cpu is
`max(0, outside − cpuMarginCores) + Σ grants + request ≤ cores × cpuMaxUtil / 100`, with `outside` estimated as for
a load (`max(busy − Σ grants, 0)` from the fresh reading, since 0.4.2). The margin is applied as a noise allowance on measured outside use rather
than as headroom added to the sum: added to the sum, it would refuse two `cargo build -j 8` on 16 idle cores (A1). The
fresh-reading rule applies, re-checked inside the guard. Ledger-only only where no CPU probe can exist: an OS without
one, or a POSIX system without `/proc/stat`. A failed sample (no answer, unparsable JSON, a null CPU load under load)
is never a missing probe and never marks one: cpu requests (and, on an unparsable answer, disk requests) queue until a
fresh reading. A job that demands no cpu never waits on CPU readings; an exclusive request skips the live clause.
Learned cpu profiles use the same busy-core readings.

### 0.5.0: a load asked for at its capacity is asked for whole

Live data: a waiter with `{"cpu": 24, "disk-3": 15, "ram": 8000}` on 24 cores, 69 minutes in line and asked for again 9 minutes before,
was passed by leases of 1 to 8 cores all that time. `claimsOf` reserves for an aged waiter only if it would fit with every lease
gone, and `fits` applies the live clause to a numeric amount: the use outside the leases was above `cpuMarginCores`, as on any
machine with a desktop, so 24 cores fitted nowhere, ever. The limits looked at first were not the cause: it was the first of the
line (`QUEUE_SCAN`), it had not lapsed, it kept `registeredAt` over its renewals, and its session held nothing.

`wholeLoads` (`plan.ts`) therefore turns such an amount of cpu, GPU compute or a disk in a tool call into `"all"`, where the request
is read. An exclusive request is judged by the ledger alone, so it claims once it is aged and is granted when the leases have
drained. The waiter's file then says `"all"`, which every 0.4 session already honours. The wait is bounded by `AGING_MS`, the longest
lease admitted before the claim, and one poll; until `AGING_MS` nothing is held back, and afterwards only what the drain leaves empty.

Not changed: the reservation test itself (a head that outside load refuses must not idle the machine); a command's demand (a build
sized to every core can run with a lower count, and a waiter nobody comes back for must not drain the machine); memory (what others
use of it is not shared by running slower). Still exempt from the claim: an owner that holds a tool lease on the resource (F7),
so one that always keeps such a lease can go on taking more.

### 0.5.0: claims and kept leases

A tool lease ends when its owner is done with its job. F7 waived an aged claim only on the resources the owner held, which left
this cycle: `holder` keeps `disk-0: 60` and asks for one core; `big` has claimed all cores and waits for the disk. A `wait` that is
repeated renews `askedAt`, so the claim never lapsed and neither went on. `waitsForAsker` (`queueclaims.ts`) now waives the **whole**
claim of an aged waiter that waits for a kept lease of the asker, or of the asker's main loop. Kept are tool leases and background
leases: both last until their owner releases them, mostly once its job is done. A command's lease ends by itself. "Waits for" is
judged with only the kept leases and the waiter's own left, and with the claims that are made against it: a waiter waits,
on each resource it then lacks, for the owners of the kept leases there and for those claimants, and they in turn, when in line, for others.

- *One line for all*: each waiter is judged on its own resources (`lineOf`), and that answer counts for every asker and in the
  walk above. Before, it was judged beside the claims on the asker's resources only. A waiter held back by a claim on another
  resource then passed for one that can run now, and no waiver was looked for.
- *Judged as its own request is*: beside the claims that are really made against it, not those waived for it, nor (F7) an aged
  claim on what it keeps with a tool lease. Example: `y` waits for the graphics card of `x`, and both want the disk. The claim of
  `y` is waived for `x`, who lacks only the cores of running commands. Judged beside that claim `x` would reserve nothing, small jobs
  would take each core that comes free, and `x` and `y` would wait for ever.
- *Judged until it settles*: a claim can be waived for a waiter through others behind it in line, so the whole line is judged again
  until no answer changes, mostly twice. Answers can go round: a waiter that can run thanks to a waiver holds nobody back, and
  then the claim no longer seems to wait for it. After `WAIVED_STAY_AFTER` rounds a waived claim stays waived, so this ends.
- *Only real claims count*: a waiter that claims nothing (outside load refuses it, say) refuses nobody, and neither does a claim
  that is waived for the waiter it would hold back. Counted, they would make a waiter that lacks only the room of a command look as if
  it waited for the asker, who could then pass it for as long as they stay in line.
- *Background leases* count only when taken before the waiter could claim: until `AGING_MS` after it came in line. Its claim holds
  off later ones in its way. If those counted, a session that streams background jobs could pass the waiter for ever (A12).
- *No cycle*: claims only hold back owners later in line, so a cycle of waits with a claim in it also passes through a kept
  lease. Of its claims, the one that refuses the owner last in line is judged with all the others counted. Its waiter is
  then found to wait for that owner, and the claim is waived.
- *No starvation*: the waiver holds only while the waiter cannot run anyway. A kept lease that is not in its way waives nothing,
  and once the lease is released its owner is held back like everybody else.
- Not covered: two owners that each keep a lease and wait for the other's, or a waiter for a lease that is never released. No claim
  is part of that, but the claim of such a waiter goes on holding others back meanwhile.
- Not covered: a background lease taken in a waiter's way after it could claim, possible while the claim was waived, had lapsed or
  was not made because of outside load. If its owner then needs what the waiter claims, both wait until it releases that lease.

### 0.5.1: the owner at the PC

`v2/samples.json` has a new field `inputAt`: when mouse or keyboard were last used (epoch ms), 0 where the system does not
say. Every version ignores fields it does not know; a version before 0.5.1 drops it when it writes the file. A session
then uses the value it read last, and measures again at most once a minute when it asks for cores or RAM.

While `now − inputAt` is under `ownerActiveMinutes`, `capacitiesFor` gives the cpu a capacity of cores − reserve, and
keeps the full one beside it (`full`). Only a count the lock itself sets is cut to the first: a build whose
command is rewritten before its admission, and `adjustJobs`. Every other request, claim and waiter, a tool call's too, keeps
the count it names or its command runs with, up to `full`, so a lease never understates its job. The ledger clause admits up to
`max(capacity, min(request, full))`: a request over the capacity needs a machine with no other grant, and is servable. The
live clause keeps the machine's full core count: the owner's own programs use the reserve first, and for a request over
the capacity their use up to the reserve counts as none. RAM keeps its capacity; its margin
in the live clause becomes `max(margin, min(reserve, total − outside − request))`, so the reserve holds beside other
grants and gives way to a request that could not run beside it with nothing else granted (an elastic build gets that only
at its smallest count). An admission whose new reading says that the owner came or went starts again with the other
capacities. Leases are never changed.

- *With 0.5.0's claims*: the line, its claims and their waivers are judged as before, with the lowered capacity in place of the
  full one. A waiter that fits beside its owner's own leases only without the reserve claims nothing while the owner is active;
  it keeps its place and claims again once the owner has left.
- *A load asked for whole* (`"all"`, or its full capacity): judged against the full capacity in the request, so 20 of 24 cores
  stay an amount while 20 are left. The lease records every core, exclusively.
- *A place in line is lost to nothing that passes*: `ownShareOf` answers `blocks` (refused, not queued) only when the request
  cannot fit beside its owner's own tool leases on the ledger at the full capacity, without the reserve and without the
  owner's switch. Readings do not count, and an own share of a solid-state disk counts as the floor an idle one falls to. In
  every other case the entry stays with its `registeredAt`. An entry is removed with `blocks` only when it asks for at least
  as much as the blocked command.

### After 0.4.11: claims that end, NVMe shares after 20 seconds

- *Own session*: the reservation test keeps, for a waiting main loop, every lease of its session, not only its own: it cannot
  count on waiting out its own subagent. `ownedBy` itself is unchanged: such a lease is not the main loop's. A waiting subagent is still judged with
  its own leases and its main loop's shared ones, and also with what its main loop took with the tool, shared or not: the main loop often
  keeps that while it waits for the subagent. Its siblings' leases and its main loop's command leases end without it.
- *Lapse*: `askedAt` in a waiter's file is when its owner last asked. After `CLAIM_LAPSE_MS` (30 minutes) an aged waiter that
  cannot run now claims nothing. One that can run keeps its claim, because its own session reserves it at the next poll (15 s).
  `registeredAt` is untouched, so asking again restores place and claim. `lapseTold` in the file says that the owner was told, so a
  reload neither repeats the notice nor loses one that the owner's switch held back.
- *NVMe*: `NVME_IDLE_AFTER_MS`. 0.4.10 and 0.4.11 count such leases in full for 5 minutes, so their waiters would be passed by
  jobs admitted sooner; a disk claimed for one of them (`idleShares` without `askedAt`) keeps that rule (`slowOn`).
- *Mixed versions*: an older session ignores `askedAt` and keeps honouring a lapsed claim; it counts more than a newer one, never less.

### 0.4.10: idle disk shares

Live data: six leases held 89 of 95 load units of an NVMe disk for up to 50 minutes, the sample said 0, and more than
twelve owners waited. The reading was checked against the Windows counters `% Idle Time` and `Disk Bytes/sec` over 8 s
phases: idle 0.0 % against 0.0 %, 4 MiB writes 2.8 % busy and 89.3 MB/s against the same, 4 KiB synced writes 78.8 % and
8.2 MB/s against the same. So the counters are right and 0 was true. But an NVMe disk's load is its throughput share, and
the third phase reads as 0.4 units there: a small load is no proof of an idle disk. The rule therefore uses the larger of
both shares; the live clause keeps the throughput share.

`diskuse.ts` maps the active leases to what an admission counts, and the ledger, the claims, the reservation check and
the poll's pre-check all work on that. The lease records are never changed. For the leases on one solid-state disk that are
older than `IDLE_AFTER_MS` (5 min, from the later of `acquiredAt` and `used.json`), of kind command, background or tool, and not the whole disk:
`Σ counted = min(Σ grants, max(Σ min(grant, 5), max(busiest span, reading) + 10))`, spread over them in proportion to their
grants above the floor. The counters cannot say whose use it is, so young leases' and outside use is charged to the old
ones as well; that errs on the strict side.

The evidence (`diskUse` in `v2/samples.json`) is a list of spans between readings of cumulative counters. A lost write (two
sessions sampling at once, last writer wins), a failed probe or a version that drops the field therefore gives a longer
span, not a hole. A span over 30 s, a counter that ran back, or a disk clock out of step with ours starts the list
again. It must reach back 3 minutes and end within the 10 s of the freshness rule.

Safety: decisions stay serial under the guard, which lists the leases anew, and a lease just committed is young and counts
in full, so two sessions cannot both take the last room. An exclusive request still needs the disk empty (a counted share is
never 0). At most 19 old leases stand on one disk. Residual risk: old leases that all start using the disk at
once overload it until some end. Alternatives rejected: shrinking the lease records (takes away what a holder was granted
and breaks older readers), a decay by age alone (no evidence), attributing use per process (no such counter without a
driver or administrator rights).

A lease and its job do not always start together: a build may start in a tool lease that has stood idle for long. So a
command that needs a disk and joins such a lease writes `used.json` into the lease's directory before it runs, and the age
counts from there. It is a file of its own because the published lease schema is closed: a new field would need a new
record version, which older sessions could not read at all. A note that exists but cannot be read counts as new. The
command waits for the note at most 1.5 s and is never refused for it: the lease is already its own, a slower note is
finished in the background, and until then the measured load holds the share. A reservation that a
command converts gets the time of the conversion as its `acquiredAt`.

Two records of the evidence are joined, not chosen between: the one that reaches back further is moved on by the later
one's counters (at most 30 s apart, the counters sound), and a burst the later one saw meanwhile is kept. Otherwise the
first, empty record of each session that starts would switch the rule off for everybody for 3 minutes.

Older sessions (0.4.0 to 0.4.9) judge by the full grants alone. Admitting others into idle shares keeps that sum high, so
an older waiter, even an aged one at the head, was passed without limit (simulated: 72 jobs in four hours, never served;
before, served after 8 minutes). `judgeLedger` therefore first works out the claims by the full grants; each disk on which
a waiter without the `idleShares` mark has a claim there counts in full for everybody behind it. That is the old rule for
exactly those askers. The wait is bounded by the jobs admitted before the claim began. A waiter that has none yet (under
5 minutes in line and not fitting) may be passed, also as before.

### 0.4.3: RAM leases sized at the peak

A `cargo test -j 8` link wave peaked at about 21 GB against a 14.7 GB RAM lease: the lease came from a profile learned
from the p90 of each run, which skips link-phase peaks lasting seconds, and attribution ran only at the 30 s heartbeat,
so most samples were never seen. Running out of RAM is what leases exist to prevent, so ram runs now learn their peak
sample (with the same 1.2 headroom and 0.5 floor), holders attribute the newest machine sample every 8 s, and ram
entries learned from the p90 are dropped. Taking the max makes one misattributed sample decisive, so an interval whose
leases are no longer all active is now skipped. A spike shorter than the 8 s sampling period can still be missed; the live clause
counts any overshoot it does see as outside use and refuses new jobs while it lasts.

### 0.4.2: waiter starvation

Live data showed waiters refused for minutes to hours while capacity was free. A cargo lease granted 6 cores ran its
default `-j` on all 24, so its overuse was booked as outside use: the cpu baseline rose to 15 busy cores and, decaying
only over intervals with no active lease, stayed there while any cpu lease ran (15 + 6 granted + 6 asked > 24, with 5 to
9 cores busy). The fix (section 2a): loads take outside use from the fresh reading alone; the baseline always decays,
memory never under its idle floor (the A4 late-growth case still refuses); every guard tenure that lists the leases
sweeps orphaned bridges (section 7, release); the Windows CPU reading is the `% Processor Time` counter.

Fix round after review: a load subtracts only the grants of leases its reading already saw (`sampled`, from the
sample's `leaseIds`); the memory floor is capped at the measured use every sample; where a parsed Windows sample has no
`% Processor Time` value (the counter missing or broken on that machine), Win32_Processor LoadPercentage is used, and
only both missing, or an unparsable answer, is a failed sample.

