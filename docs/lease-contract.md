# On-disk lease contract

Tools that inspect Hardware Lock leases can read the committed records at
`<lock root>/v2/leases/<owner>-<ms>-<rand>/lease.json`. The
[v2 JSON Schema](lease-schemas/v2.json) describes the records Hardware Lock writes.
Use the JSON fields `sessionId` and `agentId` to identify the owner. An empty
`agentId` denotes a session's main loop. The directory name uses the sanitized
session ID, or the sanitized `sessionId.agentId` for a subagent, plus the
creation time and a random suffix. Treat the directory name as opaque.

## Resolve the lock root

- Use the trimmed `lockRoot` Hardware Lock option when it is an absolute local path.
  Windows-style paths require a drive letter and slash or backslash, as in
  `C:/Temp/hw lock`. The Windows path check rejects `& | < > ^ % ! "`. On POSIX
  use a single leading slash, as in `/srv/hw-lock`.
- A blank option uses `.claude/hardware-lock` under the home directory. Hardware
  Lock checks `USERPROFILE` first and falls back to `HOME`. A configured relative
  path, tilde path or UNC path falls back to the same default and produces a toast.
  Set a valid absolute `lockRoot` when both home variables are unavailable.
- Programs and sessions sharing the ledger must resolve the same directory.

## Interpret a lease

- Check the numeric `v` field before interpreting any other field. Consumers of
  v2 should report an unsupported version as unknown and skip interpreting its
  resource claims. Hardware Lock's v2 reader treats such a record as unreadable.
- `amounts` maps resource IDs to quantities in the resource's units, such as CPU
  cores or MiB for memory. Each ID in `exclusive` names a resource held at full
  capacity, and appears in `amounts`. A weighted lease can have an empty
  `exclusive` array. `baselines` and `priors` record optional admission readings
  and demand estimates. `jobs` is the optional parallelism of an elastic grant.
- Times are Unix epoch milliseconds. `expectedEndAt` is informational.
  A reservation has a `reservedUntil` time. Other kinds use zero. The writer
  normally refreshes `heartbeatAt` every 30 seconds. At a given time `now`, a
  record is stale when `abs(now - heartbeatAt) > 120000`. Exactly 120 seconds is
  still within the live window. Staleness leaves the JSON shape unchanged.
- A lease appears when its complete directory is renamed into place. Heartbeats
  replace the record using a rename. Read only from `v2/leases/` and let Hardware
  Lock handle reclaim, including its grace period after a clock stall. External
  PID-bound holder records use the
  [separate external holder format](../README.md#external-holders).

A tool lease's directory may also hold `used.json` (since 0.4.10): `{"usedAt": <ms>}`,
when a command that needs a disk last started inside the lease. It is a hint for
counting idle disk shares, replaced by a rename like the record. Readers may
ignore it; it is not part of the lease record.

The v2 reader accepts some records outside the canonical writer schema. It
defaults absent fields such as `exclusive`, `kind`, `shared` and
`expectedEndAt` and drops unusable resource entries. The schema expresses the
format producers write.

## Change the format

Published schemas are immutable. A persisted format change requires raising the
record version, adding its matching versioned schema and updating the ledger
path, readers and conformance fixtures. Keep old schemas available for readers
of earlier releases. The hosted conformance check validates the writer's output
against its declared schema and compares published schemas against the PR base.

[Conformance fixtures](../tests/fixtures/lease-v2/) cover weighted, reservation,
exclusive, stale and unsupported-version records. Their reference clock is
`1700000100000` milliseconds.
