# Weighted leases (semaphores) for Hardware Lock: decision record and implementation handoff

Status: proposed (design only; nothing here is implemented). Base: `main` 0adeb96, version 0.3.4. Target: 0.4.0.
Figures marked *(est.)* are estimates that nobody has measured yet.

## 1. Problem, requirements, non-goals

Today every resource is a machine-wide **mutex**: a directory `locks/<id>` created with `mkdir`, an `owner.json` renamed in,
heartbeat 30 s, stale takeover after 2 min (`hooks/lockfs.ts`, `hooks/take.ts`, `logic.ts` `STALE_MS`). Two `cargo build`s
both need `cpu` + `disk-N` (`rules.ts` build rows), so they always take turns, even on a 16-core, 32 GiB SSD machine where both
fit. The load readings (`readings.ts`, `probes.ts`) are advisory and never refuse, so nothing prevents RAM or VRAM overflow
from jobs that are not locked against each other (a GPU job's `ram` and a build share no lock).

Goal: counting, hardware-aware admission. Many small jobs or one large job run, and admission never knowingly overflows RAM,
VRAM or a disk.

Non-goals: hard enforcement on processes the mod did not start (it stays cooperative); measuring per-process memory; a
daemon or any IPC other than the shared lock folder; scheduling across user accounts; NUMA or per-GPU placement.

Compatibility obligations: the `hardware_lock` tool with resource names only, `/hwlock` (status, pane, release, break) and the
pane keep working; 0.3.x and 0.4 sessions running side by side during an upgrade exclude each other correctly.

### Acceptance criteria (each backed by a test in section 8 unless marked manual)

| # | Criterion |
| - | - |
| A1 | Two `cargo build -j 8` commands on a 16-core / 32 GiB / SSD machine are both admitted; a third, which would exceed cpu or ram, is refused and queued. |
| A2 | An exclusive job (`cargo bench`, `hyperfine`, `fio`, or a tool acquire with names only) is admitted only when the resource is unused, and while it holds the resource every other demand on that resource is refused. |
| A3 | Admission never sets `used + grant > capacity` for any resource, also with two sessions racing on one ledger (harness interleavings). |
| A4 | RAM and VRAM: a demand is refused when `liveFree − margin < grant`, even if the budget fits; when no reading is available the budget alone decides and the answer says so. |
| A5 | Disk: per physical disk, defaults of 1 slot (HDD, network, unmapped, fallback `disk`), 4 slots (SSD) and 2 slots (unknown media) *(est.)*. On an HDD two builds take turns; on an SSD four builds share the disk. |
| A6 | A holder that stops heartbeating has its leases reclaimed after `STALE_MS` (2 min), and the capacity becomes admissible again. |
| A7 | `hardware_lock acquire` with `resources` only behaves as in 0.3.4 (exclusive, all or none, queues); `/hwlock status`, `release`, `break` and the pane work; the status answer still carries `holder`. |
| A8 | Cross-session correctness through the shared folder only (`mkdir`, file rename with `move /y` / `mv`, unique directory renames), on Windows and POSIX. No daemon. |
| A9 | A 0.3.x session and a 0.4 session never hold conflicting capacity at once, in either direction (tests plus manual check). |
| A10 | A large waiter is not starved by a stream of small jobs: after `AGING_MS` (5 min) its full demand is claimed and is served once current holders finish. |
| A11 | The ledger critical section takes under 1.5 s at p95 on Windows with 10 live leases (manual measurement in slice S2; a gate for S4). |

## 2. Current architecture (from source)

- **Lock**: `locks/<safeId>` directory (`mkdirArgv`, `cmd /c mkdir` on Windows). Owner record written to `<root>/owner-*.tmp`
  and renamed in with `moveArgv(..., overwrite=true)` (`move /y`); this rename fails when the directory is gone, so a write
  can never recreate a removed lock (`lockfs.placeOwner`). Stale locks are renamed to a unique `stale-*` tombstone, checked
  there, then deleted or put back (`take.takeOverStale`).
- **Sets**: `acquire-set.acquireSetNow` takes ids in sorted order, gives back on any refusal, and respects `nextInLine`
  (servable waiters first, plus `claimsByAge` after 5 min, with an exception for owners holding pinned holds).
- **Holds** (`state.Hold`): per owner and resource, `refs` counted per command, `pinned` (tool, background job, or
  reservation), `shared` (main loop covers subagents), `reservedUntil`.
- **Queue**: waiter files (`waiterfs.ts`, `logic.parseWaiter`, which tolerates extra fields), polled every 15 s
  (`waiting.ts`); the set is reserved for 2 min when it is free and the waiter is first.
- **Hook**: `guard.guardShell` classifies (`rules.classify`) and resolves disks (`probes.disksFor`), then takes the set
  around `next(e)` within a 10 s budget (it waits at most 6 s).
- **Readings**: Windows CIM (`ramFreeKb`, `ramTotalKb`, cpu load), Linux `/proc/meminfo` + `nproc`, `nvidia-smi`
  `memory.free` (minimum over GPUs). Cached 10 s, advisory only.
- **Disks**: `disks.ts` already records `media` (`HDD`, `SSD`, `SCM`, `network`, `unknown media`) per `disk-<id>`.
- **Engine** (vendor types `claude-code.d.ts`, `EngineEventOf['tool.call']` and `ToolCallInput`, read from the copy
  shipped with the-crew 2.1.14; this repo's types are laid in by the engine and not committed): a `tool.call` hook may
  return `next({ ...e, command })`. The rewrite is checked against Bash's schema, and `next(e)` "runs the hooks beneath,
  then core (the permission prompt, the tool itself)". **So the permission prompt sees the rewritten command.**

## 3. Capacity model

Amounts are stored as integers in base units. Displayed values are rounded.

| Resource | Unit | Detected capacity | Fallback when not detected |
| - | - | - | - |
| `cpu` | logical core | Windows `Win32_Processor.NumberOfLogicalProcessors` (summed; added to `READ_WINDOWS`), Linux `nproc`, macOS `sysctl -n hw.logicalcpu` | 1 (mutex) |
| `ram` | MiB | total physical minus reserve. Reserve = `max(2048, total × minFreeRamPercent/100)` | 1 unit, every demand 1 (mutex) |
| `vram` | MiB | `nvidia-smi --query-gpu=memory.total` of the smallest GPU, minus `minFreeVramMiB` | 1 unit (mutex) |
| `gpu` | GPU slot | number of GPUs `nvidia-smi` lists | 1 |
| `device` | slot | 1 | 1 |
| `disk-<id>` | I/O slot | by media: HDD 1, SSD/SCM 4, unknown media 2, `network`/`disk-net` 1, `disk-unmapped` 1, fallback `disk` 1 *(est.)* | 1 |

**Configuration**: a new `capacity` userConfig option takes a JSON object that overrides detection per id or media class,
for example `{"cpu": 12, "ram": 24576, "gpu": 1, "disk-2": 2, "media": {"hdd": 1, "ssd": 6}}`. Invalid entries are ignored,
with a toast, as `resourcePatterns` does today. An unknown capacity degrades that resource to the 0.3 mutex behaviour, so a
missing probe can never overcommit.

**Demand**: each rule in `rules.ts` gains an optional `demand` per resource:

- `n`: a fixed amount.
- `'all'`: exclusive. The grant equals capacity, the lease is flagged `exclusive`, and the resource counts as full even if
  capacity is later raised.
- `{ jobs: true }`: elastic. The amounts are a function of a parallelism `j` (see below).

Built-in defaults *(est.; tune once peak memory has been measured)*:

| Rule class | cpu | ram MiB | disk slots | other |
| - | - | - | - | - |
| cargo build/test | `j` | `1024 + 768·j` | 1 | |
| make, cmake --build, ninja | `j` (make without `-j`: 1) | `512 + 512·j` | 1 | |
| dotnet, msbuild | `j` | `1024 + 512·j` | 1 | |
| gradle, maven | `j` | 4096 | 1 | |
| go test ./... | `j` | `1024 + 256·j` | 1 | |
| npm/pnpm/yarn build or test | 2 | 2048 | 1 | |
| pytest (full suite) | 1 (`-n N`: N) | 1024 | 1 | |
| benchmarks, load generators | all | 1024 | | |
| stress, stress-ng | all | all | | |
| GPU jobs (train, torchrun, vllm, ...) | 2 | 4096 | | gpu 1, vram all |
| emulators, simulators | 4 | 4096 | | device 1 |
| flashing | | | | device 1 |
| bulk copy, archive, git clone, docker build | | | 2 (so HDD is exclusive) | |
| fio, diskspd, dd | | | all | |

**Parallelism `j`** comes from, in order: an explicit `-j N` / `--jobs N` / `-jN` / `CARGO_BUILD_JOBS=N` / `/m:N` /
`--max-workers=N` in the command; else, when `adjustJobs` is on and the tool supports a rewrite (section 6), the largest `j`
in `[minJobs, cores]` that fits, with `minJobs = max(2, cores/4)`; else the tool's real default (cargo, ninja, dotnet, msbuild
and gradle: all cores; make: 1). Elastic demand is only granted below the tool's default when the parallelism is
actually bounded, because an unbounded cargo run uses every core and RAM to match, and the RAM estimate would then be wrong.

`resourcePatterns` entries gain an optional `demand` (the same shape). A user rule with `resources` and no `demand` means
exclusive on those resources, which is the 0.3 meaning.

**Estimates and live readings**: the ledger (the sum of granted amounts) is primary. It counts jobs that have not yet
allocated their memory, which a live reading cannot see. The live reading is a second gate for `ram` and `vram` only: a grant
must satisfy `grant ≤ liveFree − margin`, which catches memory used by processes outside the ledger (browser, IDE, unlocked
jobs). `margin` is `minFreeRamPercent` of total RAM, or `minFreeVramMiB`. Both options become enforcing in lease mode; in
mutex mode they stay advisory. The reading is taken (cached 10 s) **before** the guard, so the critical section never waits
on PowerShell. The CPU load reading stays advisory: CPU oversubscription slows jobs but does not crash them.

## 4. Alternatives considered

| | A. Mutexes + N-slot counting | B. Weighted leases in a guarded ledger (**chosen**) | C. Admission by live load only (token bucket) |
| - | - | - | - |
| Mechanism | Each resource has `capacity` slot directories `locks/cpu/slot-k`; a demand of `n` takes `n` slots with the existing `tryAcquire`, all or none | One lease directory per job holds `lease.json` with amounts for its whole set; admission is read-sum-check-write inside a short machine-wide `mkdir` guard | Admit when live free RAM, VRAM and CPU leave room; no ledger |
| Correctness under races | Good (each slot is a mutex) | Good (single critical section; residual race only if a guard holder freezes for more than 10 s; see section 5) | **Fails A3**: two builds starting together both see free RAM before either allocates |
| Cost per admission on Windows | `n` × (mkdir + move) spawns: cpu 8 + ram 13 (1 GiB slots) + disk 1 ≈ 22 slots ≈ 2–4 s *(est.)*, near the 6 s hook wait; heartbeat rewrites 22 records per job | Guard mkdir + list + N reads + lease mkdir + move + guard remove ≈ 6 spawns ≈ 0.3–0.8 s *(est.)*; heartbeat 1 record per job | Low |
| Granularity | Coarse (RAM in GiB slots); a capacity change orphans or misses slots | Exact (MiB), and a capacity change is just a number | n/a |
| Large job / fairness | Taking all slots competes slot by slot (livelock-prone) | Exclusive = whole capacity in one decision; weighted aging claims | Nothing can be reserved; a large job starves |
| Disk | Works | Works | Disk activity is not measured: fails A5 |
| Migration | Close to the current code | New tree plus a bridge (section 5) | Trivial |

**Decision: B.** It is the only option that meets A3, A5 and A11 together. A is rejected for its per-admission and heartbeat
cost and its slot-by-slot livelock. C is rejected as the primary mechanism, but its idea is kept as the live RAM/VRAM
gate. A `size` shortcut in the tool (small/medium/large) was also rejected: its meaning differs per resource, and `amounts`
plus `'all'` covers it.

**Tradeoffs accepted**: one global guard serializes admissions machine-wide (they are short); demand estimates are
heuristic; the bridge doubles some writes during the upgrade window.

**Revisit if**: A11 fails (then consider A for cpu/disk only, or batching reads); more than about 50 live leases is common;
measured peak memory differs from the defaults by more than 2× (then add learned per-label estimates); the engine gains a
shared-memory or lock primitive.

## 5. On-disk format and protocol

Paths are relative to the lock root (`layoutOf`, unchanged). Everything new lives under `v2/`, so a future format takes `v3/`.

```
v2/guard/                      mkdir guard; owner.json renamed in (token, sessionId, at)
v2/leases/<ownerKey>-<ms>-<rand>/lease.json
v2/stale-*                     tombstones (swept as today)
locks/<id>/owner.json          0.3 locks, and bridge locks written by 0.4 (below)
waiters/*.json                 as today, plus optional "amounts"
```

`lease.json`: `{ v: 2, leaseId, sessionId, agentId, agentName, hardware, reason, amounts: { "cpu": 8, "ram": 7168, "disk-1": 1 },
exclusive: ["cpu"]?, jobs?: 8, kind: "command"|"tool"|"background"|"reservation", reservedUntil, shared, acquiredAt,
expectedEndAt, heartbeatAt, token }`.

**Admission** (`admit(owner, demand)`, which replaces the body of `acquireSetNow` in lease mode):

1. Outside the guard, read the readings (cache ≤ 10 s), the waiters, and the 0.3 `locks/<id>` snapshots.
2. Take the guard with the existing `tryAcquire` protocol on `v2/guard`, with its own stale bound `GUARD_STALE_MS = 10 s`. A
   guard holder must finish within `GUARD_MAX_MS = 5 s`: it checks the elapsed time before its final rename and aborts
   with 'busy' past that. If the guard is not obtained within the hook budget, the result is refused 'busy' and the owner
   queues, as today.
3. List `v2/leases`, read each `lease.json`, and retry an unreadable one up to 3 times. A lease directory older than
   `STALE_MS` with no readable record, or a lease with `heartbeatAt` older than `STALE_MS` (sleep guard `tick` applies),
   is reclaimed: renamed to a unique tombstone and deleted. Because this happens under the guard, the put-back case of
   0.3 cannot race an admission. An unreadable young lease makes admission fail closed ('busy'), as `WAITERS_UNREADABLE` does.
4. `used[r]` = sum of amounts, or capacity if any lease is exclusive on `r`, or if a live **non-bridge** 0.3 lock holds
   `locks/<r>` (a 0.3 holder counts as exclusive).
5. `claimed[r]` = the demands of waiters ahead of this owner that are servable now, plus those of aged waiters
   (`claimsByAge`, keeping the pinned-owner exception). Free = `capacity − used − claimed`.
6. Grant: fixed `n ≤ free`; `'all'` needs `used = claimed = 0`; elastic takes the largest `j ≥ minJobs` that fits every
   resource. `ram` and `vram` must also satisfy the live gate. Any miss refuses the whole set (all or none), naming
   holders and, for elastic rules, "fits now with `-j K`" when some K ≥ 1 fits.
7. Bridges (migration): for each `r` that had no v2 lease, `mkdir locks/<r>` and rename in a bridge owner record. If the
   `mkdir` fails because a 0.3 holder just took it, refuse.
8. `mkdir` the lease directory, write the record to a tmp file in `v2/`, check elapsed `< GUARD_MAX_MS`, rename it in, read
   the token back.
9. Remove the guard (rename to a tombstone, then delete).

**Atomicity**: only one writer is inside the guard, and admission and reclaim happen only there. Heartbeats and releases need
no guard. A heartbeat renames a new `lease.json` into an existing lease directory; that rename fails when the directory was
reclaimed, so a heartbeat can never resurrect a lease (the same property as `placeOwner`). Release renames the lease
directory away, which only frees capacity. It then takes the guard if it can (best effort, within budget) to remove bridges
whose resource has no remaining v2 lease; otherwise those bridges go stale.

**Windows rename semantics**: `move /y` replaces an existing *file* (MoveFileEx REPLACE_EXISTING), and fails with a retry
while a scanner has it open (existing `retry`). A *directory* moved onto an existing directory is nested inside it, on
Windows and with POSIX `mv` alike. So directories are only ever renamed to fresh unique names (tombstones) and never onto
an existing path. A lease tombstone that turns out live (its heartbeat raced the reclaim) is put back to its own unique
path, which nothing else can recreate. A guard tombstone is never put back: a guard is judged stale only after 10 s, twice
`GUARD_MAX_MS`, so its holder has already aborted or is frozen.

**Residual race**: if a guard holder freezes for more than `GUARD_STALE_MS` between its elapsed check and its final rename
(a stopped process, not a sleeping machine), a second holder can admit against the same free capacity. This is the same
class as the README's "races that remain"; it is documented and not fixed.

**Same owner**: each command takes its own lease (so one session's two background builds count twice), unless it is
covered by a pinned `tool` lease of its owner (or a shared main-loop lease) that names every resource it needs. Inside such
a lease the owner manages its own budget, which matches today's `coveringHold`.

**Queue and fairness**: the waiter file gains `amounts` (and `jobsMin`). A waiter without `amounts` (a 0.3 session) is read
as exclusive on its resources. Order and the 15 s poll are unchanged. The poll first checks fit with a read-only sum, then
takes the guard and admits a `reservation` lease (`reservedUntil = now + STALE_MS`). The first command or acquire of that
owner converts the reservation to its kind instead of admitting anew. Small jobs backfill freely until a waiter ages; after
`AGING_MS` its full demand is claimed (A10), so capacity drains to it.

**Deadlock**: a set is one lease, granted in one decision, so there is no hold-and-wait within an admission, and there is
only one lock (the guard), so there is no ordering cycle. The aging-claim exception for owners holding pinned leases is kept,
as today, to prevent cycles among owners that hold one lease and wait for another.

**Migration (expand, migrate, contract)**:

- *Expand (0.4.0)*: lease mode writes the `v2/` tree and **bridge** locks. A bridge is `locks/<r>` with a record that
  parses as a 0.3 `Owner`: `sessionId: "hardware-lock-v2"`, `hardware: "shared leases (0.4)"`, a reason listing the
  holders, a fixed token per bridge, and `heartbeatAt` refreshed by every 0.4 session that holds a lease on `r` on its
  30 s heartbeat. 0.3 sessions see `r` as held, are refused or queued, and wake when the bridge is removed or goes stale
  2 min after the last v2 heartbeat. 0.4 sessions treat a live non-bridge `locks/<r>` as an exclusive holder. A new option
  `lockModel` (`leases` | `mutex`) keeps the 0.3 code path selectable. A mutex-mode session is a 0.3 client as far as the
  protocol goes, so mixed modes are safe.
- *Migrate*: 0.4.0 ships with `lockModel: leases` as default (flipped in slice S8, after A11 has been measured). README
  "Upgrading": reload every session.
- *Contract (not before 0.5.0, and only with root's approval)*: remove bridge writing, the reading of 0.3 locks, and mutex
  mode, once at least one minor release has shipped with leases as default. Until then each step is reversible.

## 6. Adjusting the command (job count)

The engine allows it: `next({ ...e, command })` (section 2). Since the permission prompt runs beneath the hook, a rewritten
command may no longer match a user's allow rule (for example `Bash(cargo build:*)` against
`export CARGO_BUILD_JOBS=8; cargo build`), and that turns a silent run into a prompt. Not verified on a live engine.

Decision: a new option **`adjustJobs`**, `off` by default. When it is on, and the command has no explicit job count, the
hook rewrites:

- Bash: prefix `export CARGO_BUILD_JOBS=K; ` for cargo; insert `-jK` after `make`/`ninja`, or `--parallel K` after
  `cmake --build`.
- PowerShell: prefix `$env:CARGO_BUILD_JOBS='K'; ` for cargo; insert the flag for the others.

It never rewrites when quoting is unbalanced or several build commands appear. The grant is computed for `j = K`. When
`adjustJobs` is off, elastic rules use the explicit `-j` or the tool default, and the refusal suggests a `-j K` that fits now,
so the model can rerun within the budget without the mod rewriting anything. A1 is met either way (with explicit `-j`, or
with `adjustJobs` on).

## 7. Interface changes

| Surface | Change | Class |
| - | - | - |
| Tool input | adds optional `amounts`: object of id → positive number or `"all"` (cpu cores, ram/vram MiB, slots). With `resources` only: exclusive, as 0.3 | compatible |
| Tool `acquire` answer | adds `granted` (id → amount), `capacity`; refusal adds `fitsWith` (`-j K`) | compatible |
| Tool `status` answer | each resource adds `capacity`, `used`, `unit`, `holders[]` (each with `amount`); `holder` kept as the largest holder | `holder` deprecating (remove at 1.0) |
| `/hwlock status` text, status line | shows `cpu 12/16 cores, 2 holders`, `ram 18/28 GiB` | compatible (human text) |
| Pane (`types/index.d.ts`) | `PaneRow` adds `holders`, `used`, `capacity`, `unit`; `PaneHolder` adds `amount`; `holder` removed in-mod | internal (the plugin's own state; only pane.tsx and its tests consume it) |
| userConfig | adds `capacity` (JSON), `adjustJobs` (off/on), `lockModel` (leases/mutex) | compatible |
| userConfig `minFreeRamPercent`, `minFreeVramMiB` | advisory → enforced margin in lease mode | behaviour change; documented in README and changelog |
| `resourcePatterns` | adds optional `demand` per rule | compatible |
| Lock folder | adds `v2/`; writes 0.3-format bridge locks; waiter files gain `amounts` (0.3 parser ignores them) | compatible (expand) |

Contract tests to add:

1. Names-only acquire is exclusive and all-or-none, and queues (copy of the 0.3 cases).
2. `amounts` validation: an unknown id, a non-positive value, or a value over capacity gives an error that names valid ids.
3. Status carries `holder` and `holders`.
4. The bridge record passes 0.3 `parseOwner`, and the 0.3 `tryAcquire` (run with `lockModel: mutex`) is refused by it.
5. A live 0.3 lock makes 0.4 admission refuse.
6. A waiter without `amounts` is exclusive.
7. The schema snapshot of the tool's `inputSchema` changes only additively.

## 8. Implementation slices (dependency order; each lands green with `claude plugin test .`, 215 baseline)

Limits: files under 400 lines, functions under 100 lines. `$` is passed only to named `function` declarations; hooks import
only relative modules and `claude-code`.

| Slice | Content | Proves it |
| - | - | - |
| S1 Demand and capacity model (pure) | new `demand.ts` (types `Amounts`, `Demand`, `jobsOf(command)`, the rule defaults table), `capacity.ts` (parse cores, RAM total, VRAM total, media slots, the `capacity` option); `rules.classify` returns a demand; probes read the extra fields. No behaviour change | unit tests: `-j`/`--jobs`/`CARGO_BUILD_JOBS`/`/m:` parsing, defaults per rule, override parsing, an unknown capacity falls back to 1 |
| S2 Ledger on disk | new `ledger.ts` (pure: sums, fit, elastic grant, live gate), `leasefs.ts` (lease directory create/read/list/heartbeat/release/reclaim), guard on `v2/guard` reusing `take.tryAcquire` with a stale bound parameter; harness gains directory-onto-existing nesting | harness: two sessions interleaved never exceed capacity (A3); crash reclaim at 2 min (A6); guard stale takeover at 10 s; unreadable young lease refuses; heartbeat after reclaim does not resurrect. **Manual**: A11 timing on Windows |
| S3 Bridge and 0.3 interop | `bridge.ts`: create, heartbeat, remove; reads non-bridge 0.3 locks as exclusive | contract tests 4–5 (A9); a crashed v2 holder's bridge goes stale; downgrade scenario (v2 folder ignored) |
| S4 Admission wiring | `acquire-set` dispatches on `lockModel`; `guard.ts` passes demand; tool `amounts`; live RAM/VRAM gate; `claimOnChain` covers commands by pinned tool leases | A1, A2, A4, A5, A7 tests; the existing 215 pass under `lockModel: mutex` and, where semantics agree, under `leases` |
| S5 Weighted queue | waiter `amounts`, weighted `servable`/`nextInLine`/`claimsByAge`, reservation lease and its conversion | A10 (a stream of small jobs against one large waiter), reservation expiry, pinned-owner exception, contract test 6 |
| S6 Status, pane, tool answers | `holders[]`, used/capacity, `granted`, `fitsWith`; pane cards per lease with an amount bar | pane.test, contract tests 1–3, 7 |
| S7 `adjustJobs` | rewrite in `guard.ts` (a named function) for cargo/make/ninja/cmake on Bash and PowerShell | rewrite only without an explicit job count; never on compound build commands or unbalanced quotes; grant equals K. **Manual**: whether an allow rule still matches |
| S8 Release prep | README (model, options, limits, upgrading), changelog, default `lockModel: leases`, `plugin.json` 0.4.0, a manual checklist (two real cargo builds on one SSD, HDD serialization, 0.3/0.4 side by side) | the full suite plus the manual checklist |

Slices S1–S3 change no behaviour (`lockModel` is not wired yet). S4 ships behind `lockModel` with `mutex` as the default
until S8.

## 9. Rollback

- **Per session, immediately**: set `lockModel: mutex`. That session acts as a 0.3 client, and the bridges keep it
  consistent with lease-mode sessions.
- **Downgrade to 0.3.4**: safe. 0.3 ignores `v2/`, sees live bridges as held locks (they go stale within 2 min of the last
  0.4 heartbeat), and reads waiter files with extra fields. `v2/` can be deleted by hand once no 0.4 session runs.
- **Contract step**: not reversible after bridge removal (0.5.0 or later), which is why it is deferred and needs root's
  approval.

## 10. Open decisions and risks

- **For the user**: (1) the `adjustJobs` default: off (proposed, because of the unverified effect on permission rules) or on;
  (2) GPU time-sharing (`gpu` capacity 1 per GPU proposed, VRAM accounted separately); (3) the disk slot defaults
  HDD 1 / SSD 4 / unknown 2; (4) names-only tool acquire stays exclusive (proposed).
- **Risks**: demand estimates are unmeasured *(est.)*; A11 latency is unmeasured; rustc and LLVM threads exceed `-j`
  briefly; macOS capacity probes are new code with no test machine named; the residual guard-freeze race (section 5).
- **Critique wanted** (root to assign a critic): guard and stale bounds, the bridge's interaction with the 0.3
  `takeOverStale` put-back, and reservation conversion under concurrent commands of one owner.
