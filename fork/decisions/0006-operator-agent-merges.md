# 0006. operator-agent merges low and medium-risk pull requests

Status: accepted, 2026-12-23 (operator-agent's reading of Syn's instruction, told to Syn).

## Context

Under 0001 and 0005, finished pull requests went to windows-t3@kernel to merge, and daemon and CLI code went to Syn as
well. windows-t3 can't be woken by a queue row, so finished work waited.

Syn didn't rule on merges separately. After being asked about fork merges several times, Syn said that ordinary work
needn't wait for Syn. operator-agent read that as covering low and medium-risk merges, using the risk tiers in 0001. It
then told Syn exactly that, and Syn approved the update as a whole.

## Decision

- **Low and medium risk:** operator-agent@kernel merges the pull request, as synscott, once the review has passed and
  the gate is green, both on the exact commit being merged. Nobody asks Syn first.
- **Low risk needs a review too**, which 0003 didn't ask for. The ship loop doesn't check it for low risk, so the
  hand-off row must name the review row.
- **Daemon and CLI code still gets an independent Codex review** (0005, unchanged), on the exact commit, as well as the
  seat review. The ship loop doesn't check it, so the hand-off row must name it too.
- **High risk**, as 0001 defines it, waits for Syn. So do additions to the known-failures list
  (`fork/gate-known-failures.json`) and deletions, which 0005 keeps with Syn.
  Once Syn has said yes, operator-agent merges it.
- **A red gate isn't covered.** It still needs a person (0002). Its ship summary goes to operator-agent, which puts it
  to Syn.
- **No other agent merges.** Everything else 0001 forbids stays forbidden.

This replaces the parts of 0001 and 0005 that name windows-t3@kernel as the one who merges, the red-gate hand-off to
windows-t3 in 0002 and 0005, and 0005's rule that daemon and CLI code goes to Syn. It adds low risk to the
reviews in 0003.

## Consequences

- Ready pull requests, and red-gate ship summaries, go to operator-agent@kernel as queue rows (the `ship-pr` skill,
  step 6).
- A new commit after the gate or the review needs both again, but not a new yes from Syn, unless Syn would get
  something materially different.
- `.github/ship-pr.json` still names windows-t3 in a comment. Its rules are still right: the ship loop itself has no
  merge authority. Changing that file is high risk, so the comment waits for a change that needs the file anyway.

## Revisit if

Syn withdraws this or rules on merges differently, operator-agent stops running, or a merge made under it has to be undone.
