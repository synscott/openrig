# 0002. The local gate replaces CI

Status: accepted, 2026-12-09 (Syn). The rule for a red gate changed on 2026-12-23
([0006](0006-operator-agent-merges.md)).

## Context

GitHub Actions is off on the fork by Syn's choice (2026-12-09); a workflow dispatch is refused with HTTP 422. The
workflow files are upstream's and stay as they are, so pull requests report no checks. The repository already has a
local gate, `npm run gate` (`scripts/gate-lane.mjs`): typecheck and the full test suite, with a verdict bound to the
commit it ran on.

GitHub's API still says `enabled: true` for Actions here, which doesn't match. No run has appeared since 2026-10-21, although
pull requests into `main` have been opened since. To check again, open a pull request into `main` or merge one, then look for
a new run (`gh api 'repos/synscott/openrig/actions/runs?per_page=1'`). With Actions on, either would start one:
`portability-report.yml` runs for every pull request into `main`, and `tests.yml` for every push to `main`. A push to a work
branch shows nothing, because no workflow runs for an ordinary one.

## Decision

`npm run gate` on the pull request's head, run through `scripts/gate-clean-env.sh` so the live daemon's variables
don't reach the tests, is the required check. The ship loop reads its verdict through
`scripts/ship-pr-state.mjs` as the check named `gate`: green only for a passing, non-smoke verdict whose
`candidateSha` is the head. A failure is fixed, also when it fails the same way on `main`; it is
never called green.

## A red gate gets fixed

A red gate isn't merged: find the cause and fix it. `fork/gate-known-failures.json`, the list of failures that were once
excused, is empty and stays empty. The scripts still read the file, so leave it in place.

`scripts/gate-lane-exclusions.json` (upstream's exclusion ledger) isn't used either: it admits nothing past its cut
ceiling, and changing it is an upstream edit.

## Consequences

- About 30 minutes per run, one gate per machine at a time (a machine-wide lock). Run narrow tests while working and
  the gate once on the head you ship.
- The gate keeps no test output of its own: keep the log (`scripts/gate-clean-env.sh 2>&1 | tee <file>`) when it fails.
- A hook (`.githooks/pre-push`) runs the typecheck before a push, as a cheap early signal.
- Upstream's `.github/workflows/tests.yml` names four test files that no longer exist. Harmless while Actions is off;
  left alone because the file is upstream's.

## Revisit if

Actions is turned on for the fork, or the gate's run time makes the ship loop the bottleneck.
