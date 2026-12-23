# 0006. operator-agent merges, after reviews that depend on risk

Status: accepted, 2026-12-23 (Syn's instruction, summarized below).

## Context

Under 0001 and 0005, finished pull requests went to windows-t3@kernel to merge. High risk, daemon and CLI code went to
Syn as well. windows-t3 can't be woken by a queue row, and Syn was asked about fork merges several times, so finished
work waited.

On 2026-12-23 Syn told every seat that Syn gives the first instructions and corrections, and is otherwise not part of
giving permission. So the seats decide merges themselves. Instructions Syn has already given still stand.

## Decision

operator-agent@kernel merges, as synscott, when everything in this table holds for the exact commit being merged. No
other agent merges, and nobody asks Syn first.

| Risk (0001) | Gate | Seat review | Independent Codex review | Written way back |
|---|---|---|---|---|
| Low | green | yes | for daemon and CLI code | no |
| Medium | green | yes | for daemon and CLI code | no |
| High | green | yes | yes | yes |

- **Seat review:** by a seat that didn't write the change (0003).
- **Way back:** how to undo the change, in the pull request's Door section. Where data is at risk, that means a backup or a
  test on a copy, made before the merge.
- **A red gate isn't merged.** The cause gets found and fixed. The known-failures list
  (`fork/gate-known-failures.json`) is empty and doesn't grow to get a gate through.
- **What Syn has ruled out stays ruled out:** the list in 0001 of what agents never do, with Actions off and no changes to
  repository settings, tokens or permissions. The only exceptions are ones Syn has asked for. Nobody asks again in case
  the answer has changed.

Where 0001 to 0005 say that windows-t3@kernel merges, that Syn decides, or that a person can let a red gate through, this
replaces it.

## Consequences

- Ready pull requests go to operator-agent@kernel as queue rows (the `ship-pr` skill, step 6). The ship loop checks only the
  gate, and the seat review for medium and high. The row names the other reviews.
  Before merging high risk, operator-agent checks the Codex review and the way back itself, because the ship loop no longer
  stops there.
- A new commit after the gate or a review needs both again.
- `needs-decision` rows (0004) are for main-lead.
- `humanApprovalFor` in `.github/ship-pr.json` is empty. A high-risk pull request still stops at "park" like every other
  tier, because no tier has merge authority.
- The backup and automations runbooks still name Syn and windows-t3@kernel as owners of the Windows backup task. That
  is who runs it, not who may merge.

## Revisit if

Syn corrects this, operator-agent stops running, or a merge made under it has to be undone.
