#!/usr/bin/env node
// Fork only (not upstream): gather a pull request's state for `kcd-skills autopilot ship-pr --input`.
//
//   node scripts/ship-pr-state.mjs --pr <number> [--repo synscott/openrig] [--verdict <gate verdict>] [--gate-log <log>]
//     [--known fork/gate-known-failures.json] [--review-row <qitemId>]...
//
// GitHub Actions is off on the fork and every seat shares one GitHub account (fork/decisions/0002, 0003), so the
// checks ship-pr reads come from here instead:
//   "gate"           the local `npm run gate` verdict: success only for a passing, non-smoke verdict on the PR's head SHA.
//                    A red gate whose every failing test is on fork/gate-known-failures.json (read from the gate log)
//                    is pending, "known failures only: a human judges" (fork/decisions/0002, temporary), never success.
//   "reviewer-seat"  the reviewer seat's queue row, followed through hand-offs: success only when the review finished
//                    (done, no-follow-on) and the reviewer who closed it tagged it reviewed:<sha> for the head (checked in
//                    the row's transition log, so a tag the author adds never counts); failure when it was denied,
//                    canceled or superseded; pending otherwise, including a review of an earlier head
//                    One check per --review-row; a row that leads to the same review as an earlier one is pending.
//                    How many reviews a pull request needs isn't known here: pass a row for each (fork/decisions/0006).
//   "mergeable"      pending while GitHub hasn't computed mergeability yet (UNKNOWN); absent once it has
// Always tick ship-pr with --input from this script: its built-in GitHub adapter can't see the gate.
// The verdict path defaults to .autopilot/gate-lane-verdict.json (what scripts/gate-clean-env.sh writes), not the
// gate's own default ./gate-lane-verdict.json; a verdict that isn't found reads as pending, never as green.
// Everything else (state, draft, conflicts, review threads) is read from GitHub with `gh`. Prints the state JSON.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const GATE_CHECK = "gate";
export const REVIEWER_CHECK = "reviewer-seat";

/** The workspace suites the gate runs; a log is complete only when each reached its "Test Files" summary. */
export const GATE_PACKAGES = ["daemon", "cli", "tui"];

/**
 * Reads a gate log written by scripts/gate-clean-env.sh. Per workspace suite: whether it reached its summary, how many
 * tests its summary says failed, whether it reported errors outside tests, and each FAIL line. ANSI colour codes are
 * removed first. A FAIL line not in the "file > test" shape (a file that failed to load, an unknown format) is kept
 * with test null, so it can never match the known list.
 */
export function parseGateLog(text) {
  const lines = String(text).replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").split("\n");
  const head = /^gate-clean-env: HEAD ([0-9a-f]{40})$/.exec(lines[0] ?? "")?.[1] ?? null;
  let current = null;
  const suites = {};
  const failures = [];
  for (const line of lines) {
    const header = /^> @openrig\/([a-z-]+)@\S+ test$/.exec(line);
    if (header) { current = header[1]; suites[current] = { finished: false, failed: 0, errors: false }; continue; }
    if (!current) continue;
    const suite = suites[current];
    if (/^\s*Test Files\s/.test(line)) { suite.finished = true; continue; }
    // Duration is the last line of a suite's summary; what follows (the next suite, the gate's own trailer) isn't its.
    if (suite.finished && /^\s*Duration\s/.test(line)) { current = null; continue; }
    const counted = /^\s*Tests\s+(\d+) failed/.exec(line);
    if (counted) { suite.failed = Number(counted[1]); continue; }
    if (/^\s*Errors\s+\d+ errors?/.test(line) || /Unhandled (Errors?|Rejection)/.test(line)) { suite.errors = true; continue; }
    // A passed test's own line can have FAIL in its name.
    if (/^\s*✓ /.test(line) || !/(^|\s)FAIL(\s|$)/.test(line)) continue;
    const fail = /^\s*FAIL +(?:\|[^|]+\| +|\S+ {2})?(\S+\.test\.[cm]?[jt]sx?) > (.+)$/.exec(line);
    failures.push(fail ? { package: current, file: fail[1], test: fail[2] }
      : { package: current, file: line.trim().split(/\s+/).find((part) => /\.test\./.test(part)) ?? null, test: null });
  }
  const finished = Object.keys(suites).filter((name) => suites[name].finished);
  return { head, suites, finished, failures };
}

/**
 * True when a red gate failed only in tests the known list names. The log must be of this verdict's commit (its
 * HEAD line), the typecheck green, every suite finished with no errors outside tests, and each suite's own failed
 * count equal to its FAIL lines, so a failure the log reports without a FAIL line can't hide.
 */
