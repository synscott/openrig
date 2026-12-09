#!/usr/bin/env node
// Fork only (not upstream): does the running `rig` contain a merged commit?
//
//   node scripts/check-running-version.mjs [<commit>]      (default: $SHIP_PR_SHA, else HEAD)
//
// Reads `rig --version` ("<semver> (<shortsha>)", or "<semver> (<shortsha>, dirty)") and compares that build's commit
// with <commit> in this checkout's git history.
//
// Exit 0  running: the running build is <commit> or a descendant of it.
// Exit 1  behind: the running build is a commit in this history that does not contain <commit>.
// Exit 2  unknown: no build commit (unstamped or dirty build), or one this history doesn't have (for example the npm
//         release, built outside the fork). Nothing can be said about <commit>.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Parses `rig --version` output. Returns null fields when the build is unstamped. */
export function parseRigVersion(text) {
  const match = /^\s*(\S+)(?:\s+\(([0-9a-f]{7,40})(, dirty)?\))?\s*$/.exec(String(text));
  if (!match) return { semver: null, commit: null, dirty: null };
  return { semver: match[1], commit: match[2] ?? null, dirty: match[2] ? Boolean(match[3]) : null };
}

function git(args, cwd) {
  try {
    return { ok: true, out: execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim() };
  } catch (error) {
    return { ok: false, status: error.status };
  }
}

/** Decides the outcome. `run` and `cwd` are injectable for tests. */
export function checkRunningVersion({ expected, versionText, cwd = process.cwd() }) {
  const running = parseRigVersion(versionText);
  const base = { expected, running };
  if (!running.commit) {
    return { ...base, outcome: "unknown", exit: 2, reason: "The running rig reports no build commit (unstamped build)." };
  }
  if (running.dirty) {
    return { ...base, outcome: "unknown", exit: 2, reason: "The running rig was built from a dirty tree; its commit doesn't describe it." };
  }
  const resolvedRunning = git(["rev-parse", "--verify", "--quiet", `${running.commit}^{commit}`], cwd);
  if (!resolvedRunning.ok) {
    return {
      ...base, outcome: "unknown", exit: 2,
      reason: `The running build's commit ${running.commit} is not in this checkout's history (not a fork build, or fetch first).`,
    };
  }
  const resolvedExpected = git(["rev-parse", "--verify", "--quiet", `${expected}^{commit}`], cwd);
  if (!resolvedExpected.ok) {
    return { ...base, outcome: "unknown", exit: 2, reason: `The commit to check, ${expected}, is not in this checkout's history.` };
  }
  const contains = git(["merge-base", "--is-ancestor", resolvedExpected.out, resolvedRunning.out], cwd);
  if (contains.ok) {
    return { ...base, outcome: "running", exit: 0, reason: `The running build ${running.commit} contains ${expected}.` };
  }
  return { ...base, outcome: "behind", exit: 1, reason: `The running build ${running.commit} does not contain ${expected}.` };
}

function main(argv) {
  const expected = argv[0] ?? (process.env.SHIP_PR_SHA || "HEAD");
  let versionText;
  try {
    versionText = execFileSync(process.env.RIG_BIN || "rig", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    process.stderr.write(`Could not run rig --version: ${error.message}\n`);
    return 2;
  }
  const result = checkRunningVersion({ expected, versionText });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return result.exit;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
