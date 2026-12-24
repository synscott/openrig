# Backup and restore test

What is backed up is the running OpenRig home (`~/.openrig`): the daemon database and the files around it. The code
is on GitHub and needs no backup here.

## Target and schedule

- Target: Syn's Windows-side backup folder, outside the WSL disk (`/mnt/c/Users/<windows user>/openrig-backups`;
  the exact path is in the host notes, not in this public repository).
- How often: daily at 12:30 local time, as the Windows scheduled task described in "The scheduled run" below (Syn,
  2026-12-10). Its first two runs passed on 2026-12-09.

## The scheduled run

A Windows scheduled task named "OpenRig backup" runs a PowerShell wrapper, `run-backup.ps1`. The wrapper is kept in
the Windows-side backup folder, not in this repository. This is a Windows task, not OpenRig scheduled work.
operator-agent@kernel looks after it (fork/runbooks/automations.md). Each run does four things:

1. Runs `node scripts/backup-openrig.mjs --target <target>` in WSL, from the checkout at `/home/syn/code/openrig-fork`.
2. Runs `node scripts/restore-test.mjs` on the new backup folder, from the same checkout.
3. Copies the backup folder to a NAS share and checks that the SHA-256 of every copied file matches the local file.
4. Prunes old backups, but only after the copy has been verified and only folders named `openrig-*`. It keeps the
   newest 3 locally and the newest 30 on the NAS.

The wrapper stops a backup after 10 minutes and a restore test after 5, because Windows ends the whole task after 30
minutes without logging anything. A failure is logged and sent to operator-agent as a queue row. Each run starts with a
`STARTED` line: if the line before it is also `STARTED`, the earlier run was cut off, and the new run reports that. A
task that never starts reports nothing until its next run, and then only if it had logged `STARTED`.

To finish a backup made by hand the way the task does (restore test, NAS copy, check, prune), run the wrapper with
`-CopyOnly openrig-<UTC stamp>`. To test the report, run it with `-StagedFailure -ReportTo <your session>`.

**That checkout must stay on `main`.** The task runs the scripts from whatever the checkout holds, and it never pulls
or builds them. Do your own work in a separate worktree (`git worktree add`), and never switch branches in that
checkout. After `main` moves, run `git pull --ff-only` there. If the change touches the daemon's migrations, also run
`npm run build -w packages/work-rules && npm run build -w packages/daemon`: without that build, the restore test fails at `migrations-known` (see below).

When a run fails, check these, in order:

- `backup.log` in the local backup folder, which gets one line per run. An `OK` line names the folder, its size and
  the restore test's result. A `FAILED` line gives the reason. The task exits 0 on success and 1 on failure. It exits
  2 when the backup was made and copied to the NAS but the restore test failed.
- The last run's detail in WSL's `/tmp`. The backup script writes to `/tmp/openrig-backup-last.json` and
  `/tmp/openrig-backup-last.err`, and the restore test writes its steps to `/tmp/openrig-restore-test-last.json`.
  Each run overwrites these files and a WSL restart deletes them, so read them soon after the failure.
- Task Scheduler's history for "OpenRig backup", if the run never started or the wrapper itself could not start.

## Back up

```
node scripts/backup-openrig.mjs --target <target>
```

- Safe while the daemon runs: the database is copied with SQLite's online backup API in one step, then
  integrity-checked. A copy in several steps starts over at every write in between, and on a busy daemon never finishes.
- Writes `<target>/openrig-<UTC stamp>/`: `openrig.sqlite`, `files.tar.gz` and `manifest.json` (sizes and SHA-256s).
  It never overwrites an existing backup folder.
- Leaves out old backups, logs and runtime sockets, and **credentials** at any depth (`secrets/`, `network-secrets/`, `environment-secrets/`, `private/`,
  `authority/`, `activity-hook-token`, `activity-endpoint.json`, `terminal-token`, `auth.json`, `auth-profiles/`, `.credentials.json`, and `*.token`, `*.key`, `*.pem`, `*token.json`, `agent.db*` files,
  such as `a2a/bearer.token` or a nested home's `workspace/<instance>/secrets/`): the target is a Windows folder
  outside WSL's permissions. A folder with one of those names is left out whole even when it holds no credential. `--include-secrets` keeps them:
  use it only for a target inside WSL's permissions, never a Windows folder. Without them, a restored home needs its credentials set up again.
- **Fails closed:** if the finished archive still lists an entry under a credential path or named like a credential
  file, it deletes the partial backup and exits 1. It knows credentials by name only: add a new credential file to
  `SECRET_PATHS` in `scripts/backup-openrig.mjs`.
- Leaves out folders that build tools mark as caches with a `CACHEDIR.TAG` file, such as Cargo's `target/`. After a
  restore, build those again.
- Leaves out `transcripts/` (raw terminal logs: anything pasted into a seat's terminal is in them) unless
  `--include-transcripts`. **Still copied:** `shared-docs/`, `state/`, `refocus/` and `workspace/`, which hold seat
  session content, notes and reports, and whatever a seat wrote there. They are what a restore needs, and they leave
  the WSL disk with the backup.
- Measured on 2026-12-09: about 15 seconds and about 90 MB per backup. The scheduled run prunes old backups itself
  (see above). Backups made by hand outside it are yours to delete.

## Restore test (run after every backup, and before relying on one)

```
node scripts/restore-test.mjs --backup <target>/openrig-<stamp>
```

It restores into a new temporary home, never into `~/.openrig`, and checks: the manifest, the archive, the database's
integrity, that every migration in the backup is known to this checkout, and that this checkout's migrations apply to
the restored copy. Exit 0 only if every step passed; the temporary home is removed unless `--keep`.

A failure at `migrations-known` means the backup comes from newer code than this checkout: update the checkout first.
It also fails there when this checkout's daemon isn't built (`npm run build -w packages/work-rules && npm run build -w packages/daemon`): without its
migrations the restore is unproven, so it is never reported as a pass.

## A real restore

Restoring over a live home replaces the team's state. First take a fresh backup of the live home as it is now
(`scripts/backup-openrig.mjs`, which is safe while the daemon runs), and have a second seat agree. The steps: stop the
daemon (the `openrig-upgrade` skill), move the live home aside (never delete it), unpack the older backup
(`openrig.sqlite` plus `files.tar.gz`) into a fresh home, set up the credentials the backup left out, start the daemon,
and verify as after a rollback (fork/runbooks/rollback.md).
