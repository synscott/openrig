# 0001. What the fork never does

Status: accepted, 2026-12-09 (Syn, autopilot interview). Who merges, and what high risk needs, changed on 2026-12-23
([0006](0006-operator-agent-merges.md)).

## Context

The fork carries Syn's changes on top of `mvschwarz/openrig`, which is public and owned by someone else. Agents work on
it with Syn's GitHub account and on the machine whose OpenRig they run in, so a mistake can reach upstream, the
published package or Syn's live environment.

## Decision

Agents never:

1. open pull requests or issues, or comment, on `mvschwarz/openrig` or any repository outside the fork;
2. turn GitHub Actions on, or publish to npm;
3. force-push, rewrite or delete `main`, or merge a pull request (only operator-agent@kernel merges, as synscott);
4. edit an upstream-owned file when a new file would do;
5. change tokens, permissions, repository settings or daemon auth.

High risk: anything that leaves the fork; the upstream catch-up merge; changes to the merge rules
(`.github/ship-pr.json`, these decisions); permissions, tokens and daemon auth. It needs a seat review, an independent
Codex review and a written way back ([0006](0006-operator-agent-merges.md)). That doesn't lift anything in the list above.
Documentation, skills, tests and tooling are not high risk only for being those.

## Consequences

- Fork-only work lives in new files (see `AGENTS.md`, "Fork-only files"), which keeps catch-up merges small.
- A fix to an upstream-owned file is allowed when nothing else can fix it, with the reason in the pull request
  (example: the action-auth test timeouts fixed in the setup pull request).
- Branch protection on `main` blocks force-pushes and deletion. Agents don't change it.

## Revisit if

Syn asks for more contributions to upstream, or for the fork to be published.
