# Agents working on synscott/openrig (the fork)

This repository is Syn's fork of `mvschwarz/openrig`. Upstream owns almost every file; the fork adds its own work on top
and catches up with upstream by merge. Read this file first, then the pages it links when your task needs them.

## Boundaries (fork/decisions/0001)

- Nothing outside this fork: no pull requests, issues or comments on `mvschwarz/openrig` or any other repository.
- GitHub Actions stays off, and nothing is published to npm.
- Never force-push or rewrite `main`. Work on a branch and open a pull request into `main`. **You never merge**:
  operator-agent@kernel does, as synscott, once the ship loop reports ready. High risk needs two
  reviews and a written way back first (fork/decisions/0006).
- Prefer a new file over editing an upstream-owned one. Edit an upstream file only when no new file can do the job,
  and say why in the pull request.
- Don't touch tokens, permissions, repository settings or daemon auth.

## Verify: one command

```
scripts/gate-clean-env.sh 2>&1 | tee .autopilot/gate.log
```

That is `npm run gate` without the `OPENRIG_*`, `TMUX*` and `CLAUDE_CODE_*` variables your seat inherits (they point at
the live daemon). It runs the typecheck and the whole test suite (about 30 minutes) and writes a verdict bound to `HEAD`
to `.autopilot/gate-lane-verdict.json`. With Actions off, this local gate is the CI (fork/decisions/0002). Know before
you run it:

- **It runs under a hard memory cap** (`16G`, swap included; `OPENRIG_GATE_MEMORY_MAX` changes it). A vitest
  worker that grew to 29 GB took WSL and the whole fleet down for 16 hours on 2026-12-10. A run the cap killed ends with
  `run-capped: MEMORY CAP HIT` and exit 137: find what grew, don't rerun it as a flake.
  Where the cap can't be set it refuses to start (exit 2); `OPENRIG_GATE_ALLOW_SOFT_CAP=1` overrides that.
  Its temporary files live in memory under `/dev/shm` and count against the cap (`OPENRIG_GATE_TMP_ROOT` moves them).
- **It runs 10 Vitest workers**, not one per core, so timing tests get a CPU (`VITEST_MAX_WORKERS` changes it).
- **A red gate is a real failure**: find its cause and fix it, don't rerun for luck. It isn't merged, and
  `fork/gate-known-failures.json` stays empty (fork/decisions/0006).
- **One gate per machine.** It takes a machine-wide lock and refuses, without waiting, while another gate is running.
  Meanwhile `run-capped.sh` and the pre-push hook don't start (exit 3), because extra load has turned gates red. One to
  three named test files only get a warning. `OPENRIG_BESIDE_GATE=1` overrides both.
- **It needs a clean tree.** OpenRig writes an untracked `CLAUDE.md` into restored seat worktrees, which the gate
  counts as dirty (exit 3), and often an untracked `.mcp.json`. Exclude them, and the verdict folder, once per clone:
  `printf '/CLAUDE.md\n/.mcp.json\n.autopilot/\n' >> "$(git rev-parse --git-common-dir)/info/exclude"`
- **A worktree needs its own install:** `npm ci`, then `npm run build` (see `docs/reference/worktree-builds.md`).
- **Don't let the suite see your seat.** For a narrow run, remove at least
  `TMUX TMUX_PANE OPENRIG_SESSION_NAME OPENRIG_HOME OPENRIG_DB OPENRIG_URL OPENRIG_PORT` (`env -u NAME ...`).

While you work, run the narrowest thing that proves your change, then the gate on the head you will ship. Every
test run goes under a memory cap too: vitest, native tests, `node --test`. From the package folder:

```
../../scripts/run-capped.sh 8G npx vitest run test/<file>.test.ts
```

or from the repository root, `scripts/run-capped.sh 8G node --test scripts/<file>.test.mjs`. Raise 8G only for a run
you know needs it, and never beyond the gate's cap.