export function knownFailuresOnly(verdict, log, known) {
  if (!log || !known?.entries) return false;
  if (!log.head || log.head !== verdict.candidateSha) return false;
  if (!(verdict.legs ?? []).some((leg) => leg.name === "typecheck" && leg.ok)) return false;
  for (const name of GATE_PACKAGES) {
    const suite = log.suites?.[name];
    if (!suite?.finished || suite.errors) return false;
    if (suite.failed !== log.failures.filter((failure) => failure.package === name).length) return false;
  }
  if (log.failures.length === 0) return false;
  return log.failures.every((failure) => failure.test !== null && known.entries.some((entry) =>
    entry.package === failure.package && entry.file === failure.file && entry.test === failure.test));
}

/**
 * The "gate" check from a gate-lane verdict, or a pending one when there is no verdict for this head. `log` is the
 * parsed log of that same gate run (see logBelongsTo) and `known` the parsed fork/gate-known-failures.json.
 */
export function gateCheck(verdict, headSha, { log = null, known = null } = {}) {
  if (!verdict) return { name: GATE_CHECK, status: "pending", url: "no gate verdict yet: run npm run gate on the head" };
  if (verdict.candidateSha !== headSha) {
    return { name: GATE_CHECK, status: "pending", url: `verdict is for ${verdict.candidateSha}, not the head ${headSha}` };
  }
  if (verdict.smoke !== false) return { name: GATE_CHECK, status: "failure", url: "a smoke verdict does not count" };
  if (verdict.gate === "pass") return { name: GATE_CHECK, status: "success", url: verdict.ledgerState ?? "" };
  if (knownFailuresOnly(verdict, log, known)) {
    return { name: GATE_CHECK, status: "pending",
      url: `gate red: known failures only (${log.failures.length} tests on fork/gate-known-failures.json); a human judges` };
  }
  return { name: GATE_CHECK, status: "failure", url: verdict.ledgerState ?? "" };
}

/** A log belongs to a verdict when it was last written between that gate's start and a minute after its end. */
export function logBelongsTo(verdict, mtimeMs) {
  const start = Date.parse(verdict?.startedAt ?? ""), end = Date.parse(verdict?.endedAt ?? "");
  return Number.isFinite(start) && Number.isFinite(end) && mtimeMs >= start && mtimeMs <= end + 60_000;
}

/** Closures that end a review without passing it. */
export const REVIEW_REFUSED = ["denied", "canceled", "superseded"];

/**
 * The SHA a review row says it reviewed. Anyone can tag a row, even a closed one, so the tag counts only when the
 * row's transition log (rig queue transitions --json) shows it was added by the reviewer: the row's destination, the
 * same session that closed it done/no-follow-on, at or before that close, and not `author` (the seat running the
 * ship loop). The last such tag wins. Without a transition log there is no reviewed SHA.
 */
export function reviewedSha(row, author = null) {
  const transitions = row?.transitions;
  if (!Array.isArray(transitions)) return null;
  const closing = transitions.filter((t) => t.state === "done" && t.closureReason === "no-follow-on").at(-1);
  if (!closing || closing.actorSession !== row.destinationSession || closing.actorSession === author) return null;
  let sha = null;
  for (const t of transitions) {
    if (t.transitionId > closing.transitionId || t.actorSession !== closing.actorSession) continue;
    const added = /^tags added: (\[.*\])$/.exec(t.transitionNote ?? "");
    if (!added) continue;
    let tags;
    try { tags = JSON.parse(added[1]); } catch { continue; }
    for (const tag of tags) if (/^reviewed:[0-9a-f]{7,40}$/.test(tag)) sha = tag.slice("reviewed:".length);
  }
  return sha;
}

/**
 * The "reviewer-seat" check from the review row (rig queue show --full --json, after followHandoffs), or none when no
 * review was asked for. Passes only a finished review (done, no-follow-on) of this head.
 */
export function reviewerCheck(row, headSha, author = null) {
  if (!row) return null;
  const where = `queue row ${row.qitemId} (${row.state}${row.closureReason ? `, ${row.closureReason}` : ""})`;
  if (row.state === "done" && REVIEW_REFUSED.includes(row.closureReason)) return { name: REVIEWER_CHECK, status: "failure", url: where };
  if (row.state !== "done" || row.closureReason !== "no-follow-on") return { name: REVIEWER_CHECK, status: "pending", url: where };
  const sha = reviewedSha(row, author);
  if (!sha || !headSha?.startsWith(sha)) {
    return { name: REVIEWER_CHECK, status: "pending",
      url: `${where}: reviewed ${sha ?? "no reviewed:<sha> tag added by the reviewer who closed it"}, head is ${headSha}` };
  }
  return { name: REVIEWER_CHECK, status: "success", url: `${where}: reviewed ${sha}` };
}

/** Follows a review row through hand-offs (main-lead routing it to a reviewer) to the row that holds the review. */
export function followHandoffs(qitemId, show, limit = 10) {
  let row = show(qitemId);
  const handedOn = (r) => r?.state === "handed-off" || r?.closureReason === "handed_off_to";
  for (let hops = 0; handedOn(row) && hops < limit; hops += 1) {
    // Handed on but its successor isn't readable: there is no finished review to count.
    if (!row.successors?.[0]?.qitemId) return { ...row, state: "handed-off", closureReason: "handed_off_to" };
    row = show(row.successors[0].qitemId);
  }
  return handedOn(row) ? { ...row, state: "handed-off" } : row;
}

