#!/bin/sh
# Fork only. Runs `npm run gate` without the variables a seat inherits from the OpenRig running it: OPENRIG_* (its
# home, database, URL and port point at the live daemon), RIGGED_*, TMUX* and CLAUDE_CODE_*. With them, tests can read
# or reach the live daemon and fail for reasons that aren't in the code.
#   scripts/gate-clean-env.sh   (verdict: $OPENRIG_GATE_VERDICT, default .autopilot/gate-lane-verdict.json)
# The gate runs under a hard memory cap, swap included (scripts/run-capped.sh; $OPENRIG_GATE_MEMORY_MAX, default
# 16G; a gate peaked at 6.9 GB on 2026-12-10, beside a fleet using about 13 GB of the 31 GB guest): a leaking vitest
# worker grew to 29 GB that day and took WSL down. A run the cap killed ends with
# "run-capped: MEMORY CAP HIT" and exit 137. Where that cap can't be set, the gate doesn't start (exit 2);
# OPENRIG_GATE_ALLOW_SOFT_CAP=1 runs it anyway, with only each Node process's heap capped.
# Its temporary files live in memory (a new folder under $OPENRIG_GATE_TMP_ROOT, default /dev/shm) and count against the
# cap. Hundreds of tests each build a database there, and every migration waits for a disk sync: queue-transfer-staging
# alone took 41 s on disk and 8.5 s in memory (2026-12-22), and in a gate such tests ran into their 20 s limit.
verdict="${OPENRIG_GATE_VERDICT:-.autopilot/gate-lane-verdict.json}"
memory_max="${OPENRIG_GATE_MEMORY_MAX:-16G}"
tmp_root="${OPENRIG_GATE_TMP_ROOT:-/dev/shm}"
require=--require-hard-cap
[ "${OPENRIG_GATE_ALLOW_SOFT_CAP:-}" = 1 ] && require=
for name in $(env | sed -n 's/^\(OPENRIG_[A-Za-z0-9_]*\|RIGGED_[A-Za-z0-9_]*\|TMUX[A-Za-z0-9_]*\|CLAUDE_CODE_[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$name"
done
# Vitest prints no test times when an agent starts it, and gate-slow-tests.mjs needs them. It knows an agent by these
# variables, and Pi by its folder in PATH (std-env's list), which any shell here can have.
unset CLAUDECODE CLAUDE_CODE AI_AGENT CODEX_SANDBOX CODEX_THREAD_ID CURSOR_AGENT
PATH=$(printf %s "$PATH" | tr : '\n' | grep -v '\.pi/agent' | paste -sd: -)
OPENRIG_GATE_VERDICT="$verdict"
export OPENRIG_GATE_VERDICT
# The gate takes the lane itself, and refuses when it's taken; what it runs must not be stopped by its own lock.
export OPENRIG_BESIDE_GATE=1
# The first line binds the log to a commit: scripts/ship-pr-state.mjs reads a log only for its verdict's candidateSha.
echo "gate-clean-env: HEAD $(git rev-parse HEAD)"
# A gate holds a lock on its folder while it runs. A folder without one was left by a killed gate and still uses memory.
for old in "$tmp_root"/openrig-gate.*; do
  [ -d "$old" ] && flock -n "$old" rm -rf "${old:?}"
done
if ! tmp=$(mktemp -d "$tmp_root/openrig-gate.XXXXXX") || ! exec 9<"$tmp" || ! flock -n 9; then
  echo "gate-clean-env: REFUSING to run: can't make the gate's temporary folder in $tmp_root." >&2
  echo "gate-clean-env: OPENRIG_GATE_TMP_ROOT=<folder> puts it elsewhere; on a disk, tests may run into their limits." >&2
  exit 2
fi
trap 'rm -rf "${tmp:?}"' EXIT
# run-capped.sh ends everything the gate started. Waiting for it keeps the folder until nothing writes there any more.
capped=
stop() {
  [ -n "$capped" ] && kill "$capped" 2>/dev/null && wait "$capped"
  exit "$1"
}
trap 'stop 129' HUP
trap 'stop 130' INT
trap 'stop 143' TERM
export TMPDIR="$tmp"
# Why 10: on this 16-core host Vitest starts 15 workers by default. With 15, some task was waiting for a CPU 23% of the
# time and tests ran into their 20 s limits. With 10 it was 3%, two gates in a row were green, neither took longer, and
# about 6 cores stayed free for the fleet (2026-12-22). A caller's own VITEST_MAX_WORKERS wins.
export VITEST_MAX_WORKERS="${VITEST_MAX_WORKERS:-10}"
# In the background, because a trap waits for a foreground command to end. fd 3 gives it this script's input.
{ "$(dirname "$0")/run-capped.sh" $require "$memory_max" node "$(dirname "$0")/gate-slow-tests.mjs" npm run gate <&3 3<&- & } 3<&0
capped=$!
wait "$capped"
code=$?
if [ "$code" = 137 ]; then
  # Files in memory outlive the process that wrote them, so a full folder gets run-capped.sh killed before it can say so.
  echo "gate-clean-env: MEMORY CAP HIT: the gate was killed; its temporary folder held $(du -sh "$tmp" | cut -f1) of the $memory_max cap." >&2
fi
exit "$code"