A narrow run rarely needs the whole `npm run build`. Every daemon and CLI test loads the built daemon through the shared
setup file, so build `packages/work-rules` and then `packages/daemon` (`npm run build -w <package>`). A CLI test that
starts the CLI's own `dist` also needs `packages/cli`.

A test whose short limit also has to cover its own setup passes here and turns a gate red on a busy machine. Start such a
limit after the setup (`packages/daemon/test/helpers/deadline-on-cue.ts`), or make it generous if it isn't what is tested.
To look for them, with no gate running: `scripts/slow-suites.sh` (whole suites on a few cores),
`node scripts/late-step.mjs` (a pause right after each short timer starts) and `node scripts/stall-run.mjs` (everything a
test started, child processes too, stops for 0.9 s again and again). Each file's header says how to use it.

Enable the pre-push hook once per clone: `git config core.hooksPath .githooks`. It checks the new commits for
Syn's Windows user name, then runs `npm run lint`. Post to GitHub through `node scripts/publish-check.mjs gh ...` (the
`ship-pr` skill, step 3).

## Shipping a change

Use the `ship-pr` skill (`.agents/skills/ship-pr/SKILL.md`): risk tier, pull request body, review, the ship-pr tick,
and the hand-off to operator-agent@kernel. Merge rules are in `.github/ship-pr.json`; changing that file is high risk.
Always tick ship-pr with `--input` from `scripts/ship-pr-state.mjs`: its built-in GitHub adapter can't see the gate.
At the start of each stage (feature, bug fix, unknown cause, tests, commits, pull request body, docs, review, editing
AGENTS.md or a skill), load the skill its "Skills per stage" table names.

## Facts in briefs and reports: checked or unchecked

Someone acts on what you write in a queue row, brief, report, pull request or message to Syn. When it states a fact
about a file, repository or tool, first run the command that would show it wrong, and name that command beside the
fact: "clean clone of fork main (`git status -sb`)". If you didn't run one, write "unchecked" beside it.

- **A file is cut off or incomplete:** `tail` it. Output that stops early is usually your tool's limit, not the file's end.
- **One tool replaces or duplicates another:** run both on a case the old one catches.

## Where things are

- How the code fits together: `ARCHITECTURE.md`, then `docs/as-built/`.
- **Primitives catalog** (read before adding or changing a building block; reuse what exists, read its adrs first):
  [fork/primitives.md](fork/primitives.md)
- Decisions with a "Revisit if": [fork/decisions/](fork/decisions/README.md)
- Changing OpenRig's source, choosing tests, high-risk areas: the `developing-openrig` skill
  (`.agents/skills/developing-openrig/SKILL.md`).
- Checking a running OpenRig without disturbing it: the `control-openrig` skill.
- Friction and cleanup cards: the `friction-log` skill; triage rules in fork/decisions/0004.
- Runbooks: [rollback](fork/runbooks/rollback.md), [move to 0.8.4 and back](fork/runbooks/upgrade-0.8.4.md), [backup and restore](fork/runbooks/backup-restore.md),
  [automations](fork/runbooks/automations.md). Flags: [fork/flags.md](fork/flags.md).

## Two OpenRigs

The OpenRig running your session is a fork build installed from a packed tarball, not this checkout. `rig --version`
names its commit, and `node scripts/check-running-version.mjs <commit>` says whether it contains one. How to tell builds
apart and return to the previous one: [fork/runbooks/rollback.md](fork/runbooks/rollback.md). Never restart or upgrade
it to test a change, and never write to its home (`~/.openrig`). Test with the repository's harnesses, which start a private daemon and tmux server.

## Fork-only files

Kept out of upstream's way so catch-up merges stay simple: `AGENTS.md`, `fork/`, `.githooks/`, `.github/ship-pr.json`,
`.agents/skills/{ship-pr,control-openrig,friction-log}` (with `.claude/skills/` links to them),
`scripts/{check-running-version,backup-openrig,restore-test,ship-pr-state}.mjs` and their tests,
`scripts/gate-clean-env.sh`, `fork/gate-known-failures.json`.
