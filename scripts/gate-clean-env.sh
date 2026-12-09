#!/bin/sh
# Fork only. Runs `npm run gate` without the variables a seat inherits from the OpenRig running it: OPENRIG_* (its
# home, database, URL and port point at the live daemon), RIGGED_*, TMUX* and CLAUDE_CODE_*. With them, tests can read
# or reach the live daemon and fail for reasons that aren't in the code.
#   scripts/gate-clean-env.sh   (verdict: $OPENRIG_GATE_VERDICT, default .autopilot/gate-lane-verdict.json)
verdict="${OPENRIG_GATE_VERDICT:-.autopilot/gate-lane-verdict.json}"
for name in $(env | sed -n 's/^\(OPENRIG_[A-Za-z0-9_]*\|RIGGED_[A-Za-z0-9_]*\|TMUX[A-Za-z0-9_]*\|CLAUDE_CODE_[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$name"
done
OPENRIG_GATE_VERDICT="$verdict"
export OPENRIG_GATE_VERDICT
# The first line binds the log to a commit: scripts/ship-pr-state.mjs reads a log only for its verdict's candidateSha.
echo "gate-clean-env: HEAD $(git rev-parse HEAD)"
exec npm run gate
