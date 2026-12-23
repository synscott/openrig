# 0005. windows-t3 merges red-gate pull requests on Syn's authority

Status: replaced by [0006](0006-operator-agent-merges.md), 2026-12-23, for who merges and which changes go to
Syn. The independent Codex review of daemon and CLI code still holds. So do the list of what stays with Syn regardless and
the record of the earlier merges. Accepted 2026-12-11 (Syn,
ruling in the windows-t3 thread).

## Context

Decision 0002 lets a pull request reach the hand-off with the gate red only through a person who judges it.
windows-t3@kernel has been merging such pull requests as synscott: #12, #13, #18, #19 to #21 and #23.

## Decision

- windows-t3@kernel counts as "a person" under 0002 for merges on a red gate, and merges as synscott on Syn's authority.
  This covers the earlier merges #12, #13, #18, #19 to #21 and #23.
- windows-t3's standing practice stays: docs, tests, skills and fork tooling it merges itself; daemon and CLI code gets an
  independent Codex review and goes to Syn.
- What stays with Syn regardless: anything leaving the fork, merge rules (`.github/ship-pr.json`), the known-failures list
  (`fork/gate-known-failures.json`), permissions, tokens and auth, and deletions.

## Consequences

A ship summary for a red gate goes to windows-t3@kernel, which judges it and merges or brings it to Syn by the rules above.

## Revisit if

Syn withdraws this authority or changes what stays with Syn.
