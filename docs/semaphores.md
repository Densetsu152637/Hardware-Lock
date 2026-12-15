# Weighted, measured leases for Hardware Lock: decision record and implementation handoff

Status: proposed, revision 2 (design only; nothing here is implemented). It folds in the user's decisions on revision 1's
open questions and the critic findings F1-F9 (task sem/gate-plan-r1). Base: `main` 0adeb96, version 0.3.4. Target: 0.4.0.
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
| A4 | Measured resources (ram, vram, disk, gpu compute) are also gated live: `grant + pending ≤ liveFree − margin` (for utilizations, `live + pending + grant ≤ ceiling`), where `pending` is the sum of grants committed after the reading's timestamp minus a ramp window (section 3). Two back-to-back admissions against one reading cannot both pass on the same free figure. Without a reading the ledger alone decides, and the answer says so. |
| A5 | Disk: per physical disk, capacity is 100 load units with a `diskMaxUtil` ceiling. A job's load comes from its learned profile, or a conservative prior. Several jobs share a disk while their loads fit; a disk measured near its ceiling queues new disk-heavy jobs; one job measured at the ceiling holds the others out. |
| A6 | GPU: per GPU, VRAM (MiB) and compute (100 load units) are separate capacities; several GPU jobs run when both fit; an exclusive job takes both whole. |
| A7 | Learning: after 3 completed runs of a workload class with attributable samples, its estimate follows the measurement (bounded), on every session sharing the lock folder; with learning off, or before then, the priors apply. |
| A8 | A holder that stops heartbeating has its leases reclaimed after `STALE_MS` (2 min). A crash in the middle of an admission blocks nobody for longer than `GUARD_STALE_MS` (10 s). |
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
- **Hook**: `guard.guardShell` takes the set around `next(e)` within a 10 s budget (waiting at most 6 s).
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
3. **Unsettled grants.** The live bound subtracts every grant committed after the reading's timestamp, and every grant
   still inside its settle window (`RAMP_MS` after its commit), so memory or load granted but not yet visible is never
   granted twice.
4. **Short and crash-safe.**
   - Leases are built in a temp directory and committed by a unique rename.
   - The guard token is re-checked after commit.
   - Stale takeover is bounded at 10 s, with no put-back.
   - Slow probes (PowerShell, `nvidia-smi`, disk counters) never run inside the section. The background sampler or the
     admitter samples them first, and the section only checks the readings' age (≤ `READING_GATE_MS`).

**Invariant**, evaluated in one serial step per admission, for every resource `r` in the request:

- `Σ committed amounts[r] + grant[r] ≤ capacity[r]` (an exclusive lease counts as capacity).
- For measured `r`: `liveFree[r] − Σ unsettled grants[r] ≥ grant[r] + margin[r]`, or, for utilizations,
  `live[r] + Σ unsettled[r] + grant[r] ≤ ceiling[r]`, with a reading no older than `READING_GATE_MS`.

If any check fails, nothing is committed. If the post-commit token check fails, the lease is withdrawn before the command
runs, so the step either happened whole inside one guard tenure or not at all.

**How tests prove it** (S2, S4):

1. A harness property test runs N sessions with random demands, crashes, guard takeovers and interleavings. After every
   step it asserts the first clause over the lease directory.
2. A back-to-back test runs two sessions against one fixed reading and a settle window. The second admission is refused
   where the reading alone would pass it (F1).
3. A test puts a guard holder past `GUARD_STALE_MS` and lets a successor commit. The late holder must withdraw, and the
   ledger stays within capacity (F4).
4. A test proves that no probe is spawned while the guard is held: the harness records process runs in guard tenure,
   and only `mkdir`/`move`/`rmdir` may appear.

## 3. Capacity, demand and live gates

Amounts are integers in base units.

| Resource id | Unit | Capacity | Live gate |
| - | - | - | - |
| `cpu` | logical core | Windows `NumberOfLogicalProcessors` (summed), Linux `nproc`, macOS `sysctl -n hw.logicalcpu` | none (CPU load stays an advisory note) |
| `ram` | MiB | total − reserve; reserve = `max(2048, total × minFreeRamPercent/100)` | free RAM − margin |
| `vram`, `vram-<i>` | MiB | `nvidia-smi memory.total` of GPU i, minus `minFreeVramMiB` | that GPU's free VRAM − margin |
| `gpu`, `gpu-<i>` | load unit, 100 per GPU | 100 × `gpuMaxUtil`/100 (default 95) | `utilization.gpu` of GPU i |
| `disk-<id>` | load unit, 100 per disk | 100 × `diskMaxUtil`/100 (default 90) | the disk's measured load (section 4) |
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

