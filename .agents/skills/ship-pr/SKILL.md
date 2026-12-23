---
name: ship-pr
description: "Use when taking a change to the synscott/openrig fork from a finished branch to ready-to-merge: choosing its risk tier, writing the pull request body, getting the local gate and a reviewer seat's review, running the ship-pr tick, and handing it to operator-agent@kernel to merge. Also at the start of each stage of work, for the skill to load, and after a merge, for friction and the running-version check. Not for upstream (mvschwarz/openrig): nothing goes there."
---

# Ship a fork pull request

Read `AGENTS.md` first. You never merge: the loop ends at ready-to-merge and a queue row to operator-agent@kernel,
which merges as synscott (fork/decisions/0006). Merge rules: `.github/ship-pr.json` (changing it is high risk).

## Skills per stage

Load the stage's skill when the stage starts, and list it under **Skills used** in the pull request body. Claude Code
seats load by the plugin name; Codex seats by `$name`.

| Stage | Claude Code | Codex |
|---|---|---|
| Feature or refactor | `pstack:poteto-mode` (its playbook routes the rest) | `$poteto-mode` |
| Bug fix | `pstack:poteto-mode`, Bug fix playbook | `$poteto-mode`, Bug fix playbook |
| Cause unknown | `openrig:systematic-debugging` | `$debugging-and-error-recovery` |
| Writing or changing tests | `pstack:principle-test-behavior-not-implementation` | `$principle-test-behavior-not-implementation` |
| Commits | `agent-skills:git-workflow-and-versioning` | `$git-workflow-and-versioning` |
| Pull request body | step 3 below, with `mattpocock-skills:pr` for wording | step 3 below, with `$pr` |
| Docs and runbooks | `pstack:technical-writing` | `$technical-writing` |
| Review (reviewer seat) | `pstack:thermo-nuclear-review` | `$code-review` |
| Editing AGENTS.md or a skill | `mattpocock-skills:writing-for-agents` | `$writing-for-agents` |

Codex has no `systematic-debugging` or `thermo-nuclear-review`; its column names the closest skill it can load.

## Wait by push

Every turn rereads your whole context, so a turn spent checking on something is the most expensive kind. In the
fleet's token research (2026-12-10), coordination was 27–62% of the busy seats' spend. Let events wake you:

- **Waiting for work or an answer:** run `rig queue wait --timeout <seconds>` in the background; it exits, and wakes
  you, when a row for you arrives. To wait on another seat, block your row on their request
  (`rig queue update <your row> --state blocked --blocked-on <request id>`): it comes back pending when they close it.
- **Holding work:** `rig queue block <row> --on <blocker> --wake-after <duration>`, so the wake is armed with the park.
- **Long commands** (a gate, a test run): run them in the background and let the exit wake you.
- **A peer's screen:** one `rig capture` when a decision needs it, then back to waiting.
- **Rows** stay short: the claim, the numbers, and links to the evidence (pull request, log path, row ids).
- **Nudges:** one per pull request at its hand-off, with every update batched into it.

## 1. Risk tier

- **high**: anything that leaves the fork; the upstream catch-up merge; merge rules (`.github/ship-pr.json`,
  `fork/decisions/`); permissions, tokens, daemon auth; data migrations, destructive or hard-to-undo changes. Needs the
  gate, a reviewer seat's review, an independent Codex review of the head, and a written way back under **Door**: how to
  undo it, with a backup or a test on a copy where data is at risk (fork/decisions/0006).
- **medium**: changes to OpenRig behaviour (daemon, CLI, TUI, migrations excepted above) or to an artery
  (`docs/as-built/arteries.md`). Needs the gate, a reviewer seat's review, and proof on the private harness.
  Daemon and CLI code, at any tier, also needs an independent Codex review of the head (fork/decisions/0005). The tick
  doesn't check that one, so name its row in the hand-off.
- **low**: docs, skills, tests and tooling that change no runtime behaviour. Needs the gate and a reviewer seat's review.
  The tick doesn't check that review, so name the review row in the hand-off (fork/decisions/0006).

Not high only for being AGENTS.md, the catalog, a skill, docs, tests or tooling. When unsure, take the higher tier.

## 2. Gate the head

```
scripts/gate-clean-env.sh 2>&1 | tee .autopilot/gate.log
```