/** One reviewer check per row. The same review given twice counts once: its repeat stays pending. */
function reviewerChecks(rows, headSha, author) {
  return rows.map((row, index) => rows.findIndex(({ qitemId }) => qitemId === row.qitemId) === index
    ? reviewerCheck(row, headSha, author)
    : { name: REVIEWER_CHECK, status: "pending", url: `queue row ${row.qitemId} is given twice: pass the other review's row` });
}

/** Builds the ship-pr state from `gh pr view --json` output, review threads, the verdict and the review rows. */
export function buildState({ pr, threads = [], verdict = null, reviewRows = [], log = null, known = null, author = null }) {
  const mergeable = ["MERGEABLE", "CONFLICTING"].includes(pr.mergeable) ? null
    : { name: "mergeable", status: "pending", url: `GitHub mergeability is ${pr.mergeable ?? "unknown"}; tick again` };
  const checks = [gateCheck(verdict, pr.headRefOid, { log, known }), ...reviewerChecks(reviewRows, pr.headRefOid, author), mergeable].filter(Boolean);
  return {
    number: pr.number,
    url: pr.url,
    state: pr.state,
    draft: pr.isDraft,
    conflicts: pr.mergeable === "CONFLICTING",
    behind: pr.mergeStateStatus === "BEHIND",
    headSha: pr.headRefOid,
    mergeSha: pr.mergeCommit?.oid ?? null,
    reviewDecision: pr.reviewDecision || null,
    checks,
    reviews: (pr.reviews ?? []).map((review) => ({ login: review.author?.login ?? "", state: review.state })),
    // One shared GitHub account: a GitHub approval is never a person's independent approval (fork/decisions/0003).
    approvedByHuman: false,
    unresolvedThreads: threads.filter((thread) => !thread.isResolved && !thread.isOutdated).map((thread) => {
      const comment = thread.comments?.nodes?.[0] ?? {};
      return { id: thread.id, path: thread.path, line: thread.line, author: comment.author?.login ?? "",
        body: String(comment.body ?? "").slice(0, 300), url: comment.url };
    }),
  };
}

function run(command, args) {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function argument(argv, name, fallback) {
  const index = argv.indexOf(name);
  return index === -1 ? fallback : argv[index + 1];
}

function main(argv) {
  const number = argument(argv, "--pr");
  const reviewRowIds = argv.flatMap((value, index) => (value === "--review-row" ? [argv[index + 1]] : []));
  if (!number || reviewRowIds.some((id) => !id)) {
    process.stderr.write("Usage: node scripts/ship-pr-state.mjs --pr <number> [--repo owner/name] [--verdict path] [--gate-log path] [--known path] [--review-row qitemId]...\n");
    return 2;
  }
  const repo = argument(argv, "--repo", "synscott/openrig");
  const [owner, name] = repo.split("/");
  const pr = JSON.parse(run("gh", ["pr", "view", number, "--repo", repo, "--json",
    "number,url,state,isDraft,mergeable,mergeStateStatus,headRefOid,mergeCommit,reviewDecision,reviews"]));
  const query = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){" +
    "reviewThreads(first:100){nodes{id isResolved isOutdated path line comments(first:1){nodes{body url author{login}}}}}}}}";
  const threads = JSON.parse(run("gh", ["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`,
    "-F", `number=${number}`])).data.repository.pullRequest.reviewThreads.nodes;
  const verdictPath = argument(argv, "--verdict", process.env.OPENRIG_GATE_VERDICT ?? ".autopilot/gate-lane-verdict.json");
  const verdict = existsSync(verdictPath) ? JSON.parse(readFileSync(verdictPath, "utf8")) : null;
  const logPath = argument(argv, "--gate-log", ".autopilot/gate.log");
  const log = verdict && existsSync(logPath) && logBelongsTo(verdict, statSync(logPath).mtimeMs)
    ? parseGateLog(readFileSync(logPath, "utf8")) : null;
  const knownPath = argument(argv, "--known", "fork/gate-known-failures.json");
  const known = existsSync(knownPath) ? JSON.parse(readFileSync(knownPath, "utf8")) : null;
  const reviewRows = reviewRowIds.map((reviewRowId) => {
    const found = followHandoffs(reviewRowId, (id) => JSON.parse(run("rig", ["queue", "show", id, "--full", "--json"])));
    return { ...found, transitions: JSON.parse(run("rig", ["queue", "transitions", found.qitemId, "--full", "--json"])) };
  });
  // The seat running the loop is the author; its own tag or close never counts as the review.
  const author = argument(argv, "--author", process.env.OPENRIG_SESSION_NAME ?? null);
  process.stdout.write(`${JSON.stringify(buildState({ pr, threads, verdict, reviewRows, log, known, author }), null, 2)}\n`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