| Rule class | cpu | ram MiB | disk load | gpu load / vram |
| - | - | - | - | - |
| cargo build/test | `j` | `1024 + 768·j` | 30 | |
| make, cmake --build, ninja | `j` | `512 + 512·j` | 30 | |
| dotnet, msbuild; gradle, maven | `j` | `1024 + 512·j`; 4096 | 30 | |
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
number, `-n auto`) mean all cores; cargo's `-j -N` means `cores − N`. Otherwise, with `adjustJobs` on, `j` is the largest
value in `[max(2, cores/4), cores]` that fits. Otherwise it is the tool's default (cargo, ninja, dotnet, msbuild, gradle:
all cores; make: 1). `cargo test` also runs test threads equal to cores, so its cpu demand is
`max(j, --test-threads or cores)`.

**Names-only tool acquire takes a default share**:

| Resource | Default share |
| - | - |
| cpu | `max(1, cores/4)` |
| ram, vram | 25 % of capacity |
| gpu compute, disk load | 50 |
| device | whole (capacity 1) |

`exclusive: true` takes all named resources whole. `amounts` gives exact figures. Under-reservation is guarded three ways:

1. The live gates of later admissions see what the holder really uses, so others are not admitted into memory it has
   taken.
2. The sampler compares attributable use against the share. On an overrun, the holder's next tool answer and the status
   note "measured X exceeds your share Y; acquire again with amounts or exclusive".
3. Tool leases are learned by their `hardware` label like any class.

The residual risk is a holder that grows after others were admitted. It is stated in the tool description and in the
README limits.

**Live gates (F1, F2)**: for each measured resource, the gate reads a sample at most 10 s old for the hook and the tool
(`READING_GATE_MS`; the 60 s cache stays for the advisory note). It computes, inside the guard,
`pending = Σ grants of leases with acquiredAt > reading.at − RAMP_MS` (`RAMP_MS` = 60 s, *est.*). These are jobs that may
not yet show in the reading. Memory passes when `grant + pending ≤ liveFree − margin`; a utilization passes when
`live + pending + grant ≤ ceiling`. The ledger gate (`Σ estimates + grant ≤ capacity`) applies as well. Readings are
taken outside the guard.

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
- A sample is taken every 15 s (the existing poll tick) while any v2 lease or waiter exists on the machine, by whichever
  session finds `v2/samples.json` older than 12 s. Collisions are harmless.
- `v2/samples.json` holds `{ at, raw, prev, derived: { disk, gpu, ram, cpuBusyCores }, baseline }`, written with tmp +
  `move /y` and no guard, last writer wins. The raw counters are machine-global, so any two readings with Δt ≥ 2 s give a
  valid delta.
- An admission whose sample is too old takes one raw reading and deltas it against the file's (≤ 120 s old). Failing
  that, the hook falls back to the ledger alone and says so; the tool and the poll may take a 1 s two-shot sample.
- `baseline` is an EWMA of each resource's load over intervals with no v2 lease on it: outside activity.

## 5. Learning profiles (all resources)

**Attribution** happens per sample interval `[prev.at, at]` and per resource (each disk, each GPU's compute and VRAM, ram,
cpu). The lease holder's own session does it at its 30 s heartbeat; it reads `samples.json` and the lease list, with no
spawns.

- **Solo interval**: exactly one live lease had demand on the resource for the whole interval, and no live 0.3 lock is on
  it. The lease records `measured − baseline` as a full sample. For memory, the baseline is the reading taken at its
  admission.
- **Shared interval**: if `measured − baseline > 1.1 × Σ estimates`, each participant records a **raise-only** sample
  `estimate × (measured − baseline) / Σ estimates`. Otherwise it records nothing. Shared intervals can raise estimates
  but never lower them.

**Update**: at release, a lease with at least 2 samples computes its run value, the p90 of its samples. It then updates
its profile entry **under the guard** (release takes the guard for bridges anyway; when the guard is unavailable the
update is dropped, not queued).

- Key: `class|resourceId`. `class` is the rule label, the user rule label, or the normalized tool `hardware` label.
- Stored value: a factor `f = run value / prior(j_run)` as an EWMA (α = 0.3) with count `n`, so elastic classes learn
  one factor across `j`.
- Estimate: `prior(j) × max(f × 1.2, floor)` once `n ≥ 3`, else the prior. The floor is 0.25 for cpu, disk and gpu
  compute, and 0.5 for ram and vram (an under-estimate there risks OOM). Capped at capacity.
