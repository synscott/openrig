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

test("the reviewer-seat check follows the review row, and is absent without one", () => {
  assert.equal(reviewerCheck({ qitemId: "q", state: "done" }).status, "success");
  assert.equal(reviewerCheck({ qitemId: "q", state: "failed" }).status, "failure");
  for (const state of ["pending", "in-progress", "blocked", "handed-off"]) assert.equal(reviewerCheck({ qitemId: "q", state }).status, "pending");
  assert.equal(reviewerCheck(null), null);
});

test("the state never counts a GitHub approval as a person's, and keeps only open, current threads", () => {
  const threads = [
    { id: "t1", isResolved: false, isOutdated: false, path: "a.ts", line: 3, comments: { nodes: [{ body: "fix", url: "u", author: { login: "synscott" } }] } },
    { id: "t2", isResolved: true, isOutdated: false, comments: { nodes: [] } },
    { id: "t3", isResolved: false, isOutdated: true, comments: { nodes: [] } },
  ];
  const state = buildState({ pr, threads, verdict: passing, reviewRow: { qitemId: "q", state: "done" } });
  assert.equal(state.approvedByHuman, false);
  assert.equal(state.reviewDecision, null);
  assert.deepEqual(state.checks.map(({ name, status }) => [name, status]), [["gate", "success"], ["reviewer-seat", "success"]]);
  assert.deepEqual(state.unresolvedThreads.map(({ id, author }) => [id, author]), [["t1", "synscott"]]);
  assert.equal(buildState({ pr: { ...pr, mergeable: "CONFLICTING", mergeStateStatus: "BEHIND" } }).conflicts, true);
});

test("a review row handed on to a reviewer is followed to the row that holds the review", () => {
  const rows = {
    // As `rig queue show --full --json` gives them: handedOffTo names a seat; successors name the new row.
    asked: { qitemId: "asked", state: "handed-off", handedOffTo: "lead@rig", successors: [{ qitemId: "routed" }] },
    routed: { qitemId: "routed", state: "handed-off", handedOffTo: "reviewer@rig", successors: [{ qitemId: "reviewing" }] },
    reviewing: { qitemId: "reviewing", state: "done", handedOffTo: null },
  };
  assert.equal(followHandoffs("asked", (id) => rows[id]).qitemId, "reviewing");
  assert.equal(reviewerCheck(followHandoffs("asked", (id) => rows[id])).status, "success");
  const loop = { a: { qitemId: "a", state: "handed-off", successors: [{ qitemId: "a" }] } };
  assert.equal(reviewerCheck(followHandoffs("a", (id) => loop[id])).status, "pending");
});
