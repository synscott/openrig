#!/usr/bin/env node
// Fork only (not upstream): rehearse moving to a new build and back, on a private daemon, home and tmux server.
//
//   scripts/run-capped.sh 4G node --import tsx scripts/rollback-drill.mjs <running build's tarball> <new build's tarball>
//
// Run it from a checkout with its packages installed (npm ci). It takes the steps of fork/runbooks/upgrade-0.8.4.md, with
// scripts/switch-build.mjs, and checks at each build that `rig` is that build, every queue row written so far can be read,
// the stand-in seat kept its process, and OpenRig's plugin and skill copies are that build's. It then goes to a new build whose
// daemon can't start, made by breaking the private copy, and back. It stops at the first check that fails.
// Exit 0 passed, 1 failed or stopped. Ctrl-C, TERM or a closed terminal ends the command that runs, and the private daemon
// is still stopped. Not covered: the backup and its restore (scripts/restore-test.mjs), real Claude and Codex
// seats, Codex's own plugin copy, and the installed fleet, which it never touches.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareHermeticEnv } from "../packages/daemon/test/helpers/hermetic-env.ts";
import { parseRigVersion } from "./check-running-version.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SEAT = "dev-worker@scn-baton";
const LIVE_PORT = 7433;

const freePort = () => new Promise((done, fail) => {
  const server = createServer().on("error", fail);
  server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => done(port)); });
});

const tarballs = process.argv.slice(2).map((path) => resolve(path));
if (tarballs.length !== 2 || !tarballs.every((path) => existsSync(path))) {
  console.error("usage: rollback-drill.mjs <running build's tarball> <new build's tarball>");
  process.exit(1);
}
const stopped = new AbortController();
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => stopped.abort(new Error(`stopped by ${name}`)));

const npmCache = spawnSync("npm", ["config", "get", "cache"], { encoding: "utf8" }).stdout.trim();
const scaffold = prepareHermeticEnv({ baseEnv: { HOME: process.env.HOME, PATH: process.env.PATH, TERM: "xterm" } });
const live = join(scaffold.root, "live");
const standby = join(scaffold.root, "standby");
let started = false;

/** Runs a command and gives its output. A stop signal ends it, with everything in its process group (npm under
 *  switch-build.mjs), unless `mustFinish`: a daemon start or stop cut off halfway could leave a daemon nobody knows of. */
