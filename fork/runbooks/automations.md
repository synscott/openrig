# Automations

Actions is off (fork/decisions/0002), so automations run as OpenRig scheduled work, never as a GitHub workflow.
OpenRig scheduled work is a watchdog or timer that puts a queue row in front of a seat. Each automation, once it exists,
opens at most one pull request per run and never merges. That pull request goes through the ship loop like any other
change.

## Scheduled

| Automation | When | What a run does | Owner |
|---|---|---|---|
| Backup (first) | Daily, 12:30 local | `backup-openrig.mjs`, then `restore-test.mjs` on the new folder, then a NAS copy with a hash check (fork/runbooks/backup-restore.md) | windows-t3@kernel and Syn |

The backup is the exception to the rule above. It is a **Windows scheduled task** ("OpenRig backup"), not OpenRig
scheduled work (Syn approved, 2026-12-10). It opens no pull requests and puts no queue row in front of a seat. A
failed run is written to `backup.log` in the backup folder, and no one is woken. It runs the scripts from the checkout at `/home/syn/code/openrig-fork`, so that checkout stays
on `main`. To stop it, disable the task in Windows Task Scheduler. That is windows-t3's or Syn's call.

## Not scheduled yet

| Automation | When | What a run does | Owner |
|---|---|---|---|
| Friction sweep (next) | Daily | Takes the highest-priority open `friction` row without `needs-decision`, fixes it in one pull request or closes it with a note | main-lead routes, an implementer seat fixes |
| Docs freshness | Daily, skipped with no commits in 24 h | Fixes `AGENTS.md`, `fork/` and skill text that recent commits made stale | to decide |
| Test pruning | Daily, skipped with no commits in 24 h | Removes redundant or flaky tests while keeping behaviour covered | to decide |
| Legacy reaper | Weekly | Removes expired flags (fork/flags.md) and `Cleanup:` rows whose "ready when" holds | to decide |

## Turning one on

1. Wait until the ship loop has landed a few pull requests by hand (Syn, 2026-12-09); the friction rows are held by
   windows-t3@kernel until then.
2. Add one automation at a time, as its own pull request, starting with the friction sweep. Describe the schedule as
   OpenRig work (`rig watchdog --help`, `rig workflow --help` on the running binary) and how to stop it.
3. After its first few runs, check that each produced at most one pull request and filed friction for anything it
   could not do.
