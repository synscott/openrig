---
name: friction-log
description: "Use after finishing a pull request or a piece of work on the synscott/openrig fork, to file what slowed you down as a friction row, or a Cleanup row for something left temporary; also when triaging those rows. GitHub issues are off on the fork: these are OpenRig queue rows."
---

# Friction and cleanup rows

After every pull request, file friction or say why there was none (fork/decisions/0004). One row per problem.

## Friction

```
rig queue create --destination main-lead@openrig-maintenance --tags friction,<P0|P1|P2|P3>,<area> \
  --summary "Friction P2: <what got in the way, one line>" --body-file <file>
```

`<area>` is `openrig` (the product), `fork` (this repository's tooling and docs) or `practice` (how seats work).
The body has three parts:

- **What happened.** Facts, with the command or file that shows them.
- **What was wanted.** The behaviour that would have avoided it.
- **How to reproduce.** Commands someone else can run.

Priority: `P0` breaks work now; `P1` costs real time every week; `P2` recurring annoyance; `P3` minor. Add
`needs-decision` when Syn must choose before anyone can act. While the ship loop is new, windows-t3@kernel holds the
backlog: check `rig queue list -A --tag friction` first and add to an existing row instead of filing a duplicate.

No friction: say so, with the reason, in your hand-off ("friction: none, because ...").

## Cleanup

For anything a pull request left temporary (a workaround, a flag, a skipped test):

```
rig queue create --destination main-lead@openrig-maintenance --tags cleanup,<P0-P3>,<area> \
  --summary "Cleanup P3: <what to remove>" --body-file <file>
```

The body names what to remove and a **Ready when** someone can check (a command whose result says it can go). List the
row in the pull request's Cleanup section.

## Triage

main-lead routes; an implementer seat fixes. Take the highest priority without `needs-decision` first. Close a row
with a note when it is fixed (link the pull request) or invalid (say why).
