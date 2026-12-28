# Sharing Hardware Lock across coding agents

Keep a trusted checkout of Hardware Lock outside the projects your agents edit.
Use Node.js 24. No npm install or Claude runtime is needed for the runner.
Give every participating agent read and write access to the same local lock
folder. By default this is the Claude plugin folder under the user home,
`~/.claude/hardware-lock`. For a custom Claude `lockRoot`, set
`HARDWARE_LOCK_ROOT` to that same absolute path in every runner environment.
An invalid override fails before launch. Use the same OS and filesystem view.
Separate VMs and sandbox homes do not automatically share state.

## Codex and other shell agents

Add the following to your agent instructions, such as AGENTS.md, replacing
the path with the absolute path to this checkout.

> Run foreground hardware jobs through
> `node "/path/to/Hardware-Lock/cli/run.mjs" resources -- executable args...`.
> Request every resource the job needs. If Hardware Lock denies admission,
> wait and retry the wrapped command. Never retry it unwrapped.

Examples from the checkout, with the job running in the caller's directory:

```sh
node cli/run.mjs cpu=4,ram=4096 -- cargo build -j 4
node cli/run.mjs gpu,vram,ram=8192 -- python train.py
node cli/run.mjs device -- adb devices
```

Use comma-separated names without spaces. Bare names reserve the entire
resource. Positive integers request cores for cpu, MiB for ram and vram, or
load units for gpu and detected disk IDs such as disk-1. Device is exclusive.
These grants are cooperative. Match the job's own limits to its request.
The runner uses the plugin's default capacity settings and the shared busy
switch. It does not import per-session options or classify commands.
Use matching defaults across clients. Custom capacity settings can cause
different admission decisions.

## Claude Code

With the plugin active, run jobs normally through its hooks or use the
hardware_lock tool. A nested runner would compete with its own outer lease.
Without the plugin, use the same wrapper instructions in CLAUDE.md.

## Lifecycle

The runner takes a fresh v2 lease, maintains the plugin heartbeat and
legacy bridge, and releases after the direct child exits. It launches an
executable with literal arguments and inherited streams. Use an executable
such as node.exe on Windows, not a .cmd shim. Keep the job in the foreground.
Detached descendants and commands outside the wrapper are unprotected.
On interruption or detected lease loss it stops the direct child, allowing
five seconds before forced termination. A hard kill of the wrapper can
orphan a child. Check for remaining work before retrying after a crash.

A denial prints a diagnostic to stderr and returns 75 without queuing.
Invalid input, launch failure and lease errors return 1. Otherwise the
child's exit code passes through, so check stderr to distinguish a child
that also returned 75. The ledger reason omits command arguments.
