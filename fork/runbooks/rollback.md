# Rollback: back to the previous fork build

The fleet runs a **fork build**, not the npm release. Since 2026-12-23 `rig --version` prints `0.8.4 (c4d257d9)`: fork
`main` at pull request #49. The build before it was `0.7.30 (6937d3c3)`, and its tarball is kept in
`~/openrig-builds/6937d3c3/`. Between those two builds there are 26 migrations: go back with
[the 0.8.4 runbook](upgrade-0.8.4.md#go-back).

Rolling back means installing the previous fork build's tarball again. Going back to the npm release is the last resort, under [Back to the npm release](#back-to-the-npm-release).

Fork builds on the same OpenRig release report the same version. Only the commit in brackets tells them apart.

## Is a fork build running, and which one?

```
node scripts/check-running-version.mjs <commit>
```

Run it from a checkout of this repository that has fetched `main`.

- Exit 0: the running build is `<commit>` or contains it.
- Exit 1: the running build is a commit in this history that doesn't contain `<commit>`: an older build, or one on
  another branch.
- Exit 2: unknown. The build is unstamped or dirty, or it isn't in this history, such as the npm release.

## Before switching to a new fork build

1. Keep the tarball of the build that runs now, in a folder named for its commit. Packing writes
   `openrig-cli-<version>.tgz`, so the next build on the same OpenRig release overwrites the previous one:

   ```
   mkdir -p ~/openrig-builds/<running commit>
   cp <its tarball> ~/openrig-builds/<running commit>/
   sha256sum ~/openrig-builds/<running commit>/openrig-cli-*.tgz
   ```

   On 2026-12-10 the tarball for `0dcfc208` was `~/openrig-stage/openrig-cli-0.7.30.tgz` (SHA-256 `f7d95199…`), and
   the tarball for `6937d3c3` was `packages/cli/openrig-cli-0.7.30.tgz` in the build worktree `~/code/openrig-run`.
2. Back up the home: `node scripts/backup-openrig.mjs --target <backup target>`
   ([backup and restore](backup-restore.md)). Then run `node scripts/restore-test.mjs --backup <the new folder>` and
   write down the folder. Run the restore test from a checkout of the new build with a built daemon
   (`npm run build -w packages/work-rules && npm run build -w packages/daemon`). Without the build, the step `migrations-known` fails.
3. Read the restore test's `pending` count. It is the number of migrations the new build will apply to the live
   database. Once they are applied, the old build runs against a schema it doesn't know. Between `0dcfc208` and
   `6937d3c3` the count was 0.

4. Rehearse the move and the way back with both tarballs, on a private daemon and home. Use a checkout with its packages
   installed (`npm ci`), and don't run it beside a gate:

   ```
   scripts/run-capped.sh 4G node --import tsx scripts/rollback-drill.mjs <running build's tarball> <new build's tarball>
   ```

   Go on only if it prints `DRILL PASSED`. The top of the script says what it checks and what it doesn't. Not run on real
   builds yet.

## Roll back

Follow the `openrig-upgrade` skill ("Agent-led continuity upgrade", then "Rollback is also agent-led"). It owns the stop,
start and verification steps, and the cases where you stop and hand back. For this fork, the steps are:

1. While the daemon still runs, save its environment ([how](upgrade-0.8.4.md#the-daemons-environment)).
2. Run `rig daemon stop`. Check that the listener on 7433 and the daemon process are gone.
3. Install the previous build: `npm install -g ~/openrig-builds/<previous commit>/openrig-cli-<its version>.tgz`.
   Install after the stop and before the start, so the old daemon never runs over replaced files.
   If the previous build is still in `~/openrig-builds/standby`, `node scripts/switch-build.mjs switch <previous commit>`
   does this in one step instead, without `rig` going missing. Run it from a checkout of this repository that has the script.
   If the switch to the newer build moved the plugin and skill copies aside, [put them back](upgrade-0.8.4.md#go-back) before the start.
4. Start the daemon with the saved environment (same section). A plain `rig daemon start` from a seat's shell would give
   the daemon that seat's identity.

In the drill, a stub seat's pane process kept the same pid through the stop, the install and the start, both ways.
That shows a daemon switch doesn't relaunch a seat. Check real seats with the step 9 checks below.

Pick the database:

- **The restore test showed 0 pending, or the new build never started:** keep the live database.
- **The new build applied migrations:** start the previous build against the live database first. Check
  `rig daemon status`, `rig ps --nodes -A --json` and a queue read. Restore the pre-switch backup only if the previous
  build fails against the live database. A restore loses everything recorded since the backup, so back up the live
  database first, and have a second seat agree.
  The drill didn't exercise this case: no migrations separate the two builds it used. The
  [0.8.4 rehearsal](upgrade-0.8.4.md#go-back) did, on a copy.

If no tarball was kept, rebuild one from the commit in the build worktree: check out the commit, run `npm ci` and
`npm run build:package`, then run `npm pack` in `packages/cli`. `build:package` assembles the daemon, UI and TUI
into `packages/cli` and stamps the commit. A plain `npm run build` doesn't, and its tarball isn't installable as a
fork build. The fleet's tarballs were built this way, but nobody has tested a rebuilt tarball in a rollback yet.

## Verify

- `rig --version` prints `<its version> (<previous commit>)`.
- `node scripts/check-running-version.mjs <previous commit>` exits 0.
- `node scripts/check-running-version.mjs <commit you rolled back from>` exits 1.
- `rig daemon status` reports the daemon running on 7433.
- The seat checks from the `openrig-upgrade` skill, step 9, pass across every rig (`-A`).

Report the result, the build you are back on and the backup folder to operator-agent@kernel as a queue row.

## Back to the npm release

Use this path only when no earlier fork build is usable. Follow the same steps with `npm install -g @openrig/cli@0.7.30`
as the install. The npm release prints `0.7.30 (6e5b5072)` and doesn't know the fork's migrations: on 2026-12-09, fork
`main` already carried 12 that it lacks. The database rules above apply. Afterwards
`node scripts/check-running-version.mjs` exits 2 with "not in this checkout's history".

## Drill record

On 2026-12-10, dev-build@workshop installed `0dcfc208`, moved to `6937d3c3` and rolled back to `0dcfc208`, using
copies of the fleet's own tarballs. The drill ran the stop, install and start sequence on a private daemon, tmux
socket and home from the repository's hermetic scaffold (`packages/daemon/test/helpers/hermetic-env.ts`). Each build
went into a private npm prefix, and the daemon listened on a random port. After the rollback, the daemon served on
`0dcfc208`, a queue row written on each build read back, and the stub seat's pane kept its pid. The drill didn't
exercise the `~/openrig-builds` step, a global install, the checks on port 7433, a rollback after migrations, or the
live fleet. The transcript is in the pull request that added this section.
