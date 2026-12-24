#!/usr/bin/env node
// Fork only (not upstream): runs test files while everything they started keeps stopping for a moment, as on a host that
// stalls. scripts/late-step.mjs only holds the Vitest worker; this also stops the child processes: daemons, runners, tmux.
//
//   node scripts/stall-run.mjs <results folder> [cli|daemon|tui] [part of a file name]
//
// Takes the test files that start child processes (they, or a test helper they import, do so). Each file runs alone in
// its own systemd scope with a memory cap, and the whole scope is frozen 0.9 s in every 2 s. Prints one line per file and
// the tests that failed; writes each file's output and results.tsv to the results folder; exits 1 when any file fails.
// "none" is a file that passed before it was ever frozen: that says nothing about stalls.
// A failure is something to read: a limit that races its own setup, or a test that really needs a host that never stalls.
// OPENRIG_STALL_LANES sets how many files run at once (default 5). It doesn't start beside a gate (exit 3), unless it is
// for one to three files. Build first (AGENTS.md, "Verify").
// Ctrl-C or a kill ends what it started. After a kill -9, look for what is left: systemctl --user list-units 'stall-*'
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const FROZEN_MS = 900;
const RUNNING_MS = 1_100;
const root = fileURLToPath(new URL("..", import.meta.url));

const STARTS = /child_process|node-pty|\b(?:execFileSync|spawnSync|spawn)\(|hasTmux/;
const MOCKED = /vi\.mock\([^)]*child_process[^)]*\)/g;

/** Whether a test file, or a test helper it imports at any depth, starts child processes. */
export function startsProcesses(file, seen = new Set()) {
  if (seen.has(file)) return false;
  seen.add(file);
  const text = readFileSync(file, "utf8");
  if (STARTS.test(text.replace(MOCKED, ""))) return true;
  return [...text.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["'](\.[^"']+)["']/g)].some(([, path]) => {
    const base = resolve(dirname(file), path);
    const helper = [base, base.replace(/\.js$/, ".ts"), base.replace(/\.js$/, ".tsx")].find((name) => /\.\w+$/.test(name) && existsSync(name));
    return helper !== undefined && helper.includes("/test/") && startsProcesses(helper, seen);
  });
}

/** The runs in progress: scope name to its temporary folder and the process that starts it. */
const running = new Map();

/** Stopped early, from outside or by an error: a frozen scope would otherwise stay frozen, with all its processes and
 *  memory. SIGKILL ends frozen processes too, so a freeze that is still on its way changes nothing. */
function endRuns(env, code) {
  // First the starters: one that has no scope yet would make it after this script is gone.
  for (const { child } of running.values()) child?.kill("SIGKILL");
  const units = [...running.keys()];
  if (units.length) {
    spawnSync("systemctl", ["--user", "kill", "--signal=SIGKILL", ...units], { env, stdio: "ignore" });
    spawnSync("systemctl", ["--user", "stop", ...units], { env, stdio: "ignore" });
  }
  for (const { tmp } of running.values()) rmSync(tmp, { recursive: true, force: true });
  process.exit(code);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** What a run inherits: no live daemon, home or tmux server, and a bus systemd can be reached through. */
function cleanEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(OPENRIG_|RIGGED_|TMUX|CLAUDE_CODE_|DBUS_SESSION_BUS_ADDRESS$)/.test(name)));
}

