---
name: ship-pr
description: "Use when taking a change to the synscott/openrig fork from a finished branch to ready-to-merge: choosing its risk tier, writing the pull request body, getting the local gate and a reviewer seat's review, running the ship-pr tick, and handing it to windows-t3@kernel to merge. Also after a merge, for friction and the running-version check. Not for upstream (mvschwarz/openrig): nothing goes there."
---

# Ship a fork pull request

Read `AGENTS.md` first. You never merge: the loop ends at ready-to-merge and a queue row to windows-t3@kernel, who
merges as synscott. Merge rules: `.github/ship-pr.json` (changing it is high risk).

## 1. Risk tier

- **high**: anything that leaves the fork; the upstream catch-up merge; merge rules (`.github/ship-pr.json`,
  `fork/decisions/`); permissions, tokens, daemon auth; data migrations, destructive or hard-to-undo changes. Syn decides.
- **medium**: changes to OpenRig behaviour (daemon, CLI, TUI, migrations excepted above) or to an artery
  (`docs/as-built/arteries.md`). Needs the gate, a reviewer seat's review, and proof on the private harness.
- **low**: docs, skills, tests and tooling that change no runtime behaviour. Needs the gate.

Not high only for being AGENTS.md, the catalog, a skill, docs, tests or tooling. When unsure, take the higher tier.

## 2. Gate the head

```
OPENRIG_GATE_VERDICT=.autopilot/gate-lane-verdict.json npm run gate 2>&1 | tee .autopilot/gate.log
```

Run it on the exact commit you will ship (clean tree; see `AGENTS.md`). Push only after it. A failure is fixed, or
shown to fail the same way on `main` and reported; never called green.

## 3. Open the pull request

`gh pr create --repo synscott/openrig --base main --head <branch> --body-file <file>`. Leave upstream's
`.github/PULL_REQUEST_TEMPLATE.md` alone; the body is:

- **Intent**: what a user or seat gets.
- **Why**: the problem, with evidence.
- **Door**: one-way or two-way, and how to undo it.
- **Cleanup**: `Cleanup:` rows filed for anything left temporary (the `friction-log` skill), or "none".
- **Testing**: exact commands and results: the gate verdict (`gate`, `candidateSha`), narrow tests, and for medium/high
  the private-harness proof (the `control-openrig` skill; stub scenarios for arteries).
- **Risk tier** and why.
- **Review**: filled in by the reviewer seat (medium/high).
- **System recap**: two or three sentences on how the system now behaves.

## 4. Review (medium and high)

Ask main-lead for a reviewer seat with a queue row (`rig queue create --destination main-lead@openrig-maintenance
--tags review,ship-pr --summary "Review PR #<n>" --body-file <file>`). The reviewer is not the author, writes findings
into the pull request's Review section, scrutinizes every changed test expectation, and closes its row `done` when
the findings are handled. Keep that row's id.

## 5. Tick until it stops

```
node scripts/ship-pr-state.mjs --pr <n> [--review-row <qitemId>] > .autopilot/ship-pr-state.json
npx kcd-skills@1.7.0 autopilot ship-pr --input .autopilot/ship-pr-state.json --risk <tier> --config .github/ship-pr.json --json
```

Never pass `--merge`. Do what the step says, then tick again with fresh state:

| Step | Do |
|---|---|
| `wait` | the gate verdict is missing or for another commit, or the review row is open: run the gate on the head, or wait for the review |
| `fix-ci` | the gate failed: fix it, push, gate again |
| `wait-for-review` | ask for the review (step 4) |
| `address-review`, `fix-conflicts`, `update-branch` | do it with git and `gh`, push, gate again |
| `park`, reason starts "Ready; agent has no merge authority" | **ready-to-merge**: go to 6 |
| `park`, "Risk tier high needs human approval" | ready for Syn: go to 6 and say it needs Syn |
| `stop` | closed without merging: report and stop |

`.github/ship-pr.json` gives no tier merge authority, so a fully green pull request ends at that `park`. The setup pull
request proved this with a dry run through every tier.

## 6. Hand it over

`rig queue create --destination windows-t3@kernel --tags ship-pr,ready-to-merge --summary "Ready to merge: PR #<n>
(<tier>)" --body-file <file>`. The body is the ship summary: link, tier, head SHA, gate verdict, review row and
outcome, anything unresolved, and for high "needs Syn". Then close or hand back your own row.

## 7. After the merge

- File friction for anything that slowed you down, or say why there was none (the `friction-log` skill). Not optional.
- When a fork build is the running copy: `node scripts/check-running-version.mjs <merge sha>`. Until then it exits 2
  ("not in this checkout's history") and there is nothing to verify.
