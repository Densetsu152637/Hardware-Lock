# Changelog

## 0.1.1

- Heavy-run matching ignores prose: the body of a heredoc or PowerShell here-string that only writes to a file or prints (`cat`, `tee`, `>`, `Set-Content`, `Out-File`, `Add-Content`) and the contents of quoted strings are removed before the patterns run. Executed text is kept: a body whose line names or pipes into a shell or interpreter (or `iex`, `eval`, `<<<`), and a quoted string in command position, after an interpreter and its flags (`bash -c`, `python "x.py"`, `powershell -Command`), after `cmd /c`, `eval`, `iex`, `Invoke-Expression`, `Start-Process`, `-ArgumentList`, or a double-quoted string with `$(` or a backtick. A command with an unclosed quote or heredoc is matched as written.
- A heredoc body is also stripped when its line reads standard input as data (`git commit -F -`, `--file=-`, `gh ... --body-file -`); `ssh host <<EOF` and `adb shell <<EOF` bodies are kept. An interpreter name inside a file or folder name (`docs/python/x.md`, `~/bash/x.md`) no longer counts as an interpreter.
- Command-position patterns skip wrappers (`sudo`, `time`, `nohup`, `nice -n N`, `env`, `timeout N`) and VAR=value prefixes.
- Script-file patterns (`train.py`, `soak_test.py`) match only when run through an interpreter or `./`, so `cat load_test.py` and `git add x.py train.py` are not refused.
- The stress, soak and load pattern now matches commands (`stress`, `stress-ng`, `locust`, `wrk`, `ab -n`, `k6 run`, `artillery run`, `vegeta attack`) and scripts (`npm run load-test`, `soak_test.py`), not the bare English phrase.
- Command-position patterns also match after a newline.

## 0.1.0

- Machine-wide hardware lock: `hardware_lock` tool (`acquire`, `release`, `status`), `/hwlock` command (`status`, `release`, `break`), heartbeat and stale takeover, queued waiters woken without messaging other sessions, `enforce` and `heavyPatterns` and `lockRoot` options.
