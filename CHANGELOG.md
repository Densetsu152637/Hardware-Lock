# Changelog

## 0.1.1

- Heavy-run matching ignores prose: heredoc bodies, PowerShell here-strings and the contents of quoted strings are removed before the patterns run, except a quoted argument directly after `-c`, `-Command` or `-e`. A command with an unclosed quote or heredoc is matched as written.
- The stress, soak and load pattern now matches commands (`stress`, `stress-ng`, `locust`, `wrk`, `ab -n`, `k6 run`, `artillery run`, `vegeta attack`) and scripts (`npm run load-test`, `soak_test.py`), not the bare English phrase.
- Command-position patterns also match after a newline.

## 0.1.0

- Machine-wide hardware lock: `hardware_lock` tool (`acquire`, `release`, `status`), `/hwlock` command (`status`, `release`, `break`), heartbeat and stale takeover, queued waiters woken without messaging other sessions, `enforce` and `heavyPatterns` and `lockRoot` options.
