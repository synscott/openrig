# 0004. Triage on OpenRig queue rows

Status: accepted, 2026-12-09 (Syn, autopilot interview). Since [0006](0006-operator-agent-merges.md), `needs-decision` rows
are for main-lead, not Syn.

## Context

GitHub issues are off on the fork. Work, friction and cleanup already travel as OpenRig queue rows.

## Decision

- Friction, cleanup and error cards are queue rows. Their summary starts with the kind and priority
  (`Friction P2: ...`, `Cleanup P3: ...`), and their tags carry the kind (`friction`, `cleanup`), the priority
  (`P0` to `P3`) and the area.
- `P0` breaks work now; `P1` costs real time every week; `P2` is a recurring annoyance; `P3` is minor.
- `needs-decision` is added when Syn must choose before anyone can act; such a row is left for Syn.
- Agents take the highest priority first. main-lead routes; an implementer seat fixes.
- How to file one: the `friction-log` skill.

## Consequences

Nothing ranks these on GitHub. `rig queue list -A --tag friction` (and `--tag cleanup`) is the backlog.

## Revisit if

Issues are turned on for the fork.
