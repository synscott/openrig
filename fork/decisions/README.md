# Fork decisions

Decisions that shape how this fork is worked on, each with the condition that would reopen it. Upstream keeps no
decision records; these cover the fork only.

| # | Decision | Status |
|---|---|---|
| [0001](0001-fork-boundaries.md) | What the fork never does | Accepted 2026-12-09, changed by 0006 |
| [0002](0002-local-gate-replaces-ci.md) | The local gate replaces CI | Accepted 2026-12-09, changed by 0006 |
| [0003](0003-review-without-github-approvals.md) | Review by a seat, not by GitHub approvals | Accepted 2026-12-09, changed by 0006 |
| [0004](0004-triage-on-queue-rows.md) | Triage on OpenRig queue rows | Accepted 2026-12-09, changed by 0006 |
| [0005](0005-codex-review.md) | Daemon and CLI code gets an independent Codex review | Accepted 2026-12-11, cut down by 0006 |
| [0006](0006-operator-agent-merges.md) | operator-agent merges, after reviews that depend on risk | Accepted 2026-12-23 |

A new record: the next number, the same headings (Context, Decision, Consequences, Revisit if), a row above, and a
link from `fork/primitives.md` for each building block it constrains. Changing a decision is high risk (0006).
