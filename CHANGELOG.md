# Changelog

## 0.2.0

- One lock per resource instead of one lock for the machine: `cpu`, `ram`, `gpu`, `vram`, `device`, and one `disk-<id>` per physical disk (drive letters on one disk share a lock). Locks live in `<root>/locks/<id>`, each with the same exclusive-create, token, heartbeat, takeover and sweep machinery as before. Jobs that need different hardware run in parallel; jobs that need the same hardware take turns.
- The hook classifies every Bash and PowerShell command (table-driven, extendable with the `resourcePatterns` option): benchmarks, GPU and training jobs, stress and load tests, emulators, flashing, disk-heavy copies and archives, and (`lockBuilds`, default on) builds and full test suites. A foreground command takes the locks it needs, runs and releases them; a background command keeps them with a note to release; a command whose resources are held elsewhere is refused with every holder named, and nothing is queued or kept.
- Disks are detected at session start (Windows PowerShell `Get-PhysicalDisk` and `Get-Partition`; Linux `lsblk -J`), cached 12 hours and refreshed by `/hwlock status`; the disk of a command comes from its absolute paths, else the working directory. A failed detection leaves one lock for all disks, with a toast.
- `hardware_lock` takes `resources` (ids and aliases such as `disk:D:`, `disk`, `disks`, `all`) and `shareWithSubagents`; an acquire takes all of the set or none of it and queues the session for the whole set, which is woken only when all of it is free (first in line on each of its resources). `hardware` alone still works and maps to resources. `release` takes optional `resources`. `status` lists every resource with holder and waiters.
- Locks are owned per agent (the main loop or one subagent). A main-loop lock covers its subagents only when taken with `shareWithSubagents`.
- Advisory load check before a locked job runs: free RAM, CPU load and free VRAM (`nvidia-smi`), cached 10 seconds, with the options `minFreeRamPercent`, `minFreeVramMiB` and `maxCpuPercent`; a loaded machine gets a note, never a refusal. `/hwlock status` shows the readings.
- `/hwlock release` and `break` take optional resources.
- A live 0.1.x single lock counts as holding every resource and is never written.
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
