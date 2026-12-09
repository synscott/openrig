#!/usr/bin/env node
// Fork only (not upstream): gather a pull request's state for `kcd-skills autopilot ship-pr --input`.
//
//   node scripts/ship-pr-state.mjs --pr <number> [--repo synscott/openrig] [--verdict <gate verdict>] [--review-row <qitemId>]
//
// GitHub Actions is off on the fork and every seat shares one GitHub account (fork/decisions/0002, 0003), so the
// checks ship-pr reads come from here instead:
//   "gate"           the local `npm run gate` verdict: success only for a passing, non-smoke verdict on the PR's head SHA
//   "reviewer-seat"  the reviewer seat's queue row, followed through hand-offs: success only when the review finished
//                    (done, no-follow-on) and its row is tagged reviewed:<sha> for the head; failure when it was denied,
//                    canceled or superseded; pending otherwise, including a review of an earlier head
//   "mergeable"      pending while GitHub hasn't computed mergeability yet (UNKNOWN); absent once it has
// Always tick ship-pr with --input from this script: its built-in GitHub adapter can't see the gate.
// The verdict path defaults to .autopilot/gate-lane-verdict.json (what scripts/gate-clean-env.sh writes), not the
// gate's own default ./gate-lane-verdict.json; a verdict that isn't found reads as pending, never as green.
// Everything else (state, draft, conflicts, review threads) is read from GitHub with `gh`. Prints the state JSON.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const GATE_CHECK = "gate";
export const REVIEWER_CHECK = "reviewer-seat";

/** The "gate" check from a gate-lane verdict, or a pending one when there is no verdict for this head. */
export function gateCheck(verdict, headSha) {
  if (!verdict) return { name: GATE_CHECK, status: "pending", url: "no gate verdict yet: run npm run gate on the head" };
  if (verdict.candidateSha !== headSha) {
    return { name: GATE_CHECK, status: "pending", url: `verdict is for ${verdict.candidateSha}, not the head ${headSha}` };
  }
  if (verdict.smoke !== false) return { name: GATE_CHECK, status: "failure", url: "a smoke verdict does not count" };
  return { name: GATE_CHECK, status: verdict.gate === "pass" ? "success" : "failure", url: verdict.ledgerState ?? "" };
}

/** Closures that end a review without passing it. */
export const REVIEW_REFUSED = ["denied", "canceled", "superseded"];

/** The SHA a review row says it reviewed, from its reviewed:<sha> tag (the last one, if several). */
export function reviewedSha(row) {
  const tags = (row?.tags ?? []).filter((tag) => /^reviewed:[0-9a-f]{7,40}$/.test(tag));
  return tags.length ? tags.at(-1).slice("reviewed:".length) : null;
}

/**
 * The "reviewer-seat" check from the review row (rig queue show --full --json, after followHandoffs), or none when no
 * review was asked for. Passes only a finished review (done, no-follow-on) of this head.
 */
export function reviewerCheck(row, headSha) {
  if (!row) return null;
  const where = `queue row ${row.qitemId} (${row.state}${row.closureReason ? `, ${row.closureReason}` : ""})`;
  if (row.state === "done" && REVIEW_REFUSED.includes(row.closureReason)) return { name: REVIEWER_CHECK, status: "failure", url: where };
  if (row.state !== "done" || row.closureReason !== "no-follow-on") return { name: REVIEWER_CHECK, status: "pending", url: where };
  const sha = reviewedSha(row);
  if (!sha || !headSha?.startsWith(sha)) {
    return { name: REVIEWER_CHECK, status: "pending", url: `${where}: reviewed ${sha ?? "no tagged SHA"}, head is ${headSha}` };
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

/** Builds the ship-pr state from `gh pr view --json` output, review threads, the verdict and the review row. */
export function buildState({ pr, threads = [], verdict = null, reviewRow = null }) {
  const mergeable = ["MERGEABLE", "CONFLICTING"].includes(pr.mergeable) ? null
    : { name: "mergeable", status: "pending", url: `GitHub mergeability is ${pr.mergeable ?? "unknown"}; tick again` };
  const checks = [gateCheck(verdict, pr.headRefOid), reviewerCheck(reviewRow, pr.headRefOid), mergeable].filter(Boolean);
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
  if (!number) {
    process.stderr.write("Usage: node scripts/ship-pr-state.mjs --pr <number> [--repo owner/name] [--verdict path] [--review-row qitemId]\n");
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
  const reviewRowId = argument(argv, "--review-row");
  const reviewRow = reviewRowId ? followHandoffs(reviewRowId, (id) => JSON.parse(run("rig", ["queue", "show", id, "--full", "--json"]))) : null;
  process.stdout.write(`${JSON.stringify(buildState({ pr, threads, verdict, reviewRow }), null, 2)}\n`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