- Exclusive classes are never learned down.

**Store**: `v2/profiles.json`, `{ v: 1, entries: { key: { f, n, at } } }`, at most 256 entries (the least recently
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

`lease.json`: `{ v: 2, leaseId, sessionId, agentId, agentName, hardware, reason, class, amounts, exclusive?, jobs?,
kind: command|background|tool|reservation, reservedUntil, shared, acquiredAt, expectedEndAt, heartbeatAt, token }`.

**Guard (F5)**: a new `ledgerguard.ts`, not `take.tryAcquire`.

- Take: `mkdir v2/guard`, then `placeOwner` with a fresh token and `at`, then read the token back.
- Stale when `at` (or the directory's mtime, if there is no record) is older than `GUARD_STALE_MS` = 10 s. After a
  suspend, the sleep guard is replaced for the guard by this rule: stale also once this process has seen the same token
  unchanged for 10 s of its own ticks.
- Takeover renames to a unique tombstone and deletes it, with **no put-back**. A live holder that loses its guard this way
  finds out at its post-commit check and withdraws (F4).
- Release uses `freeOwnLock` with the token check.

**Admission** (`admit(owner, demand)`, the lease-mode body of `acquireSetNow`):

1. Outside the guard: `legacyHolder` (a live 0.1 lock refuses everything, as today), the readings (≤ 10 s), the waiters,
   and the `locks/<r>` snapshots. Pre-create missing bridges (step 7) here, to shorten the critical section.
2. Take the guard, within the hook budget, else refuse 'busy' and queue. Everything up to the commit must finish within
   `GUARD_MAX_MS` = 5 s, else the holder aborts: it removes its tmp directory and refuses 'busy'.
3. List `v2/leases` and read each record (3 tries). Reclaim, by unique tombstone rename, any lease whose `heartbeatAt` is
   older than `STALE_MS`, and any lease directory with no record. The latter cannot be legitimate (F3): leases are
   committed whole by rename. A present but unparseable record refuses 'busy' only while younger than `STALE_MS`.
4. `used[r]` = Σ amounts (capacity if any lease is exclusive on `r`, or if a live **non-bridge** 0.3 lock holds
   `locks/<r>`).
5. `claimed[r]` = demands of servable waiters ahead of this owner, plus aged waiters. The aged-claim exemption applies
   only to `kind: tool` leases, and only on resources the owner already holds under one (F7); background leases get none.
6. Grant all or none. Fixed `n`, `'all'` (needs used = claimed = 0) or elastic (largest fitting `j`). It must pass the
   ledger gate and the live gates (section 3). A miss refuses the whole set, naming holders and, for elastic rules, a
   `-j K` that fits now.
7. **Bridges (F9)**: each `r` must have a bridge `locks/<r>` while v2 holds it. The bridge record is a 0.3 `Owner` with
   `sessionId: "hardware-lock-v2"`, `hardware: "shared leases (0.4)"`, and a reason listing the holders.
   - If `mkdir` succeeds, write the record.
   - If the directory exists with a bridge record, **adopt** it: place a refreshed record and read it back.
   - If it exists with a live 0.3 owner, refuse. If it exists with a stale 0.3 owner, take it over with the 0.3 protocol.
   - Inside the guard each bridge is re-verified by a read (no spawn) and re-made if it is gone. On refusal, the bridges
     this admission created are removed (token-checked), so the step stays all or none.
   - A GPU lease bridges both `gpu` and `vram` of GPU 0, because 0.3 locks both.
8. **Commit (F3, F4)**: write `lease.json` into `v2/tmp/<unique>/`, check elapsed `< GUARD_MAX_MS`, then rename the
   directory to the fresh `v2/leases/<unique>` (a fresh name, so it never nests). Then read `v2/guard/owner.json`. If the
   token is no longer ours, rename the lease away and refuse 'busy': the command has not run. This makes the commit
   linearizable against a successor's listing.
9. Release the guard (token-checked).

**Spawn count (F6)**, Windows *(est.)*:

| Step | Spawns |
| - | - |
| Guard take (`mkdir`, `move`) | 2 |
| tmp `mkdir`, commit rename | 2 |
| Guard release (rename, `rmdir`) | 2 |
| Lease reclaims | 0-2 |
| **Steady state** | **6-8** |
| Each bridge new to the machine (`mkdir`, `move`; pre-created outside the guard when possible) | +2 |

Adopted bridges cost one `move`, outside the guard. With three new bridges the total is 12-14 spawns at 30-150 ms each
under load, so 0.4-2 s. A13 measures this with bridges on and two builds running.

**Heartbeat** every 30 s:

- Each lease: rename a fresh `lease.json` into its existing directory. The rename fails if the lease was reclaimed, so a
  heartbeat never resurrects it. The holder is told it **lost** the lease, as `holds.ts` reports 'lost' today.
- Each bridge `r` on which this session holds a lease: one refreshed record. Records are identical apart from
  `heartbeatAt`, and every v2 holder of `r` writes them.

**Release**: rename the lease directory away (no guard; it only frees capacity). Then, best effort under the guard: update
profiles, and remove bridges of resources with no v2 lease left. A bridge left behind is adopted by the next admission,
or goes stale in 2 min for 0.3 sessions.

**`/hwlock break`** in lease mode renames the chosen leases away without the guard. Their bridges follow the release rule
above.

**Same owner**: each command takes its own lease, so one session's two background builds count twice. The exception is
a command covered by a pinned `tool` lease of the owner (or a shared main-loop lease) that names every resource it needs.

**Reservation conversion (F8)**:

- The poll's read-only fit check skips leases past `STALE_MS` and tmp directories. When the check passes, the poll takes
  the guard and commits a `reservation` lease (`reservedUntil = now + STALE_MS`).
- A command or acquire of that owner converts the reservation **on the session's `serial` chain**, only when its demand
  is ≤ the reserved amounts on every resource. It rewrites the record to its kind and demand, which frees the remainder.
- A second concurrent command finds no reservation and is admitted normally.
- A larger demand is admitted under the guard, with the reservation's amounts counted as free to it and removed in the
  same critical section.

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

**Rollback**:

- Per session: set `lockModel: mutex`.
- Downgrade to 0.3.4: 0.3 ignores `v2/`, treats bridges as live locks (stale 2 min after the last 0.4 heartbeat), and
  reads waiter files with extra fields. While both versions run, 0.4 sessions keep bridges, so exclusion holds in both
  directions.
- `v2/` (profiles included) may be deleted once no 0.4 session runs. It is never needed by 0.3.
- After the contract step there is no rollback.

| Surface | Change | Class |
| - | - | - |
| Tool input | adds `amounts` (id → number or `"all"`) and `exclusive` (boolean) | compatible |
| Tool names-only acquire | exclusive → default share (user decision) | **breaking behaviour**: version boundary 0.4.0, changelog, tool description; `exclusive: true` restores it |
| Tool answers | acquire adds `granted`, `capacity`, `fitsWith`, `overrun`; status adds `capacity`, `used`, `unit`, `holders[]` (with amount), `measured` | compatible; status `holder` (largest holder) deprecating, removed at 1.0 |
| `/hwlock` | status shows `used/capacity` and the live load; adds `profiles [reset]` | compatible |
| Pane types | `PaneRow` adds `holders`, `used`, `capacity`, `unit`, `live`; `holder` removed in-mod | internal (only `pane.tsx` and its tests) |
| userConfig | adds `capacity`, `adjustJobs`, `lockModel`, `diskMaxUtil`, `gpuMaxUtil`, `learn` | compatible |
| `minFreeRamPercent`, `minFreeVramMiB` | advisory → enforced margins in lease mode | behaviour change, documented |
| `resourcePatterns` | adds an optional `demand` per rule | compatible |
| Lock folder | adds `v2/`; bridge locks in 0.3 format; waiter `amounts` | compatible (expand) |

**Contract tests**:

1. Names-only acquire takes the default share; `exclusive: true` matches 0.3.
2. `amounts` validation: unknown ids, values ≤ 0, values over capacity.
3. Status carries `holder` and `holders`.
4. The bridge record passes 0.3 `parseOwner`, and 0.3 `tryAcquire` (in mutex mode) is refused by it.
5. A live 0.3 lock, or the 0.1 legacy lock, refuses admission.
6. A 0.3 waiter counts as exclusive.
7. The tool `inputSchema` snapshot changes only additively.

## 9. Implementation slices (dependency order)

Each slice lands green with `claude plugin test .`, measured against the runner's own count at base. Root states 215;
the critic counted about 206 `test(` calls by grep, so slices compare against what the runner reports. Limits: files
under 400 lines, functions under 100. `$` is passed only to named `function` declarations; imports are relative and
`claude-code` only.

| Slice | Content | Proves it |
| - | - | - |
| S1 Splits and priors (pure) | Split `logic.ts` → `records.ts` (owner, waiter, lease parsers) and `tool.ts` → `toolviews.ts` (answers, status views) first. New `demand.ts` (priors table, `jobsOf` with the edge cases above, default shares, `amounts` validation) and `capacity.ts` (cores, RAM, VRAM, GPU count, `capacity` option). `rules.classify` returns a demand. No behaviour change | the existing suite unchanged; unit tests for `jobsOf`, priors, shares, overrides, and the fallback to 1 |
| S2 Guard and ledger | `ledgerguard.ts` (F5), `leasefs.ts` (tmp build, rename commit, post-commit token check, reclaim, heartbeat, lost lease, sweep of `v2/tmp`), `ledger.ts` (pure sums, fit, elastic, pending/live gates). Harness: a directory renamed onto an existing one nests | interleavings never exceed capacity (A3); a crash after the tmp `mkdir` blocks nobody (F3); a successor guard forces withdrawal (F4); no guard put-back (F5); reclaim at 2 min (A8). **Manual**: A13 without bridges |
| S3 Bridges and legacy | `bridge.ts`: create, adopt, re-verify, roll back, heartbeat, remove; the `legacyHolder` check | contract tests 4-5; adoption of a leftover bridge; rollback of a partial set; downgrade (F9, A11). **Manual**: A13 with bridges and two builds |
| S4 Admission wiring | `acquire-set` dispatches on `lockModel`; the hook passes demand; tool `amounts`, `exclusive`, default share; ledger gates for all resources with priors; live RAM/VRAM gates with `pending` and a 10 s reading (F1, F2) | A1, A2, A4 (back-to-back test), A9; the old suite passes under `mutex` |
| S5 Weighted queue | waiter amounts; weighted `servable`/`nextInLine`; aged claims with the narrowed exemption (F7); reservation commit and conversion on the serial chain (F8) | A12, including the streaming-background-builds variant; two concurrent commands converting one reservation; contract test 6 |
| S6 Sampler and live utilization gates | `sampler.ts`: Windows raw perf, `/proc/diskstats`, `nvidia-smi` per GPU; `samples.json`; baseline; disk and GPU-compute live gates; NVMe peak. **Manual**: counter formulas on Windows | delta math from fixture raw readings; an old or missing sample falls back to the ledger; a disk near the ceiling queues (A5); GPU compute gate (A6) |
| S7 Attribution and profiles (disk, GPU compute) | `profiles.ts`: solo and raise-only attribution, p90 per run, EWMA factor, bounded store under the guard, `/hwlock profiles` | three solo runs move the estimate (A7); shared samples only raise; the 256-entry bound; a corrupt file; learning off |
| S8 Learning for cpu, ram, vram | the same attribution with admission-time baselines; floors 0.5 for memory | A7 for ram; the floor holds; elastic factor across `j` |
| S9 Status, pane, tool answers | `holders[]`, used/capacity/live, `granted`, `fitsWith`, overrun notes | `pane.test`; contract tests 1-3, 7 |
| S10 `adjustJobs` | the rewrite for cargo/make/ninja/cmake on Bash and PowerShell | rewrites only without a job count; never on compound or unbalanced commands; the grant equals K. **Manual**: allow rules |
| S11 Release prep | README (model, measurement, options, limits, upgrading), changelog, default `lockModel: leases`, `plugin.json` 0.4.0; a manual checklist (two cargo builds on one SSD, HDD copies, two GPU jobs, 0.3/0.4 side by side) | full suite plus the checklist |

Order: S1 → S2 → S3 → S4 → {S5, S6} → S7 → S8, with S9 after S5 and S10 after S4, then S11. S1-S3 change no behaviour;
S4-S10 sit behind `lockModel` (default `mutex`) until S11.

## 10. Open items and risks

- **Needs the user**: the default shares (cpu cores/4; ram and vram 25 %; gpu compute and disk 50) and the ceilings
  (`diskMaxUtil` 90, `gpuMaxUtil` 95). These are proposals.
- **Risks**: priors, `RAMP_MS`, the HDD seek penalty and NVMe peaks are unmeasured *(est.)*. NVMe random I/O is
  under-measured. Learning is slow when jobs rarely run solo, which shared samples offset only by raising. A tool holder
  can grow past its share after others are admitted. Windows sampling costs about 1 s of PowerShell per 15 s while leases
  exist. The macOS probes are untested. The F4 check narrows, but does not remove, a holder that freezes between commit
  and recheck while its successor lists; such a holder withdraws at the recheck, before its command runs.
- **Critique wanted**: the guard sleep rule, adoption versus a racing 0.3 takeover of a stale bridge, the attribution
  thresholds, and conversion under the serial chain.