Run it on the exact commit you will ship (clean tree; see `AGENTS.md`). It runs under a hard memory cap
(`scripts/run-capped.sh`, `16G`): a run that ends in `run-capped: MEMORY CAP HIT` (exit 137) is a leak to find and
report, never a flake to rerun. Narrow runs go under a cap too:
`scripts/run-capped.sh 8G <command>` (exact commands in `AGENTS.md`, "Verify").
Start it once the commit has its reviews, is pushed and has its pull request, so CodeRabbit can read while the gate runs.
Push nothing while any gate runs: the pre-push typecheck would load it.
Keep the log at `.autopilot/gate.log`: the state script reads it. A failure gets fixed, also when it fails the same way on
`main`; it is never called green or merged red (fork/decisions/0006).

### Scenario preview (daemon or CLI code)

When the diff touches `packages/daemon/src/` or `packages/cli/src/`, run one stub scenario on the head too: the fork's
stand-in for a preview deployment. It drives the real CLI, a scratch daemon, real tmux and SQLite, with scripted
seats (`fork/primitives.md`). Pick the scenario nearest the change:

| Change touches | Scenario |
|---|---|
| `rig transcript` or transcript capture | `transcript-reads-addressed-seat` |
| `rig capture` or pane reads | `capture-returns-addressed-seat` |
| `rig down`, teardown, seat stop | `down-stops-every-seat` |
| anything else | `send-renders-in-addressed-pane` (up, `rig ps`, `rig send` into a pane, down) |

These four pass in host mode on main (e15201b, 2026-12-11). The others are not runnable checks there: for example,
`queue-baton-survives-restart` stops at its unbound `seed_regression` step. From your worktree, build first, because
the runner uses `packages/cli/dist`, and an old build tests old code:

```
scripts/run-capped.sh 8G sh -c 'npm run build -w packages/work-rules && npm run build -w packages/daemon && npm run build -w packages/cli'
scripts/run-capped.sh 4G node --import tsx packages/daemon/scripts/run-scenarios.mjs packages/test-system/scenarios/<scenario>.yaml 2>&1 | tee .autopilot/scenario.log
```

Paste into **Testing**: the head SHA, the scenario command, the printed `[PASS]` or `[FAIL] … step <n>: <diff>`
lines with the `n/n scenarios passed` total, and the wall time. A `[FAIL]` is handled like a gate failure: fix it, or
show it fails the same way on `main` and report it.

## 3. Open the pull request

The fork is public and GitHub keeps every old version of an edited text, so Syn's Windows user name must be caught
before it is posted. Run every `gh` command that posts text (a new pull request, an edit, a comment, a review, `gh api`)
through the check. It reads all the text, then runs `gh` only when the text is clean:

```
node scripts/publish-check.mjs gh pr create --repo synscott/openrig --base main --head <branch> --title <title> --body-file <file>
```

`gh pr edit` fails on this repository. To change a pull request's text, use `gh api`, then read the body back:

```
node scripts/publish-check.mjs gh api -X PATCH repos/synscott/openrig/pulls/<number> -F body=@<file>
```

When it stops a command, write `<name>` in place of the name and run it again. The pre-push hook checks commits the same
way; there, rewrite the unpushed commit that holds the name. If it says the name can't be read, look for the name yourself
before posting.

Leave upstream's `.github/PULL_REQUEST_TEMPLATE.md` alone; the body is:

- **Intent**: what a user or seat gets.
- **Why**: the problem, with evidence.
- **Door**: one-way or two-way, and how to undo it.
- **Cleanup**: `Cleanup:` rows filed for anything left temporary (the `friction-log` skill), or "none".
- **Testing**: exact commands and results: the gate verdict (`gate`, `candidateSha`), narrow tests, the scenario
  preview for daemon or CLI code (step 2), and for medium/high
  the private-harness proof (the `control-openrig` skill; stub scenarios for arteries).
