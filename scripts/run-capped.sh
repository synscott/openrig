#!/bin/sh
# Fork only. Runs a command under a hard memory cap, swap included, so a leaking test run is killed instead of the
# machine. On this WSL2 host a vitest worker grew to 29 GB and took WSL down for 16 hours (2026-12-10).
#   scripts/run-capped.sh <max> <command> [args...]      e.g. scripts/run-capped.sh 8G npx vitest run test/foo.test.ts
# <max> is a systemd size (200M, 8G). The command runs in its own systemd user scope with MemoryMax=<max> and
# MemorySwapMax=0, and keeps its environment, working directory and output. The exit code is the command's own, or
# 137 with a "MEMORY CAP HIT" line when the cap killed one of its processes: that is a leak to find, not a test to rerun.
# When the command ends, or this script gets HUP, INT or TERM, whatever still runs in the scope is stopped too.
# Without systemd user scopes it warns and caps each Node process's heap instead (NODE_OPTIONS=--max-old-space-size),
# which does not bound the total. With --require-hard-cap before <max>, it refuses instead (exit 2).
# While a gate runs it doesn't start the command (exit 3), or only warns when that names a few test files
# (scripts/beside-gate.mjs). OPENRIG_BESIDE_GATE=1 starts it anyway.
# OPENRIG_RUN_CAPPED_CPUS=<cores> also holds the command to that many CPU cores (scripts/slow-suites.sh).
set -u
require_hard_cap=
if [ "${1:-}" = "--require-hard-cap" ]; then
  require_hard_cap=1
  shift
fi
if [ $# -lt 2 ]; then
  echo "usage: scripts/run-capped.sh [--require-hard-cap] <max, e.g. 8G> <command> [args...]" >&2
  exit 2
fi
max="$1"
shift

if [ -n "${OPENRIG_RUN_CAPPED_SCOPE:-}" ]; then
  # Inside the scope. Not exec: the cgroup's OOM count is read once the command has finished. OOMPolicy=continue
  # (below) keeps this shell alive when the kernel kills the process that outgrew the cap; the default stops the scope.
  unset OPENRIG_RUN_CAPPED_SCOPE OPENRIG_RUN_CAPPED_CPUS
  "$@"
  code=$?
  events="/sys/fs/cgroup$(sed -n 's/^0:://p' /proc/self/cgroup)/memory.events"
  kills=$(awk '$1 == "oom_kill" { print $2 }' "$events" 2>/dev/null)
  if [ "${kills:-0}" -gt 0 ]; then
    echo "run-capped: MEMORY CAP HIT: the $max cap killed $kills process(es) of: $*" >&2
    echo "run-capped: a process outgrew the cap. Find what grew (a leaking test), don't rerun it as a flake." >&2
    exit 137
  fi
  exit "$code"
fi

# Only its own "stop" stops the run: where the check itself can't run, the command still does.
node "$(dirname "$0")/beside-gate.mjs" run-capped "$@"
[ $? = 3 ] && exit 3
# What runs inside has been let through, so a run it starts in turn isn't asked again.
export OPENRIG_BESIDE_GATE=1

# Some daemon tests load the built daemon. Without a build they fail with ENOENT on dist and don't say why.
case " $* " in *vitest*)
  for daemon in packages/daemon ../daemon; do
    if [ -d "$daemon" ] && [ ! -d "$daemon/dist" ]; then
      echo "run-capped: packages/daemon/dist is missing, so tests that load the built daemon will fail. Build first:" >&2
      echo "run-capped:   npm run build -w packages/work-rules && npm run build -w packages/daemon" >&2
    fi
  done ;;
esac

# OpenRig gives seats DBUS_SESSION_BUS_ADDRESS=disabled:, which systemd-run can't connect to. Without the variable it
# finds the user's systemd through XDG_RUNTIME_DIR. The inner `env` gives the command its caller's value back.
if why=$(env -u DBUS_SESSION_BUS_ADDRESS systemd-run --user --scope -q -p MemoryMax=64M true 2>&1); then
  # This shell stays outside the scope, to stop it: a daemon that a test detached outlives the command and its signals.
  unit="run-capped-$$-$(date +%s).scope"
  capped=
  trap 'env -u DBUS_SESSION_BUS_ADDRESS systemctl --user stop "$unit" 2>/dev/null' EXIT
  # The kill is for a systemd-run that has no scope yet: it would make one after the stop.
  trap 'kill "$capped" 2>/dev/null; exit 129' HUP
  trap 'kill "$capped" 2>/dev/null; exit 130' INT
  trap 'kill "$capped" 2>/dev/null; exit 143' TERM
  # In the background, because a trap waits for a foreground command to end. The shell gives a background command no
  # input and makes it ignore INT and QUIT: fd 3 and --default-signal undo that.
  { OPENRIG_RUN_CAPPED_SCOPE=1 env -u DBUS_SESSION_BUS_ADDRESS \
    systemd-run --user --scope -q --unit="$unit" -p TimeoutStopSec=10 -p MemoryMax="$max" -p MemorySwapMax=0 -p OOMPolicy=continue \
    ${OPENRIG_RUN_CAPPED_CPUS:+-p CPUQuota=$((OPENRIG_RUN_CAPPED_CPUS * 100))%} \
    env --default-signal=INT,QUIT ${DBUS_SESSION_BUS_ADDRESS+"DBUS_SESSION_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS"} \
    "$0" "$max" "$@" <&3 3<&- & } 3<&0
  capped=$!
  wait "$capped"
  exit
fi

if [ -n "$require_hard_cap" ]; then
  echo "run-capped: REFUSING to run without the hard $max memory cap: no systemd user scope here ($why)." >&2
  echo "run-capped: a leak could take the machine down. To run a gate anyway: OPENRIG_GATE_ALLOW_SOFT_CAP=1" >&2
  exit 2
fi

mb=$(echo "$max" | awk '/[Gg]$/ { print int($0) * 1024; next } /[Mm]$/ { print int($0); next } { print int($0 / 1048576) }')
echo "run-capped: no systemd user scope here; capping each Node process's heap at ${mb} MB instead (not the total)" >&2
NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=$mb"
export NODE_OPTIONS
exec "$@"
