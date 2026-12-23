# 0002. The local gate replaces CI

Status: accepted, 2026-12-09 (Syn). Since [0006](0006-operator-agent-merges.md), a red gate is never
merged and the known-failures list, now empty, doesn't grow, so the temporary rule below no longer applies.

## Context

GitHub Actions is off on the fork by Syn's choice (2026-12-09); a workflow dispatch is refused with HTTP 422. The
workflow files are upstream's and stay as they are, so pull requests report no checks. The repository already has a
local gate, `npm run gate` (`scripts/gate-lane.mjs`): typecheck and the full test suite, with a verdict bound to the
commit it ran on.

GitHub's API still says `enabled: true` for Actions here, and no run has appeared since 2026-10-21. The check that Actions
is really off is that a push starts no new run.

## Decision

`npm run gate` on the pull request's head, run through `scripts/gate-clean-env.sh` so the live daemon's variables
don't reach the tests, is the required check. The ship loop reads its verdict through
`scripts/ship-pr-state.mjs` as the check named `gate`: green only for a passing, non-smoke verdict whose
`candidateSha` is the head. A failure is fixed, or shown to fail the same way on `main` and reported; it is never called
green.

## Temporary rule: known failures (2026-12-09, main.lead under Syn's ruling 6)

The gate is red on this host, identically on fork `main` `84bc8403d`: four test files fail even when run alone (six
tests; they also fail on plain upstream), and three more fail only under the full gate's load. They are listed, test
by test, in `fork/gate-known-failures.json`, each with evidence and the Cleanup row that removes it.

- A red gate whose every failing test is on that list reads as **pending, "known failures only: a human judges"**
  (`scripts/ship-pr-state.mjs`, from the gate log of that same run: its first line names the verdict's commit). It is
  never green, and an agent never calls it green. Any failure not on the list, a suite that didn't finish, a red
  typecheck, an error outside a test (`Errors N error`, an unhandled error or rejection), or a suite whose `Tests N
  failed` count differs from its FAIL lines is a real failure.
- The list matches by package, file and test title only. A new way of failing inside a listed test, or a new test
  with a listed title in the same file, still reads as known. So the person judging reads the failure output in the
  log, not just the list.
- So a pull request can reach the hand-off to windows-t3@kernel with the gate red only through a person: the ship
  summary says "gate red, known failures only" and lists them.
- Removing an entry is ordinary work: its Cleanup row is ready when the test passes in the gate on this host three
  runs in a row. Adding an entry is high risk (Syn decides): it widens what can merge red.
- `scripts/gate-lane-exclusions.json` (upstream's exclusion ledger) is not used: it admits nothing past its cut
  ceiling, and changing it is an upstream edit.

## Consequences

- About 30 minutes per run, one gate per machine at a time (a machine-wide lock). Run narrow tests while working and
  the gate once on the head you ship.
- The gate keeps no test output of its own: keep the log (`scripts/gate-clean-env.sh 2>&1 | tee <file>`) when it fails.
- A hook (`.githooks/pre-push`) runs the typecheck before a push, as a cheap early signal.
- Upstream's `.github/workflows/tests.yml` names four test files that no longer exist. Harmless while Actions is off;
  left alone because the file is upstream's.

## Revisit if

Actions is turned on for the fork, or the gate's run time makes the ship loop the bottleneck. The temporary rule
ends when `fork/gate-known-failures.json` has no entries: then delete the rule and the file.
