# Backup and restore test

What is backed up is the running OpenRig home (`~/.openrig`): the daemon database and the files around it. The code
is on GitHub and needs no backup here.

## Target and schedule

- Target: Syn's Windows-side backup folder, outside the WSL disk (`/mnt/c/Users/<windows user>/openrig-backups`;
  the exact path is in the host notes, not in this public repository).
- How often: daily (Syn, 2026-12-09). **Not scheduled yet**: the setup pull request writes the scripts and this
  runbook only. Scheduling it is a separate change (fork/runbooks/automations.md).

## Back up

```
node scripts/backup-openrig.mjs --target <target>
```

- Safe while the daemon runs: the database is copied with SQLite's online backup API, then integrity-checked.
- Writes `<target>/openrig-<UTC stamp>/`: `openrig.sqlite`, `files.tar.gz` and `manifest.json` (sizes and SHA-256s).
  It never overwrites an existing backup folder.
- Leaves out old backups, logs and runtime sockets, and **credentials** (`secrets/`, `private/`, `authority/`,
  `activity-hook-token`, and `*.token`, `*.key`, `*.pem` files anywhere, such as `a2a/bearer.token`): the target is a
  Windows folder other accounts may read. `--include-secrets` keeps them; that is Syn's call. Without them, a restored
  home needs its credentials set up again.
- Measured on 2026-12-09: about 15 seconds, about 90 MB per backup. Keep a week of daily backups; delete older ones by
  hand until a pruning step exists.

## Restore test (run after every backup, and before relying on one)

```
node scripts/restore-test.mjs --backup <target>/openrig-<stamp>
```

It restores into a new temporary home, never into `~/.openrig`, and checks: the manifest, the archive, the database's
integrity, that every migration in the backup is known to this checkout, and that this checkout's migrations apply to
the restored copy. Exit 0 only if every step passed; the temporary home is removed unless `--keep`.

A failure at `migrations-known` means the backup comes from newer code than this checkout: update the checkout first.

## A real restore

Restoring over a live home replaces the team's state. Don't do it without Syn. The steps: stop the daemon (the
`openrig-upgrade` skill), move the live home aside (never delete it), unpack the backup (`openrig.sqlite` plus
`files.tar.gz`) into a fresh home, set up the credentials the backup left out, start the daemon, and verify as after
a rollback (fork/runbooks/rollback.md).
