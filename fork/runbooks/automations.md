# Automations

Actions is off (fork/decisions/0002), so automations run as OpenRig scheduled work: a watchdog or timer that puts a
queue row in front of a seat, never a GitHub workflow. None is scheduled by the setup pull request. Each one, when it
exists, opens at most one pull request per run, through the ship loop like any other change, and never merges.

| Automation | When | What a run does | Owner |
|---|---|---|---|
| Friction sweep (first) | Daily | Takes the highest-priority open `friction` row without `needs-decision`, fixes it in one pull request or closes it with a note | main-lead routes, an implementer seat fixes |
| Backup | Daily | `backup-openrig.mjs`, then `restore-test.mjs` on the new folder; files friction if either fails | to decide |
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