async function runStalled({ name, file }, out, env) {
  const unit = `stall-${process.pid}-${file.replace(/[^a-zA-Z0-9]+/g, "-").slice(-80)}`;
  const tmp = mkdtempSync("/dev/shm/openrig-stall.");
  const run = { tmp };
  running.set(`${unit}.scope`, run);
  const log = join(out, `${file.replaceAll("/", "_")}.log`);
  writeFileSync(log, "");
  const began = Date.now();
  const child = run.child = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "MemoryMax=3G", "-p", "MemorySwapMax=0",
    "timeout", "900", "npx", "vitest", "run", file.slice(`packages/${name}/`.length)],
  { cwd: join(root, "packages", name), env: { ...env, TMPDIR: tmp, VITEST_MAX_WORKERS: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => appendFileSync(log, chunk));
  let code;
  const ended = new Promise((done) => { child.on("error", () => done(127)); child.on("exit", (status) => done(status ?? 1)); }).then((status) => { code = status; });
  const systemctl = (verb) => new Promise((done) => spawn("systemctl", ["--user", verb, `${unit}.scope`], { env, stdio: "ignore" }).on("exit", (status) => done(status === 0)).on("error", () => done(false)));
  let stalls = 0;
  await sleep(RUNNING_MS);
  while (code === undefined) {
    if (await systemctl("freeze")) stalls++;
    await sleep(FROZEN_MS);
    await systemctl("thaw");
    await Promise.race([ended, sleep(RUNNING_MS)]);
  }
  // A test that failed can leave processes in its scope.
  await systemctl("stop");
  const stuck = await systemctl("is-active");
  // A stuck scope stays in `running`, so the end of the whole run kills it.
  if (stuck) console.log(`${unit}.scope is still active after a stop`);
  else { rmSync(tmp, { recursive: true, force: true }); running.delete(`${unit}.scope`); }
  const output = readFileSync(log, "utf8").replace(/\x1b\[[0-9;]*m/g, "");
  const failed = [...new Set(output.split("\n").filter((line) => /^\s+×|^ FAIL .*\.test\.tsx?$/.test(line)).map((line) => line.trim()))];
  return { code: stuck ? code || 1 : code, stalls, seconds: Math.round((Date.now() - began) / 1000), failed, tail: output.slice(-400) };
}

/** "ok" only for a file that passed and was frozen at least once. */
export const outcomeOf = ({ code, stalls }) => (code ? "FAIL" : stalls ? "ok" : "none");

async function main([folder, ...rest]) {
  const known = ["cli", "daemon", "tui"];
  if (!folder) { console.error("usage: node scripts/stall-run.mjs <results folder> [cli|daemon|tui] [part of a file name]"); return 2; }
  const lanes = Number(process.env.OPENRIG_STALL_LANES || 5);
  if (!Number.isInteger(lanes) || lanes < 1) { console.error("OPENRIG_STALL_LANES must be a whole number of at least 1"); return 2; }
  const packages = known.includes(rest[0]) ? [rest.shift()] : known;
  const part = rest[0] ?? "";
  const files = packages.flatMap((name) => globSync(`packages/${name}/test/**/*.test.{ts,tsx}`, { cwd: root }).sort().map((file) => ({ name, file })))
    .filter(({ file }) => file.includes(part) && startsProcesses(join(root, file)))
    // The largest first: they mostly take longest, and one started last would run on alone.
    .sort((a, b) => statSync(join(root, b.file)).size - statSync(join(root, a.file)).size);
  const gate = spawnSync(process.execPath, [join(root, "scripts/beside-gate.mjs"), "stall-run", ...files.map(({ file }) => file)], { stdio: "inherit" });
  if (gate.status) return gate.status;
  mkdirSync(folder, { recursive: true });
  const out = resolve(folder);
  const env = cleanEnv();
  // What the files start has been let through with this run.
  env.OPENRIG_BESIDE_GATE = "1";
  for (const [signal, code] of [["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]]) process.on(signal, () => endRuns(env, code));
  for (const event of ["uncaughtException", "unhandledRejection"]) process.on(event, (error) => { console.error(error); endRuns(env, 1); });
  const total = files.length;
  let failures = 0, unfrozen = 0, done = 0;
  const next = async () => {
    for (let entry; (entry = files.shift());) {
      const { code, stalls, seconds, failed, tail } = await runStalled(entry, out, env);
      const outcome = outcomeOf({ code, stalls });
      done++;
      if (outcome === "FAIL") failures++;
      if (outcome === "none") unfrozen++;
      appendFileSync(join(out, "results.tsv"), `${[code, entry.file, seconds, stalls, failed.join(" | ")].join("\t")}\n`);
      console.log(`${done}/${total} ${outcome.padEnd(4)} ${entry.file} (${seconds} s, ${stalls} stalls)`);
      if (code) console.log(failed.length ? failed.map((line) => `  ${line}`).join("\n") : tail);
    }
  };
  await Promise.all(Array.from({ length: lanes }, next));
  console.log(`${total} file(s): ${total - failures - unfrozen} passed with stalls, ${failures} failed, ${unfrozen} ended before the first stall`);
  if (running.size) endRuns(env, 1);
  return failures ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
