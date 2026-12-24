# 0003. Review by a seat, not by GitHub approvals

Status: accepted, 2026-12-09 (Syn). Reviews for low and high risk changed on 2026-12-23
([0006](0006-operator-agent-merges.md)).

## Context

Every seat uses the one GitHub account, synscott, so a GitHub approval or review cannot show that someone other than
the author looked. There is no AI-reviewer app on the repository and none is wanted.

## Decision

- Every pull request is reviewed by an OpenRig reviewer seat that did not write the change. main-lead
  routes the review as a queue row, before the first push. The reviewer writes findings into the row and closes it; the
  author puts the outcome in the pull request's Review section. The reviewer scrutinizes any changed test expectation.
- The ship loop counts the review through the check `reviewer-seat`, and never treats a GitHub approval as a person's
  (`approvedByHuman` is always false). The check follows the review row through hand-offs and passes only a finished
  review of the current head: the row closed `done` / `no-follow-on` and tagged `reviewed:<sha>` with the head SHA,
  where the transition log shows the tag was added before the close by the reviewer who closed it (the row's
  destination), not by the author.
  Denied, canceled or superseded is a failure; anything else, including a review of an earlier commit, is pending.
  So every new commit needs a fresh review.
- There is no approval gate on GitHub. High risk also needs an independent Codex review and a written way back (0006).
- No preview environments: the repository's private-daemon and stub-agent harnesses stand in for them.

## Consequences

- Review evidence lives in the pull request body and the queue row, not in GitHub's review state.
- With `autoMergeFor` empty, a fully green pull request ends at "park: Ready; agent has no merge authority". The
  ship-pr skill reports that as ready-to-merge (proved by a dry run in the setup pull request).

## Revisit if

Seats get their own GitHub identities, or an AI reviewer app is installed.
