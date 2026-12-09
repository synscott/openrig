import test from "node:test";
import assert from "node:assert/strict";
import { buildState, followHandoffs, gateCheck, knownFailuresOnly, logBelongsTo, parseGateLog, reviewerCheck } from "./ship-pr-state.mjs";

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
const REVIEWER = "reviewer@rig", AUTHOR = "author@rig";
const tagged = (sha, actor = REVIEWER, id = 2) => ({ transitionId: id, state: "in-progress", actorSession: actor, transitionNote: `tags added: ["reviewed:${sha}"]` });
const closed = (actor = REVIEWER, id = 3) => ({ transitionId: id, state: "done", closureReason: "no-follow-on", actorSession: actor, transitionNote: "pass" });
const reviewed = (sha, extra = {}) => ({ qitemId: "r", state: "done", closureReason: "no-follow-on", destinationSession: REVIEWER,
  tags: ["review", `reviewed:${sha}`], transitions: [{ transitionId: 1, state: "in-progress", actorSession: REVIEWER }, tagged(sha), closed()], ...extra });

test("the reviewer-seat check passes only a finished review of this head", () => {
  assert.equal(reviewerCheck(reviewed(HEAD), HEAD).status, "success");
  assert.equal(reviewerCheck(reviewed(HEAD.slice(0, 9)), HEAD).status, "success");
  assert.equal(reviewerCheck(reviewed("b".repeat(40)), HEAD).status, "pending", "a review of an earlier head");
  assert.equal(reviewerCheck(reviewed(HEAD, { transitions: [closed()] }), HEAD).status, "pending", "no reviewed:<sha> tag");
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

// A gate log in the shape npm run gate writes: a header per workspace suite, FAIL lines, a "Test Files" summary each.
const suites = (fails, { tui = true } = {}) => [
  "> openrig@0.7.1 test:workspaces", "", "> @openrig/daemon@0.7.1 test", "",
  ...fails.daemon ?? [], " Test Files  1 failed | 10 passed (11)", "", "> @openrig/cli@0.7.30 test", "",
  ...fails.cli ?? [], " Test Files  0 failed | 5 passed (5)",
  ...(tui ? ["", "> @openrig/tui@0.1.0 test", "", " Test Files  3 passed (3)"] : []),
].join("\n");
const known = { entries: [
  { package: "daemon", file: "test/startup.test.ts", test: "createDaemon startup composition > the omp/0 launch" },
  { package: "cli", file: "test/doctor.test.ts", test: "runDoctorChecks > settles a held body" },
] };
const red = { gate: "fail", smoke: false, candidateSha: HEAD, legs: [{ name: "typecheck", ok: true }, { name: "vitest", ok: false }] };
const knownLog = suites({ daemon: [" FAIL  |parallel| test/startup.test.ts > createDaemon startup composition > the omp/0 launch"],
  cli: [" FAIL  test/doctor.test.ts > runDoctorChecks > settles a held body"] });

test("a gate log is read per suite: which finished, and each failing test with its package", () => {
  const log = parseGateLog(knownLog);
  assert.deepEqual(log.finished, ["daemon", "cli", "tui"]);
  assert.deepEqual(log.failures, [
    { package: "daemon", file: "test/startup.test.ts", test: "createDaemon startup composition > the omp/0 launch" },
    { package: "cli", file: "test/doctor.test.ts", test: "runDoctorChecks > settles a held body" },
  ]);
  assert.deepEqual(parseGateLog(" FAIL  test/broken.test.ts [ test/broken.test.ts ]").failures, [{ package: null, file: "test/broken.test.ts", test: null }]);
});

test("a red gate with only known failures is pending for a human, never green; anything else stays a failure", () => {
  const only = gateCheck(red, HEAD, { log: parseGateLog(knownLog), known });
  assert.equal(only.status, "pending");
  assert.match(only.url, /known failures only \(2 tests.*a human judges/);
  const cases = {
    "an unlisted failure": suites({ daemon: [" FAIL  test/startup.test.ts > createDaemon startup composition > the omp/0 launch", " FAIL  test/new.test.ts > a new failure"] }),
    "the same file and title in another package": suites({ daemon: [" FAIL  test/doctor.test.ts > runDoctorChecks > settles a held body"] }),
    "a file that failed to load": suites({ daemon: [" FAIL  test/startup.test.ts [ test/startup.test.ts ]"] }),
    "a suite that never finished": suites({ daemon: [" FAIL  test/startup.test.ts > createDaemon startup composition > the omp/0 launch"] }, { tui: false }),
    "red with no failing test in the log": suites({}),
  };
  for (const [label, text] of Object.entries(cases)) {
    assert.equal(gateCheck(red, HEAD, { log: parseGateLog(text), known }).status, "failure", label);
  }
  assert.equal(gateCheck({ ...red, legs: [{ name: "typecheck", ok: false }] }, HEAD, { log: parseGateLog(knownLog), known }).status, "failure", "typecheck red");
  assert.equal(gateCheck(red, HEAD, { log: null, known }).status, "failure", "no log for this run");
  assert.equal(gateCheck(red, HEAD, { log: parseGateLog(knownLog), known: null }).status, "failure", "no known list");
  assert.equal(knownFailuresOnly(red, parseGateLog(knownLog), { entries: [] }), false);
  assert.equal(gateCheck({ ...red, candidateSha: "b".repeat(40) }, HEAD, { log: parseGateLog(knownLog), known }).status, "pending");
});

test("a log counts for a verdict only if it was written during that gate run", () => {
  const verdict = { startedAt: "2026-12-09T06:00:00.000Z", endedAt: "2026-12-09T06:30:00.000Z" };
  assert.equal(logBelongsTo(verdict, Date.parse("2026-12-09T06:30:20Z")), true);
  assert.equal(logBelongsTo(verdict, Date.parse("2026-12-09T05:59:00Z")), false, "an older run's log");
  assert.equal(logBelongsTo(verdict, Date.parse("2026-12-09T06:45:00Z")), false, "written after the run");
  assert.equal(logBelongsTo({}, Date.now()), false);
});

test("the fork's known-failures list is well formed and every entry names its Cleanup row", async () => {
  const { readFileSync } = await import("node:fs");
  const list = JSON.parse(readFileSync(new URL("../fork/gate-known-failures.json", import.meta.url), "utf8"));
  for (const entry of list.entries) {
    assert.ok(["daemon", "cli", "tui"].includes(entry.package), entry.file);
    assert.match(entry.file, /^test\/.+\.test\.ts$/);
    assert.ok(entry.test && !entry.test.includes("\n"), entry.file);
    assert.match(entry.cleanupRow, /^qitem-/);
    assert.ok(["fails-alone", "load-only"].includes(entry.kind));
  }
});

test("a reviewed:<sha> tag counts only when the reviewer who closed the row added it, before closing", () => {
  const row = (transitions, extra = {}) => reviewed(HEAD, { transitions, ...extra });
  assert.equal(reviewerCheck(row([tagged(HEAD), closed()]), HEAD, AUTHOR).status, "success");
  assert.equal(reviewerCheck(row([tagged("b".repeat(40)), closed(), tagged(HEAD, AUTHOR, 4)]), HEAD, AUTHOR).status, "pending",
    "the author tags an old, finished review with the new head");
  assert.equal(reviewerCheck(row([closed(), tagged(HEAD, REVIEWER, 4)]), HEAD, AUTHOR).status, "pending", "tagged after the close");
  assert.equal(reviewerCheck(row([tagged(HEAD, "other@rig"), closed()]), HEAD, AUTHOR).status, "pending", "tagged by someone else");
  assert.equal(reviewerCheck(row([tagged(HEAD, AUTHOR), closed(AUTHOR)], { destinationSession: AUTHOR }), HEAD, AUTHOR).status, "pending",
    "the author reviewing their own pull request");
  assert.equal(reviewerCheck(row([tagged(HEAD), closed()], { destinationSession: "lead@rig" }), HEAD, AUTHOR).status, "pending",
    "closed by someone other than the row's destination");
  assert.equal(reviewerCheck(row(undefined), HEAD, AUTHOR).status, "pending", "no transition log");
  assert.equal(reviewerCheck(row([{ ...tagged(HEAD), transitionNote: "tags added: [not json" }, closed()]), HEAD, AUTHOR).status, "pending");
});
