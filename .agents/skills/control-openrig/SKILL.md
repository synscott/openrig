---
name: control-openrig
description: "Use when you need to check what OpenRig is actually doing without disturbing it: which build is running, whether the daemon and seats are healthy, or proving a change in this checkout on a private daemon before shipping it. Not for operating or upgrading the live fleet (openrig-skills, openrig-upgrade)."
---

# Check OpenRig without disturbing it

Two OpenRigs are in play (`AGENTS.md`): the running one, which hosts your session and the fleet, and this checkout.
Read the running one; prove changes on a private one. Never restart, upgrade or write to the running one's home.

## The running OpenRig (read only)

| Question | Command |
|---|---|
| Which build runs | `rig --version` (`<semver> (<shortsha>)`) |
| Does it contain a commit | `node scripts/check-running-version.mjs <sha>` (0 yes, 1 older fork build, 2 unknown or not a fork build) |
| Is the daemon up | `rig daemon status` |
| Is the host set up right | `rig doctor` |
| Seats across every rig | `rig ps --nodes -A --json` |
| One seat's screen | `rig capture <session>` (a glance, not a watch) |
| Health findings | `rig health --json` |
| Would a seat restore | `rig restore-check` |

## Proving a change in this checkout

1. `npm ci` in the worktree, then `npm run build`.
2. Narrow tests in the package you changed, with the seat removed from the environment:
   `env -u TMUX -u TMUX_PANE -u OPENRIG_SESSION_NAME -u OPENRIG_HOME -u OPENRIG_DB -u OPENRIG_URL -u OPENRIG_PORT npx vitest run test/<file>.test.ts`.
3. Behaviour through the real CLI, daemon, tmux and SQLite on a private daemon: the stub-agent scenarios
   (`docs/as-built/test-layers.md`, `ARCHITECTURE.md` "A scenario"). They start their own daemon and tmux server.
   Required for a change to an artery (`docs/as-built/arteries.md`).
4. The gate on the head (`AGENTS.md`).

In the pull request's Testing section, say which you ran and what each proved: a stub proves OpenRig's plumbing, not
how Claude Code or Codex behave.
