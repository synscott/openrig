#!/bin/sh
# Fork only. Runs a command under a hard memory cap, swap included, so a leaking test run is killed instead of the
# machine. On this WSL2 host a vitest worker grew to 29 GB and took WSL down for 16 hours (2026-12-10).
#   scripts/run-capped.sh <max> <command> [args...]      e.g. scripts/run-capped.sh 8G npx vitest run test/foo.test.ts
# <max> is a systemd size (200M, 8G). The command runs in its own systemd user scope with MemoryMax=<max> and
# MemorySwapMax=0, and keeps its environment, working directory and output. The exit code is the command's own, or
# 137 with a "MEMORY CAP HIT" line when the cap killed one of its processes: that is a leak to find, not a test to rerun.
# Without systemd user scopes it warns and caps each Node process's heap instead (NODE_OPTIONS=--max-old-space-size),
# which does not bound the total.
set -u
if [ $# -lt 2 ]; then
  echo "usage: scripts/run-capped.sh <max, e.g. 8G> <command> [args...]" >&2
  exit 2
fi
max="$1"
shift

if [ -n "${OPENRIG_RUN_CAPPED_SCOPE:-}" ]; then
  # Inside the scope. Not exec: the cgroup's OOM count is read once the command has finished. OOMPolicy=continue
  # (below) keeps this shell alive when the kernel kills the process that outgrew the cap; the default stops the scope.
  unset OPENRIG_RUN_CAPPED_SCOPE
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

if systemd-run --user --scope -q -p MemoryMax=64M true >/dev/null 2>&1; then
  OPENRIG_RUN_CAPPED_SCOPE=1 exec systemd-run --user --scope -q -p MemoryMax="$max" -p MemorySwapMax=0 -p OOMPolicy=continue "$0" "$max" "$@"
fi

mb=$(echo "$max" | awk '/[Gg]$/ { print int($0) * 1024; next } /[Mm]$/ { print int($0); next } { print int($0 / 1048576) }')
echo "run-capped: no systemd user scope here; capping each Node process's heap at ${mb} MB instead (not the total)" >&2
NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=$mb"
export NODE_OPTIONS
exec "$@"
