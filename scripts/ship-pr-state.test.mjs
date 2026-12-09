import test from "node:test";
import assert from "node:assert/strict";
import { buildState, followHandoffs, gateCheck, reviewerCheck } from "./ship-pr-state.mjs";

const HEAD = "a".repeat(40);
const pr = { number: 10, url: "https://github.com/synscott/openrig/pull/10", state: "OPEN", isDraft: false, mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN", headRefOid: HEAD, mergeCommit: null, reviewDecision: "", reviews: [{ author: { login: "synscott" }, state: "APPROVED" }] };
const passing = { gate: "pass", smoke: false, candidateSha: HEAD, ledgerState: "gate: PASS" };

test("the gate check passes only for a passing, non-smoke verdict on the head", () => {
  assert.equal(gateCheck(passing, HEAD).status, "success");
  assert.equal(gateCheck({ ...passing, gate: "fail" }, HEAD).status, "failure");
  assert.equal(gateCheck({ ...passing, smoke: true }, HEAD).status, "failure");
  assert.equal(gateCheck({ ...passing, smoke: undefined }, HEAD).status, "failure");
  assert.equal(gateCheck({ ...passing, candidateSha: "b".repeat(40) }, HEAD).status, "pending");
  assert.equal(gateCheck(null, HEAD).status, "pending");
});

// Rows as `rig queue show --full --json` gives them. A finished review is done/no-follow-on, tagged reviewed:<sha>.
const reviewed = (sha, extra = {}) => ({ qitemId: "r", state: "done", closureReason: "no-follow-on", tags: ["review", `reviewed:${sha}`], ...extra });

test("the reviewer-seat check passes only a finished review of this head", () => {
  assert.equal(reviewerCheck(reviewed(HEAD), HEAD).status, "success");
  assert.equal(reviewerCheck(reviewed(HEAD.slice(0, 9)), HEAD).status, "success");
  assert.equal(reviewerCheck(reviewed("b".repeat(40)), HEAD).status, "pending", "a review of an earlier head");
  assert.equal(reviewerCheck(reviewed(HEAD, { tags: ["review"] }), HEAD).status, "pending", "no reviewed:<sha> tag");
  for (const closureReason of ["denied", "canceled", "superseded"]) {
    assert.equal(reviewerCheck(reviewed(HEAD, { closureReason }), HEAD).status, "failure", closureReason);
  }
  for (const closureReason of ["escalation", "handed_off_to"]) {
    assert.equal(reviewerCheck(reviewed(HEAD, { closureReason }), HEAD).status, "pending", closureReason);
  }
  for (const state of ["pending", "in-progress", "blocked", "handed-off"]) {
    assert.equal(reviewerCheck(reviewed(HEAD, { state, closureReason: null }), HEAD).status, "pending", state);
  }
  assert.equal(reviewerCheck(null, HEAD), null);
});

test("the state never counts a GitHub approval as a person's, and keeps only open, current threads", () => {
  const threads = [
    { id: "t1", isResolved: false, isOutdated: false, path: "a.ts", line: 3, comments: { nodes: [{ body: "fix", url: "u", author: { login: "synscott" } }] } },
    { id: "t2", isResolved: true, isOutdated: false, comments: { nodes: [] } },
    { id: "t3", isResolved: false, isOutdated: true, comments: { nodes: [] } },
  ];
  const state = buildState({ pr, threads, verdict: passing, reviewRow: reviewed(HEAD) });
  assert.equal(state.approvedByHuman, false);
  assert.equal(state.reviewDecision, null);
  assert.deepEqual(state.checks.map(({ name, status }) => [name, status]), [["gate", "success"], ["reviewer-seat", "success"]]);
  assert.deepEqual(state.unresolvedThreads.map(({ id, author }) => [id, author]), [["t1", "synscott"]]);
  assert.equal(buildState({ pr: { ...pr, mergeable: "CONFLICTING", mergeStateStatus: "BEHIND" } }).conflicts, true);
});

test("mergeability GitHub hasn't computed yet is a pending check, not a clean merge", () => {
  const unknown = buildState({ pr: { ...pr, mergeable: "UNKNOWN" }, verdict: passing });
  assert.deepEqual(unknown.checks.find(({ name }) => name === "mergeable")?.status, "pending");
  assert.equal(buildState({ pr, verdict: passing }).checks.some(({ name }) => name === "mergeable"), false);
});

test("a review row is followed through every hand-off to the row that holds the review", () => {
  const rows = {
    // rig queue handoff: state handed-off. handedOffTo names a seat; successors name the new row.
    asked: { qitemId: "asked", state: "handed-off", closureReason: "handed_off_to", handedOffTo: "lead@rig", successors: [{ qitemId: "routed" }] },
    // rig queue handoff-and-complete: state done, closure handed_off_to.
    routed: { qitemId: "routed", state: "done", closureReason: "handed_off_to", successors: [{ qitemId: "reviewing" }] },
    reviewing: reviewed(HEAD, { qitemId: "reviewing" }),
  };
  assert.equal(followHandoffs("asked", (id) => rows[id]).qitemId, "reviewing");
  assert.equal(reviewerCheck(followHandoffs("asked", (id) => rows[id]), HEAD).status, "success");
  const open = { ...rows, reviewing: { qitemId: "reviewing", state: "pending", tags: [] } };
  assert.equal(reviewerCheck(followHandoffs("asked", (id) => open[id]), HEAD).status, "pending", "successor still open");
  const lost = { routed: { qitemId: "routed", state: "done", closureReason: "handed_off_to", tags: [`reviewed:${HEAD}`] } };
  assert.equal(reviewerCheck(followHandoffs("routed", (id) => lost[id]), HEAD).status, "pending", "successor not listed");
  const loop = { a: { qitemId: "a", state: "handed-off", successors: [{ qitemId: "a" }] } };
  assert.equal(reviewerCheck(followHandoffs("a", (id) => loop[id]), HEAD).status, "pending");
});
