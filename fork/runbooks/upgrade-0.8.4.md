# Move the fleet from 0.7.30 (6937d3c3) to the fork's 0.8.4

**Done on 2026-12-23**: `0.8.4 (c4d257d9)` has run since 03:15Z. [What happened](#what-happened-on-2026-12-23) has the
details. The steps below include what that install taught us. Use them for the next build with new migrations, and for going back.

The operator seat runs it, after a second seat has read the plan and agreed. It adds to [rollback](rollback.md); it doesn't replace it.

It covers one setup only: the default home (`~/.openrig`), database and port (7433), started by `rig daemon start`. Step 6
checks that. A daemon with another home or database needs its own steps: the backup script copies only
`<home>/openrig.sqlite`.

Run everything in one shell. Set these first:

```
OLD=6937d3c3
NEW=c4d257d9bc4fe8c91709a0ed84db1e29b111eff0      # pull request #49 merged
SRC=~/projects/openrig-084-install                 # made in "Before the stop", step 2
KEEP=~/openrig-builds
```

## Before the stop (seats keep working)

1. Keep the running build's package:

   ```
   mkdir -p -m 700 "$KEEP" && mkdir -p -m 700 "$KEEP/$OLD" "$KEEP/$NEW" "$KEEP/backups"
   cp ~/code/openrig-run/packages/cli/openrig-cli-0.7.30.tgz "$KEEP/$OLD/"
   sha256sum "$KEEP/$OLD/openrig-cli-0.7.30.tgz"
   ```

   The sum must be `72e302dcb3dfb4f3e38d5dd98e19c76b2b80d06b778939c32e23abe88de59a0a`. Its files matched the installed
   build on 2026-12-23.
2. Build the new package from `$NEW`, not from a pull request head: `rig --version` shows the commit it was built from.
   Don't build beside a gate.

   ```
   git -C ~/code/openrig-fork worktree add --detach "$SRC" "$NEW"
   cd "$SRC" && git status --short && git rev-parse HEAD      # no changes; prints $NEW
   scripts/run-capped.sh 8G sh -c 'npm ci && npm run build:package && cd packages/cli && npm pack'
   cp packages/cli/openrig-cli-*.tgz "$KEEP/$NEW/"
   ```

   Then install it beside the running build, into `$KEEP/standby`. Seats aren't affected:

   ```
   node scripts/switch-build.mjs prepare "$KEEP/$NEW"/openrig-cli-*.tgz
   ```

   Go on only if it prints `ready:` with `$NEW`'s short commit. Not used on the live install yet: it was written after the 0.8.4 install.
3. Turn Studio off with the **old** build. 0.8 turns it on by default, and it then registers daily writing reminders
   for team leads. Decided on 2026-12-23: keep it off.

   ```
   rig config set ui.enabled false
   grep -A3 '"ui"' ~/.openrig/config.json      # the value must be in the file, not only the default
   ```

   In the rehearsal 0.8.4 kept the value and added no reminders. With Studio on, 5 appeared within 15 seconds.
4. Check that this shell installs over the build the daemon runs. Both must name the same folder:

   ```
   npm prefix -g
   ps -o args= -p "$(ss -ltnp | grep '127.0.0.1:7433 ' | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2)"
   ```

   The daemon's path starts with the prefix, then `/lib/node_modules/@openrig/cli/`. If not, stop: the install would go elsewhere.
5. Rebuild the daemon in the checkout the daily backup runs from. After `main` moves to a build with new migrations, the
   backup's restore test otherwise fails with `unknownToThisCheckout`:

   ```
   cd ~/code/openrig-fork && git pull --ff-only && npm ci && npm run build -w packages/work-rules && npm run build -w packages/daemon
   ```

6. Save the running daemon's environment, as in [The daemon's environment](#the-daemons-environment). Stop here if a check fails.
7. Write down what is running: `rig ps --nodes -A --json > "$KEEP/seats-before.json"` and
   `tmux list-panes -a -F '#{session_name} #{pane_pid}' | sort > "$KEEP/panes-before.txt"`.

## The switch

Never use `rig down`: it stops the seats.

1. `rig daemon stop`. Go on only if it prints `Daemon stopped` and nothing listens on 7433 (`ss -ltn`).
2. Back up **after** the stop, so nothing written is missing from it, then test the backup:

   ```
   cd "$SRC"
   B=$(node scripts/backup-openrig.mjs --home ~/.openrig --target "$KEEP/backups" | node -p 'JSON.parse(require("fs").readFileSync(0)).folder')
   echo "$B" && node scripts/restore-test.mjs --backup "$B"
   ```

   Go on only if it prints the new folder and `"ok": true`. If not, start the old build again and stop here. The backup holds private messages: keep it local.
3. `node scripts/switch-build.mjs switch "$NEW"`
   It swaps the two builds in one step, so `rig` is never missing, and puts the old build in `$KEEP/standby`. It refuses
   while the daemon runs, and puts the old build back if the new one doesn't answer. A seat's `rig` command still fails
   until the daemon is back up, so tell the seats first.
   If the script fails, `npm install -g "$KEEP/$NEW"/openrig-cli-*.tgz` does the same job, with `rig` missing for about 30 s.
4. Move OpenRig's copies of its plugin and skills aside, so the new build writes fresh ones when it starts. The daemon
   replaces a copy only when the version number goes up, and fork builds keep upstream's number. Without this step,
   changed plugin files never reach the seats:

   ```
   (cd ~ && for d in .openrig/plugins/openrig-core $(ls .claude/skills/*/.openrig-vendor-version .agents/skills/*/.openrig-vendor-version | xargs -n1 dirname); do
     mkdir -p "$KEEP/$OLD/copies/$(dirname "$d")" && mv -T "$d" "$KEEP/$OLD/copies/$d" && echo "moved $d"; done)
   ```

   Do it right before the start: running Claude seats load their hooks from that folder, and the hooks fail while it's
   gone. It moves only skill folders OpenRig marked as its own. Not used on the live install yet.
5. Start the daemon with the command in [The daemon's environment](#the-daemons-environment). It took about 5 s,
   including the 26 migrations.

Codex keeps its own copy of the plugin, in `~/.codex/plugins/cache/openrig/openrig-core/<version>`. The step above doesn't
reach it. OpenRig replaces that copy only when the version differs, and only when a Codex seat starts while no other Codex
seat runs. If the folder there already has the new build's plugin version, Codex seats keep the old files.

## Check that it worked

- `rig --version` shows `$NEW`'s short commit, and `rig daemon status` says running on 7433.
- `tmux list-panes -a -F '#{session_name} #{pane_pid}' | sort | diff "$KEEP/panes-before.txt" -` prints nothing: every
  seat kept its process.
- `rig ps --nodes -A --json` lists the same seats as `seats-before.json`; a queue read and `rig watchdog list` work.
- `rig config get ui.enabled` prints `false`.
- One `rig send` to a seat that expects it arrives.
- `diff -rq "$(npm prefix -g)/lib/node_modules/@openrig/cli/daemon/assets/plugins/openrig-core" ~/.openrig/plugins/openrig-core`
  prints nothing, unless `skills.core_leave_out` is set: then it names only those skills.
- Then delete the saved environment: `rm -f "$ENVF"`. Do that after giving up or going back too.

Expected, not faults: the Operator may get one task saying its guidance changed, and a seat can get an old message again,
marked "Recovered queue notification".

**A seat shows detached right after the start:** look at pull request #25 first; the old build doesn't have it. At start,
the daemon now marks a seat detached when tmux answers `server exited unexpectedly` and it finds no matching process.
Seats with a running process are left alone, so check the seat's pane with `tmux list-panes -a` before relaunching anything.
The rehearsal's starts detached none.

## Go back

1. Save the running daemon's environment again ([how](#the-daemons-environment)), while it still runs.
2. `rig daemon stop`. Go on only if it prints `Daemon stopped` and nothing listens on 7433 (`ss -ltn`).
3. `node scripts/switch-build.mjs switch "$OLD"` from `$SRC`, while the old build is still in `$KEEP/standby`. Otherwise
   `npm install -g "$KEEP/$OLD/openrig-cli-0.7.30.tgz"`.
4. Put the old build's copies back, if the switch moved them:

   ```
   (cd "$KEEP/$OLD/copies" && for d in .openrig/plugins/openrig-core $(ls -d .claude/skills/* .agents/skills/*); do
     mkdir -p "$KEEP/$NEW/copies/$(dirname "$d")" && { [ ! -e ~/"$d" ] || mv -T ~/"$d" "$KEEP/$NEW/copies/$d"; } && mv -T "$d" ~/"$d" && echo "put back $d"; done)
   ```
5. Start it with the saved environment, then run the checks above, with `rig --version` showing `6937d3c3`.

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
ENVF=$(mktemp -d "$KEEP/env.XXXXXX")/daemon-env.bin
(umask 077; cat "/proc/${PID:?no daemon on 7433}/environ" > "$ENVF"); test -s "$ENVF" && echo saved || echo "NOT SAVED: stop here"
```

The start command drops the `OPENRIG_*` settings, because the new daemon sets its own. That is only right when they are the
defaults. This must print nothing:

```
tr '\0' '\n' < "$ENVF" | grep -E '^(OPENRIG|RIGGED)_' | grep -vxE "OPENRIG_(PORT=7433|DB=$HOME/.openrig/openrig.sqlite|HOME=$HOME/.openrig|DAEMON_STATE_BY_LAUNCHER=1|TRANSCRIPTS_ENABLED=true|TRANSCRIPTS_PATH=$HOME/.openrig/transcripts)" | cut -d= -f1
```

A name it prints is a setting the restart would lose: stop, and work out how to keep it.

After the stop and the install, start the daemon:

```
python3 -c 'import os,subprocess,sys; e=dict(x.split(b"=",1) for x in open(sys.argv[1],"rb").read().split(b"\0") if b"=" in x); sys.exit(subprocess.run([sys.argv[2],"daemon","start"],cwd=os.path.expanduser("~"),env={k:v for k,v in e.items() if not k.startswith((b"OPENRIG_",b"RIGGED_"))}).returncode)' "$ENVF" "$(npm prefix -g)/bin/rig"
```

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
