# Rollback: back to the npm release

Status on 2026-12-09: the fleet runs the npm release `@openrig/cli` **0.7.30** (`rig --version` prints
`0.7.30 (6e5b5072)`). No fork build has been installed yet (Syn, 2026-12-09: not until the ship loop has landed a few
pull requests), so there is nothing to roll back today. This runbook is for the day a fork build becomes the running copy.

## Is the fork build running?

```
node scripts/check-running-version.mjs <merge sha>
```

Exit 0: the running build contains that commit. 1: it is an older fork commit. 2: unknown (unstamped or dirty build,
or a build from outside this history, such as the npm release; that is the answer today).

## Before switching to a fork build (so a rollback is possible)

1. Back up the home: `node scripts/backup-openrig.mjs --target <backup target>` (fork/runbooks/backup-restore.md),
   then `node scripts/restore-test.mjs --backup <the new folder>`. Write down the folder.
2. Note what the fork build will migrate: the restore test reports `pending` migrations. On 2026-12-09, fork `main`
   carried 12 migrations the 0.7.30 database didn't have. Once applied, 0.7.30 runs against a schema it doesn't know.

## Roll back

Follow the `openrig-upgrade` skill ("Agent-led continuity upgrade", then "Rollback is also agent-led"); it owns the
stop, start and verification steps and the cases where you stop and hand back. For this fork, its target runtime is:

```
npm install -g @openrig/cli@0.7.30
```

installed after `rig daemon stop` and before `rig daemon start`, so the old daemon never runs over replaced files.

Which database:

- **No fork migration was applied** (the restore test showed 0 pending, or the fork build never started): keep the
  live database.
- **Fork migrations were applied**: start 0.7.30 against the live database first, and check `rig daemon status`,
  `rig ps --nodes -A --json` and a queue read. Restore the pre-switch backup only if 0.7.30 fails against it; that
  loses everything recorded since the backup, so it is Syn's decision.

## Verify

- `rig --version` prints `0.7.30 (6e5b5072)`.
- `node scripts/check-running-version.mjs` exits 2 with "not in this checkout's history".
- The seat checks from the `openrig-upgrade` skill, step 9, across every rig (`-A`).

Report the result and the backup folder to windows-t3@kernel as a queue row.
