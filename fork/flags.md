# Flags

A flag here is a `rig config` key (or an environment variable read at startup) used to ship a change dark and turn it
on later. OpenRig has no flag service; a flag only counts as one when it is listed below.

| Flag | Owner | What it switches | Metric that says it works | Remove when |
|---|---|---|---|---|
| none yet | | | | |

## Adding one

1. Prefer no flag: a small change that is safe to merge needs none.
2. Use an existing `rig config` key's pattern (`rig config --help`); a new key also has to pass
   `scripts/check-config-key-parity.test.mjs`, which `npm run gate` runs.
3. Add a row above in the same pull request, with a removal condition someone can check.
4. The weekly legacy reaper (fork/runbooks/automations.md) removes flags whose removal condition holds.
