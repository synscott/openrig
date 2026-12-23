#!/bin/sh
# Fork only. Runs test suites with the CPU held down, to find tests whose time limit races their own setup. Such a test
# passes on a quiet machine and turns a gate red on a busy one; here a tight limit usually shows in one run.
#   scripts/slow-suites.sh <cores> <results folder> <suite>...     e.g. scripts/slow-suites.sh 4 .autopilot/slow cli cli daemon
# Each suite (cli, daemon, tui or work-rules; repeat one to run it again) gets the gate's environment, workers, memory
# cap and temporary folder in memory, but only <cores> CPU cores. Only these tests slow down, not the rest of the machine.
# Results: <n>-<suite>.log and .json per run; the tests that failed are printed. Build first (AGENTS.md, "Verify").
# A failure here is something to read, not a red gate: it may only mean that no machine is this slow.
set -u
if [ $# -lt 3 ]; then
  echo "usage: scripts/slow-suites.sh <cores> <results folder> <cli|daemon|tui|work-rules>..." >&2
  exit 2
fi
cores="$1"
mkdir -p "$2" && out=$(cd "$2" && pwd) || exit 2
shift 2
root=$(cd "$(dirname "$0")/.." && pwd)
for name in $(env | sed -n 's/^\(OPENRIG_[A-Za-z0-9_]*\|RIGGED_[A-Za-z0-9_]*\|TMUX[A-Za-z0-9_]*\|CLAUDE_CODE_[A-Za-z0-9_]*\)=.*/\1/p'); do
  unset "$name"
done
tmp=$(mktemp -d /dev/shm/openrig-slow.XXXXXX) || exit 2
trap 'rm -rf "${tmp:?}"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export TMPDIR="$tmp" VITEST_MAX_WORKERS="${VITEST_MAX_WORKERS:-10}"
n=0 worst=0
for suite in "$@"; do
  n=$((n + 1))
  run="$out/$n-$suite"
  cd "$root/packages/$suite" || exit 2
  began=$(date +%s)
  OPENRIG_RUN_CAPPED_CPUS="$cores" "$root/scripts/run-capped.sh" --require-hard-cap 16G \
    npx vitest run --reporter=default --reporter=json --outputFile.json="$run.json" > "$run.log" 2>&1
  code=$?
  [ "$code" = 0 ] || worst=1
  echo "$n $suite on $cores cores: exit $code after $(($(date +%s) - began)) s"
  node -e '
    const { testResults } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    for (const file of testResults) {
      const failed = file.assertionResults.filter(t => t.status === "failed");
      if (file.status === "failed" && !failed.length) console.log(`  ${file.name}: ${file.message.split("\n")[0]}`);
      for (const t of failed) console.log(`  ${file.name}: ${t.fullName}\n    ${(t.failureMessages[0] ?? "").split("\n")[0]}`);
    }' "$run.json" || echo "  no results: read $run.log"
done
exit "$worst"