- **Risk tier** and why.
- **Review**: the outcome of the seat review (step 4) and what it found.
- **System recap**: two or three sentences on how the system now behaves.
- **Skills used**: for each stage this change went through ([Skills per stage](#skills-per-stage)), the skills you
  loaded, by name, or "not loaded" and why.

## 4. Review (every tier)

Ask main-lead for a reviewer seat with a queue row (`rig queue create --destination main-lead@openrig-maintenance
--tags review,ship-pr --summary "Review <branch> at <head sha>" --body-file <file>`). The body names the stages the
change went through and the skills used in each: there is no pull request to read them in yet. Keep that row's id: the
check follows it through every hand-off to the row that holds the review.

The reviewer compares **Skills used** with [Skills per stage](#skills-per-stage) for the stages this pull request went
through. A missing skill is friction (area `practice`, the `friction-log` skill), not a finding that blocks the merge.

The reviewer is not the author, writes findings into the row, and scrutinizes every changed test expectation. The
review comes before the first push, so the author puts its outcome in the pull request's Review section. A review is
bound to the commit it read:

- **Passes:** tag the row before you close it; the check ignores a tag added later.
  `rig queue tag <row> --add reviewed:<full head sha>`, then
  `rig queue update <row> --state done --closure-reason no-follow-on`. Only that counts as a passed review, and only
  when the row's transition log shows the reviewer (the row's destination, who closed it) added the tag before
  closing. A tag the author adds never counts.
- **Findings to fix:** hand the row back (`rig queue handoff`); the author fixes and hands it back for re-review.
- Closed `denied`, `canceled` or `superseded`: the review failed.

Any new commit, including the fixes for its own findings, needs a review of the new head: a `reviewed:<sha>` for an
older commit reads as pending.

### CodeRabbit

CodeRabbit reads every pull request on the fork, about one an hour for all of them together, so spend its slots well:

- Push only a commit that has passed its seat review, and agree with the other seats whose pull request goes next.
- When its comment says "Review limit reached", it also says when the next review is available. After that, comment
  `@coderabbitai review`.
- It has finished once it has submitted a review of your exact head, whether it began by itself or you asked. Its
  replies on threads show up as reviews in the API too; they don't count.
- Collect all its points, settle each one (fixed, or answered on its thread), and push the fixes together.

## 5. Tick until it stops

```
node scripts/ship-pr-state.mjs --pr <n> [--review-row <qitemId>]... > .autopilot/ship-pr-state.json   # reads .autopilot/gate.log too
npx kcd-skills@1.7.0 autopilot ship-pr --input .autopilot/ship-pr-state.json --risk <tier> --config .github/ship-pr.json --json
```

Pass `--review-row` once for every review step 6 asks for (at high risk: the seat review and the Codex review). The
script can't tell that you left one out.

Always tick with `--input` from `ship-pr-state.mjs`: without it, ship-pr's built-in GitHub adapter reads checks from
GitHub, where there are none (Actions is off), and a low-risk pull request would read as ready with no gate. Never pass
`--merge`. Do what the step says, then tick again with fresh state:

| Step | Do |
|---|---|
| `wait` | a check is pending: the gate verdict is missing or for another commit (run the gate on the head); the review is open or of an older head (wait, or ask for a re-review); or GitHub hasn't computed mergeability (tick again) |
| `fix-ci` | the gate failed, or the review was denied, canceled or superseded: fix it or ask for a new review |
| `wait-for-review` | ask for the review (step 4) |
| `address-review`, `fix-conflicts`, `update-branch` | do it with git and `gh`, push, gate again |
| `park`, reason starts "Ready; agent has no merge authority" | **ready-to-merge**: go to 6 |
| `stop` | closed without merging: report and stop |

`.github/ship-pr.json` gives no tier merge authority, so a fully green pull request ends at that `park`. The setup pull
request proved this with a dry run through every tier.

## 6. Hand it over

Send this row only when the gate is green, and CodeRabbit has finished on the exact head with each of its points settled.
Until then the pull request text says what is still missing, such as "gate running".

`rig queue create --destination operator-agent@kernel --tags ship-pr,ready-to-merge --summary "Ready to merge: PR #<n>
(<tier>)" --body-file <file>`. The body is the ship summary: link, tier, head SHA, gate verdict, anything unresolved, and:

- **every tier:** the seat review's row and outcome;
- **daemon or CLI code at any tier, and everything at high:** the Codex review's row and outcome;
- **high:** the way back.

operator-agent checks these before it merges, because the tick doesn't check them all (fork/decisions/0006). A red gate
isn't handed over: find the cause and fix it. Then close or hand back your own row.

## 7. After the merge

- File friction for anything that slowed you down, or say why there was none (the `friction-log` skill). Not optional.
- Check whether the running fork build has the merge: `node scripts/check-running-version.mjs <merge sha>`. Exit 0
  means it does. Exit 1 ("behind") means it doesn't, usually because the fleet hasn't moved to a newer build yet.
  Exit 2 means unknown: read its output for why (an unstamped or dirty build, a commit missing from this checkout, or
  `rig --version` failing). fork/runbooks/rollback.md says how to tell builds apart.
