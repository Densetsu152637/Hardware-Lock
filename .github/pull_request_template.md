## Summary

<!-- What this pull request does, in two or three short sentences. -->

## Linked issue

Fixes #

<!-- Put the number of the issue this PR closes after "Fixes #". Bugs are tracked as issues, not roadmap nodes. Delete the line if no issue applies. -->

## Kind

<!-- Tick one box and delete the other. -->

- [ ] Node PR into the current `release/<version>` train: before merge into the train, the fast checks must be green (every `hooks/*.test.ts` and `hooks/*.test.tsx` file for the changed module, run under the `claude-code/testing` runner; the hosted `mod` job runs every such file on Windows and Linux); CI may run more.
- [ ] Train PR into `main`: the full suite must be green on the train head (every `hooks/*.test.ts` and `hooks/*.test.tsx` file, run under the `claude-code/testing` runner; the hosted `mod` job runs every such file on Windows and Linux).

## Changes

<!-- One bullet per change. -->

## Validation

<!-- Release-train policy. Node PR into the current release/<version> train: before merge into the train, the fast checks must be green (every hooks/*.test.ts and hooks/*.test.tsx file for the changed module, run under the claude-code/testing runner; the hosted mod job runs every such file on Windows and Linux); CI may run more. Train PR into main: the full suite must be green on the train head (every hooks/*.test.ts and hooks/*.test.tsx file, run under the claude-code/testing runner; the hosted mod job runs every such file on Windows and Linux). -->

<!-- List the checks that ran and their result. Checks not run, and why: name each one and the reason. -->

## Risk and rollback

<!-- What could break, and how to undo this change (revert commit, config switch, or data step). -->

## Checklist

- [ ] Base is the current `release/<version>` train branch for a node PR, or `main` for a train PR
- [ ] Affected docs are updated, or the PR says why none need it
- [ ] No secrets, tokens, keys or private paths are in the diff or the description
- [ ] If this is a security PR, the description names the OS coverage it needs and the result on each
