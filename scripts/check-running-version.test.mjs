import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { checkRunningVersion, parseRigVersion } from "./check-running-version.mjs";

function repo(t) {
  const root = mkdtempSync(join(tmpdir(), "check-running-version-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, {
    cwd: root, encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" },
  }).trim();
  git("init", "-q");
  const commit = (message) => { git("commit", "-q", "--allow-empty", "-m", message); return git("rev-parse", "HEAD"); };
  return { root, git, commit };
}

test("parses stamped, dirty and unstamped rig --version output", () => {
  assert.deepEqual(parseRigVersion("0.7.30 (6e5b5072)\n"), { semver: "0.7.30", commit: "6e5b5072", dirty: false });
  assert.deepEqual(parseRigVersion("0.7.31 (abcdef12, dirty)"), { semver: "0.7.31", commit: "abcdef12", dirty: true });
  assert.deepEqual(parseRigVersion("0.7.30"), { semver: "0.7.30", commit: null, dirty: null });
});

test("running: the build is the merge commit or a descendant of it", (t) => {
  const { root, commit } = repo(t);
  const merge = commit("merge");
  assert.equal(checkRunningVersion({ expected: merge, versionText: `0.7.31 (${merge.slice(0, 8)})`, cwd: root }).outcome, "running");
  const later = commit("later");
  assert.equal(checkRunningVersion({ expected: merge, versionText: `0.7.31 (${later.slice(0, 8)})`, cwd: root }).exit, 0);
});

test("behind: the build is in history but older than the merge", (t) => {
  const { root, commit } = repo(t);
  const old = commit("old");
  const merge = commit("merge");
  const result = checkRunningVersion({ expected: merge, versionText: `0.7.31 (${old.slice(0, 8)})`, cwd: root });
  assert.equal(result.outcome, "behind");
  assert.equal(result.exit, 1);
});

test("unknown, never running: unstamped, dirty, or a commit this history doesn't have", (t) => {
  const { root, commit } = repo(t);
  const merge = commit("merge");
  for (const versionText of ["0.7.30", `0.7.31 (${merge.slice(0, 8)}, dirty)`, "0.7.30 (0123abcd)"]) {
    const result = checkRunningVersion({ expected: merge, versionText, cwd: root });
    assert.equal(result.outcome, "unknown", versionText);
    assert.equal(result.exit, 2, versionText);
  }
});

test("the CLI reads SHIP_PR_SHA and the rig named by RIG_BIN, and exits with the outcome", (t) => {
  const { root, commit } = repo(t);
  const merge = commit("merge");
  const rig = join(root, "fake-rig");
  writeFileSync(rig, `#!/bin/sh\necho "0.7.31 (${merge.slice(0, 8)})"\n`);
  chmodSync(rig, 0o755);
  const script = new URL("./check-running-version.mjs", import.meta.url).pathname;
  const run = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8", env: { ...process.env, RIG_BIN: rig, SHIP_PR_SHA: merge } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).outcome, "running");
});
