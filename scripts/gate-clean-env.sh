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
verdict="${OPENRIG_GATE_VERDICT:-.autopilot/gate-lane-verdict.json}"
memory_max="${OPENRIG_GATE_MEMORY_MAX:-16G}"
require=--require-hard-cap
[ "${OPENRIG_GATE_ALLOW_SOFT_CAP:-}" = 1 ] && require=
for name in $(env | sed -n 's/^\(OPENRIG_[A-Za-z0-9_]*\|RIGGED_[A-Za-z0-9_]*\|TMUX[A-Za-z0-9_]*\|CLAUDE_CODE_[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$name"
done
OPENRIG_GATE_VERDICT="$verdict"
export OPENRIG_GATE_VERDICT
# The first line binds the log to a commit: scripts/ship-pr-state.mjs reads a log only for its verdict's candidateSha.
echo "gate-clean-env: HEAD $(git rev-parse HEAD)"
exec "$(dirname "$0")/run-capped.sh" $require "$memory_max" npm run gate
