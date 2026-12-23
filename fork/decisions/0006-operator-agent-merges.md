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

0001 to 0004 are edited to match. 0005 keeps only its Codex review.

## Consequences

- Ready pull requests go to operator-agent@kernel as queue rows (the `ship-pr` skill, step 6). The row names every review the
  table asks for, and the way back for high risk.
- The ship loop checks only the gate, and the seat review for medium and high. So before every merge operator-agent checks
  the rest of the table itself, against the commit being merged: the seat review at low risk too, the Codex review for
  daemon and CLI code at every tier and for everything at high risk, and the way back for high risk. If one is missing or
  is for an older commit, the row goes back to the author.
- A new commit after the gate or a review needs both again.
- `needs-decision` rows (0004) are for main-lead.
- `humanApprovalFor` in `.github/ship-pr.json` is empty. A high-risk pull request still stops at "park" like every other
  tier, because no tier has merge authority.

## Revisit if

Syn corrects this, operator-agent stops running, or a merge made under it has to be undone.
