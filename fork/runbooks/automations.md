# Automations

Actions is off (fork/decisions/0002), so automations run as OpenRig scheduled work, never as a GitHub workflow.
OpenRig scheduled work is a watchdog job that wakes a seat with a message. Each automation, once it exists, opens at
most one pull request per run and never merges. That pull request goes through the ship loop like any other change.

## Scheduled

| Automation | When | What a run does | Owner |
|---|---|---|---|
| Backup (first) | Daily, 12:30 local | `backup-openrig.mjs`, then `restore-test.mjs` on the new folder, then a NAS copy with a hash check (fork/runbooks/backup-restore.md) | operator-agent@kernel |
| Friction and cleanup sweep | Weekly, Thursdays about 22:24Z | Lists the open `friction` and `cleanup` rows, closes the ones already fixed, notes a short summary on main-lead's backlog, and routes the highest row to an implementer if a seat is free. Opens no pull request | main-lead@openrig-maintenance |

The backup is the exception to the rule above. It is a **Windows scheduled task** ("OpenRig backup"), not OpenRig
scheduled work (Syn approved, 2026-12-10). It opens no pull requests. A failed run, or one that takes
too long, is written to `backup.log` in the backup folder and puts a queue row in front of operator-agent. It runs the scripts from the checkout at `/home/syn/code/openrig-fork`, so that checkout stays
on `main`. operator-agent looks after it. An OpenRig command can't stop it: disable
the task in Windows Task Scheduler.

### Friction and cleanup sweep

The sweep is watchdog job `01M9H0WBFBF694B4H1ZV59BQGQ` on the live daemon: a `periodic-reminder` with an interval of
604800 seconds. The spec, including the exact message main-lead receives, is
[fork/automations/weekly-friction-sweep.yaml](../automations/weekly-friction-sweep.yaml).

- **First run:** one interval after registration (2026-12-10T22:23:46Z), so 2026-12-17 about 22:24Z.
- **Who registered it:** dev-merge@workshop. A job that one seat registers to wake another seat survives a handover of
  either seat (docs/reference/keeping-a-watch.md, "Registered watchdog jobs").
- **What a run leaves behind:** a note on main-lead's backlog with the open counts by priority, the rows closed and the
  three highest-priority open rows. operator-agent@kernel hears about it only if something is broken now.

Check it:

```
rig watchdog status 01M9H0WBFBF694B4H1ZV59BQGQ
```

Stop it:

```
rig watchdog stop 01M9H0WBFBF694B4H1ZV59BQGQ
```

A stopped job can't be restarted. To schedule the sweep again, register a new job from the spec, then update the job
id here:

```
rig watchdog register --spec fork/automations/weekly-friction-sweep.yaml --policy periodic-reminder \
  --target-session main-lead@openrig-maintenance --interval-seconds 604800 --registered-by <your session>
```

To change the message or the interval, use `rig watchdog update`, and change the spec file in the same pull request.

## Not scheduled yet

| Automation | When | What a run does | Owner |
|---|---|---|---|
| Friction fix | Daily | Takes the highest-priority open `friction` row without `needs-decision`, fixes it in one pull request or closes it with a note | main-lead routes, an implementer seat fixes |
| Docs freshness | Daily, skipped with no commits in 24 h | Fixes `AGENTS.md`, `fork/` and skill text that recent commits made stale | to decide |
| Test pruning | Daily, skipped with no commits in 24 h | Removes redundant or flaky tests while keeping behaviour covered | to decide |
| Legacy reaper | Weekly | Removes expired flags (fork/flags.md) and `Cleanup:` rows whose "ready when" holds | to decide |

The upstream catch-up stays manual (Syn, 2026-12-10).

## Turning one on

1. Add one automation at a time, as its own pull request. Describe the schedule as OpenRig work (`rig watchdog --help`,
   `rig workflow --help` on the running binary) and how to stop it. Keep its spec under `fork/automations/`.
2. Fire it once by hand before you ship, and link the row it produced in the pull request.
3. After its first few runs, check that each produced at most one pull request and filed friction for anything it
   could not do.