async function run(command, args, { timeout = 180_000, mustFinish = false } = {}) {
  if (!mustFinish) stopped.signal.throwIfAborted();
  const child = spawn(command, args, { cwd: scaffold.root, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const output = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"]) child[name].setEncoding("utf8").on("data", (text) => { output[name] += text; });
  const end = () => { try { process.kill(-child.pid, "SIGTERM"); } catch { /* already gone */ } };
  const timer = setTimeout(end, timeout);
  if (!mustFinish) stopped.signal.addEventListener("abort", end);
  try {
    const [status, signal] = await once(child, "close");
    if (!mustFinish) stopped.signal.throwIfAborted();
    if (status !== 0) throw new Error(`${[command, ...args].join(" ")}: exit ${status ?? signal}\n${output.stdout}${output.stderr}`.trim());
    return output.stdout.trim();
  } finally {
    clearTimeout(timer);
    stopped.signal.removeEventListener("abort", end);
  }
}
const rig = (...args) => run(join(live, "bin", "rig"), args);
const switchBuild = (args, options) => run(process.execPath, [join(REPO, "scripts", "switch-build.mjs"), ...args, "--prefix", live, "--standby", standby], { timeout: 600_000, ...options });
const buildIn = async (prefix) => {
  const text = await run(join(prefix, "bin", "rig"), ["--version"]);
  const { commit, dirty } = parseRigVersion(text);
  if (!commit || dirty) throw new Error(`${text} names no clean commit, so the builds can't be told apart.`);
  return commit;
};
const seatPid = async () => (await run("tmux", ["list-panes", "-a", "-F", "#{session_name} #{pane_pid}"])).split("\n")
  .find((line) => line.startsWith(`${SEAT} `))?.split(" ")[1];

/** How many migrations the private database has had, or null without one. */
async function migrations() {
  const database = join(scaffold.openrigHome, "openrig.sqlite");
  if (!existsSync(database)) return null;
  return Number(await run("python3", ["-c", "import sqlite3,sys; print(sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True).execute('select count(*) from schema_migrations').fetchone()[0])", database]));
}

const plugin = join(scaffold.openrigHome, "plugins", "openrig-core");
const savedEnv = join(scaffold.root, "daemon-env.bin");
/** Keeps the running daemon's environment, as the runbook does before a stop. */
function saveEnvironment() {
  const { pid: daemonPid } = JSON.parse(readFileSync(join(scaffold.openrigHome, "daemon.json"), "utf8"));
  writeFileSync(savedEnv, readFileSync(`/proc/${daemonPid}/environ`), { mode: 0o600 });
}

const daemon = (...args) => run(join(live, "bin", "rig"), ["daemon", ...args], { mustFinish: true });
async function start() {
  stopped.signal.throwIfAborted();
  started = true;
  await daemon("start", "--port", String(port));
}
async function stop() {
  await daemon("stop");
  started = false;
}

/** The switch, the move of the copies and the start, in one command. It includes a start, so it's never cut off. */
async function switchAndStart(commit) {
  stopped.signal.throwIfAborted();
  started = true;
  await switchBuild(["switch", commit, "--start", savedEnv, "--keep", "OPENRIG_HOME,OPENRIG_PORT,OPENRIG_NO_KERNEL"], { mustFinish: true });
}

const rows = [];
let pid;
/** What must hold on every build, then one more row written by it. */
async function check(commit) {
  const build = await buildIn(live);
  if (build !== commit) throw new Error(`rig is ${build}, not ${commit}.`);
  for (const row of rows) {
    if (!(await rig("queue", "show", row.id, "--full", "--json")).includes(row.body)) throw new Error(`${commit} can't read the row ${row.by} wrote.`);
  }
  if (!(await rig("ps", "--nodes", "-A", "--json")).includes(SEAT)) throw new Error(`${commit} doesn't list the seat.`);
  const pidNow = await seatPid();
  if (!pid || pidNow !== pid) throw new Error(`The seat's process was ${pid} and is ${pidNow ?? "gone"}.`);
  await run("diff", ["-rq", join(live, "lib", "node_modules", "@openrig", "cli", "daemon", "assets", "plugins", "openrig-core"), plugin]);
  const body = `written by ${commit}, row ${rows.length + 1}`;
  const id = /qitem-[\w-]+/.exec(await rig("queue", "create", "--source", "drill@local", "--destination", SEAT, "--no-nudge", "--body", body, "--json"))?.[0];
  if (!id) throw new Error(`${commit} wrote no queue row.`);
  rows.push({ id, body, by: commit });
  console.log(`ok: ${commit} runs, reads ${rows.length - 1} earlier row(s) and wrote one; seat process ${pid}; plugin copy is its own; ${await migrations() ?? "unknown"} migrations`);
}

let env = { ...scaffold.env, npm_config_cache: npmCache };
let port;
try {
  port = await freePort();
  if (port === LIVE_PORT) throw new Error(`Got the live port ${LIVE_PORT}; run it again.`);
  env = { ...env, OPENRIG_PORT: String(port), PATH: `${join(live, "bin")}:${env.PATH}` };

  mkdirSync(live);
  await run("npm", ["install", "-g", "--prefix", live, "--no-audit", "--no-fund", tarballs[0]], { timeout: 600_000 });
  const old = await buildIn(live);
  await start();
  const specs = join(scaffold.root, "specs");
  cpSync(join(REPO, "packages", "daemon", "test", "fixtures", "scenarios"), specs, { recursive: true });
  mkdirSync(join(scaffold.root, "seat"));
  await rig("up", join(specs, "topo-stub-baton.yaml"), "--yes", "--cwd", join(scaffold.root, "seat"));
  pid = await seatPid();
  await check(old);

  await switchBuild(["prepare", tarballs[1]]);
  const next = await buildIn(standby);
  if (next === old) throw new Error(`Both tarballs are build ${old}.`);
  saveEnvironment();
  await stop();
  await switchAndStart(next);
  await check(next);

  saveEnvironment();
  await stop();
  await switchAndStart(old);
  await check(old);

  // The new build doesn't start: the only saved environment is the one from before the switch.
  writeFileSync(join(standby, "lib", "node_modules", "@openrig", "cli", "daemon", "dist", "index.js"), "process.exit(1);\n");
  saveEnvironment();
  await stop();
  const failure = await switchAndStart(next).then(() => null, (error) => error);
  if (!/didn't start/.test(failure?.message)) throw new Error(`A daemon that can't start gave: ${failure?.message ?? "a successful switch"}`);
  await switchAndStart(old);
  await check(old);
  console.log(`DRILL PASSED: ${old} to ${next} and back, also when ${next} doesn't start`);
} catch (error) {
  console.error(`DRILL FAILED: ${error.message}`);
  process.exitCode = 1;
} finally {
  try {
    if (started) await stop();
    scaffold.cleanup();
  } catch (error) {
    console.error(`The private daemon may still run, so its files stay in ${scaffold.root}: ${error.message}`);
    process.exitCode = 1;
  }
}
