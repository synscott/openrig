# Move the fleet from 0.7.30 (6937d3c3) to the fork's 0.8.4

**Done on 2026-12-23** at 03:15Z, with `0.8.4 (c4d257d9)`. `rig --version` says what runs now. [What happened](#what-happened-on-2026-12-23) has the
details. The steps below are for the next build, and for going back. They include what that install taught us.

The operator seat runs it, after a second seat has read the plan and agreed. It adds to [rollback](rollback.md); it doesn't replace it.

It covers one setup only: the default home (`~/.openrig`), database and port (7433), started by `rig daemon start`. Step 5
checks that. A daemon with another home or database needs its own steps: the backup script copies only
`<home>/openrig.sqlite`.

Run everything in one shell. Set these first:

```
OLD=<commit that runs now>          # in brackets in `rig --version`
NEW=<full commit to install>        # on main, not a pull request head
SRC=~/projects/openrig-install      # a new folder; step 2 makes it
KEEP=~/openrig-builds
```

Look each value up; don't copy it from an earlier install.

## Before the stop (seats keep working)

1. Check that the running build's package is kept. It's the way back:

   ```
   ls -d "$KEEP/$OLD"* && sha256sum "$KEEP/$OLD"*/openrig-cli-*.tgz
   ```

   It must be there, with the checksum written down when it was built. If it isn't, copy it there from the checkout it was built in.
   Then make the new build's folders: `mkdir -p -m 700 "$KEEP/$NEW" "$KEEP/backups"`.
2. Build the new package from `$NEW`, not from a pull request head: `rig --version` shows the commit it was built from.
   Don't build beside a gate.

   ```
   git -C ~/code/openrig-fork worktree add --detach "$SRC" "$NEW"
   cd "$SRC" && git status --short && git rev-parse HEAD      # no changes; prints $NEW
   scripts/run-capped.sh 8G sh -c 'npm ci && npm run build:package && cd packages/cli && npm pack'
   cp packages/cli/openrig-cli-*.tgz "$KEEP/$NEW/" && sha256sum "$KEEP/$NEW"/openrig-cli-*.tgz      # write this down
   ```

   Then install it beside the running build, into `$KEEP/standby`. Seats aren't affected:

   ```
   node scripts/switch-build.mjs prepare "$KEEP/$NEW"/openrig-cli-*.tgz
   ```

   Go on only if it prints `ready:` with `$NEW`'s short commit. Not used on the live install yet: it was written after the 0.8.4 install.
3. Check that this shell installs over the build the daemon runs. Both must name the same folder:

   ```
   npm prefix -g
   ps -o args= -p "$(ss -ltnp | grep '127.0.0.1:7433 ' | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2)"
   ```

   The daemon's path starts with the prefix, then `/lib/node_modules/@openrig/cli/`. If not, stop: the install would go elsewhere.
4. Rebuild the daemon in the checkout the daily backup runs from. After `main` moves to a build with new migrations, the
   backup's restore test otherwise fails with `unknownToThisCheckout`:

   ```
   cd ~/code/openrig-fork && git pull --ff-only && npm ci && npm run build -w packages/work-rules && npm run build -w packages/daemon
   ```

5. Save the running daemon's environment, as in [The daemon's environment](#the-daemons-environment). Stop here if a check fails.
6. Write down what is running: `rig ps --nodes -A --json > "$KEEP/seats-before.json"` and
   `tmux list-panes -a -F '#{session_name} #{pane_pid}' | sort > "$KEEP/panes-before.txt"`.
7. Tell every seat: "`rig` will be down for about two minutes. Don't run `rig up`, `rig start` or `rig daemon start`, even
   though the error text says to. Wait, and try your command again later." A seat that starts the daemon halfway gives it
   that seat's environment, or starts the old build again.

## The switch

Never use `rig down`: it stops the seats.

1. Let a running handover finish first. If the daemon stops during one, only a Claude successor whose launch gave its
   identity can be adopted afterwards (`rig seat handover <seat> --recover --reason "<why>"`); a Codex or other successor has to be
   started again. Then `rig daemon stop`. Go on only if it prints `Daemon stopped` and nothing listens on 7433 (`ss -ltn`).
   If the running build has `--maintenance` (`rig daemon stop --help` shows it), stop with `rig daemon stop --maintenance`.
   `rig up` and `rig start` then say that the daemon is stopped for maintenance instead of starting it. The switch in step 3
   ends that hold. Any other start from a seat needs `--end-maintenance`. If the stop fails,
   the hold stays: repeat the stop, or end the hold with `rig daemon start`, also while the daemon still runs.
2. Back up **after** the stop, so nothing written is missing from it, then test the backup:

   ```
   cd "$SRC"
   B=$(node scripts/backup-openrig.mjs --home ~/.openrig --target "$KEEP/backups" | node -p 'JSON.parse(require("fs").readFileSync(0)).folder')
   echo "$B" && node scripts/restore-test.mjs --backup "$B"
   ```

   Go on only if it prints the new folder and `"ok": true`. If not, start the old build again (step 3's command with `$OLD`; it skips the swap) and stop here. The backup holds private messages: keep it local.
3. Switch and start, in one command:

   ```
   node scripts/switch-build.mjs switch "$NEW" --start "$ENVF"
   ```

   It swaps the two builds in one step, so `rig` is never missing, and puts the old build in `$KEEP/standby`. It then moves
   OpenRig's plugin and skill copies aside, into a new folder in `$KEEP/copies`, and starts the daemon with the environment
   you saved. The new build writes fresh copies at its start; without the move, changed plugin files never reach the
   seats, because fork builds keep upstream's version number. Edits someone made in a plugin or skill copy stop applying
   with the switch; they are kept in that folder in `$KEEP/copies`.

   Go on only if its last line is `the plugin and skill copies are this build's own`. Otherwise:

   - **It stops because a daemon runs or something listens on 7433:** some seat started one. Don't install over it. Run
     the same stop as in step 1, unless it's the daemon of a slow start: then see the next point. If the message says the new build is installed, keep the backup you have: a new one can hold a
     database the new build has changed. Otherwise make the backup again. Then run the same command again; it skips what
     is done.
   - **It says the daemon is still starting:** a long migration may be running. Start nothing, and don't go back yet. Look at
     `~/.openrig/daemon.log`, and ask the address in the message with `curl -s`. `rig daemon status` isn't enough: it doesn't
     say which process answers.
     - Only if the answer has `"status":"ok"` and the process ID from the message, run `rig daemon start`. That finishes this
       start. From a seat, add `--end-maintenance` if the stop was made with `--maintenance`.
     - No such answer, and `ps -p <process ID>` still shows it: wait, and ask again.
     - `ps` no longer shows it: it ended before it was ready. Run the same switch command again. It starts with the
       environment you saved; `rig daemon start` would use your shell's.

     After `rig daemon start`, compare the plugin copy yourself, because the switch hasn't. This must print nothing:
     `diff -rq -x .openrig-vendor-version "$(npm prefix -g)/lib/node_modules/@openrig/cli/daemon/assets/plugins/openrig-core" ~/.openrig/plugins/openrig-core`
   - **It says the build is installed, but didn't start:** read `~/.openrig/daemon.log`, then [go back](#go-back).
   - **The swap itself fails, and no daemon runs:** `npm install -g "$KEEP/$NEW"/openrig-cli-*.tgz` does the swap, with
     `rig` missing for about 30 s. Then run the same command again for the rest.

   Not used on the live install yet. Rehearse it first, with both packages:
   `scripts/run-capped.sh 4G node --import tsx scripts/rollback-drill.mjs <old package> <new package>`, not beside a gate.
4. Tell the seats that `rig` is back.

Codex keeps its own copy of the plugin, in `~/.codex/plugins/cache/openrig/openrig-core/<version>`. The switch doesn't
reach it. OpenRig replaces that copy only when the version differs, and only when a Codex seat starts while no other Codex
seat runs. If the folder there already has the new build's plugin version, Codex seats keep the old files.

## Check that it worked

- `rig --version` shows `$NEW`'s short commit, and `rig daemon status` says running on 7433. `rig --version` reads the
  installed files, so also ask the daemon: `curl -s http://127.0.0.1:7433/healthz | grep -o '"commit":"[^"]*"'` prints `$NEW`.
- `tmux list-panes -a -F '#{session_name} #{pane_pid}' | sort | diff "$KEEP/panes-before.txt" -` prints nothing: every
  seat kept its process.
- `rig ps --nodes -A --json` lists the same seats as `seats-before.json`; a queue read and `rig watchdog list` work.
- `rig config get ui.enabled` prints what it printed before.
- One `rig send` to a seat that expects it arrives.
- The switch compared the plugin and skill copies with the build. If `skills.core_leave_out` is set, it stops at the end and
  names those skills as missing: that's fine.
- Then delete the saved environment: `rm -f "$ENVF"`. Do that after giving up or going back too.

Expected, not faults: the Operator may get one task saying its guidance changed, and a seat can get an old message again,
marked "Recovered queue notification".

**A seat shows detached right after the start:** look at pull request #25 first; the old build doesn't have it. At start,
the daemon now marks a seat detached when tmux answers `server exited unexpectedly` and it finds no matching process.
Seats with a running process are left alone, so check the seat's pane with `tmux list-panes -a` before relaunching anything.
The rehearsal's starts detached none.

## Go back

Start here in either case, in the shell with the variables from the top:

1. **The new build runs:** save its environment again ([how](#the-daemons-environment)), then stop it as in step 1 of
   [the switch](#the-switch). Go on only if it prints `Daemon stopped`. A build from before `--maintenance` doesn't know
   the hold and starts anyway.

   **The new build doesn't run:** skip that. Use the environment you saved before the switch. `echo "$ENVF"` must still name
   that file; in a new shell, set it to the newest `$KEEP/env.*/daemon-env.bin`.
2. Check that nothing listens on 7433 (`ss -ltn`).
3. While the old build is still in `$KEEP/standby`:

   ```
   cd "$SRC" && node scripts/switch-build.mjs switch "$OLD" --start "$ENVF"
   ```

   The same command as going forward: the old build also writes its own plugin and skill copies. If the old build isn't in
   standby any more, run `npm install -g "$KEEP/$OLD"*/openrig-cli-*.tgz` first, then this command.
4. Run the checks above, with `$OLD`'s commit.

This keeps the live database, so nothing is replaced with an older copy. It has only been tried on a copy, where the old
build:

- started on the upgraded database, and the integrity check passed;
- listed the same rigs, seats, queue rows and watchdogs, and read one queue row that 0.8.4 had written;
- created, claimed and closed one queue row, and sent one message to a stand-in seat.

That doesn't show that the old build understands or keeps everything 0.8.4 writes, or that it can run the fleet for days.
Upstream calls this route "not established". Use it to get back to work, then plan the next step.

Restore the backup only if the old build fails on the live database. Everything written after the backup is then lost
(queue rows, messages, notes), so have a second seat agree first. This restore wasn't rehearsed. With the daemon stopped and nothing
listening on 7433, move the live `openrig.sqlite`, `-wal` and `-shm` aside, don't delete them, and copy the backup's
`openrig.sqlite` in their place.

## The daemon's environment

A daemon started from a seat's shell takes on that seat's `OPENRIG_*` and `CLAUDE_*` variables. Start it with the previous
daemon's environment instead. Save that **while the daemon still runs**. It can hold secrets, so it goes into a new private
folder:

```
PID=$(ss -ltnp | grep '127.0.0.1:7433 ' | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2)
if [ -z "$PID" ]; then echo "NOT SAVED: no daemon on 7433. ENVF is still: ${ENVF:-not set}"
else
  F=$(mktemp -d "$KEEP/env.XXXXXX")/daemon-env.bin
  (umask 077; cat "/proc/$PID/environ" > "$F"); test -s "$F" && ENVF=$F && echo "saved: $ENVF" || echo "NOT SAVED: stop here"
fi
```

The start drops the `OPENRIG_*` settings, because the new daemon sets its own. That is only right when they are the
defaults. This must print nothing before you stop the daemon; the switch checks it too:

```
tr '\0' '\n' < "$ENVF" | grep -E '^(OPENRIG|RIGGED)_' | grep -vxE "OPENRIG_(PORT=7433|DB=$HOME/.openrig/openrig.sqlite|HOME=$HOME/.openrig|DAEMON_STATE_BY_LAUNCHER=1|TRANSCRIPTS_ENABLED=true|TRANSCRIPTS_PATH=$HOME/.openrig/transcripts)" | cut -d= -f1
```

A name it prints is a setting the restart would lose. If the daemon needs it, add `--keep <name>` to the switch command. A
seat's own setting, such as `OPENRIG_SESSION_NAME`, means the daemon was started from a seat's shell: stop, and work out a
clean environment first.

To start the daemon this way without a switch, run the switch command with the commit that is already installed. It skips the
swap, and moves the copies aside so the build writes its own again.

## Before joining a network

- Ask whoever runs the hub whether it is ready for OpenRig 0.8.2 or later.
- This machine's network ID is `selfHostId` in `curl -s http://127.0.0.1:7433/healthz`. Keep it out of this public repository.
- On a network you own, if your account lists this machine as your own computer, enrolling also shares the fleet
  inventory by default: machines, rigs, seats, runtimes, states and last activity, every 5 minutes. To stop it:
  `rig network sharing <network> off`. The first upload may already have gone out by then.
- Enrolling sends this computer's host name. To send another name: `rig config set host.name <name>` first.
- A connected seat's name needs exactly one dash before the `@`, with only lowercase letters and digits around it.
  `dev-build@myrig` fits; `dev-build-two@myrig` doesn't.

## Turn Studio on

A separate step, after the checks: `rig config set ui.enabled true`, then stop and start the daemon again, because the
setting is read once at start. Studio then adds daily Press reminders for team leads. Look at them with `rig watchdog list`
and stop the ones nobody wants. Studio has no sign-in: any program on this PC can use it as you.

## What happened on 2026-12-23

- The operator seat ran the steps. The service was down for 78 seconds: stop at 03:13:53Z, the backup and its
  restore test 41 s, the install 31 s, the start 5 s.
- Every seat kept its process, none showed as detached, and all 22 seats read back.
- One thing differed from the steps: the daemon was started with the old daemon's environment (now [its own section](#the-daemons-environment)).
- Studio was then turned on. It added 8 reminders, and the operator seat stopped 4. The rehearsal had said 5, because it
  stopped looking 15 seconds after the start.
- Going back wasn't needed, so it is still only rehearsed.

## What the rehearsal showed (2026-12-23)

On a copy of the live home and database, with no network and 22 stand-in seats, going from 6937d3c3 to 99c191c54, whose
packaged code is identical to c4d257d9b (`git diff` shows one gate test) and back:

- All 22 seats kept their processes both ways. Apart from the two recovered messages, nothing was typed into them.
- Rigs, seats, queue rows and watchdogs read back, and the database's integrity check passed.
- `rig send` reached a seat on 0.8.4, and on the old build before and after.
- Every installed file that running seats were using is still in the new package.

Not shown: real Claude, Codex or Antigravity sessions; relaunching a seat on 0.8.4; the global `npm install`; more than
about two minutes of running on either build.
