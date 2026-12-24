#!/usr/bin/env node
// Fork only (not upstream): change the installed OpenRig build without `rig` ever being missing.
//
//   node scripts/switch-build.mjs prepare <tarball>    install it beside the live build; seats keep working
//   node scripts/switch-build.mjs switch <commit>      with the daemon stopped, swap the two builds in one step
//     --start <file>     then also move OpenRig's plugin and skill copies aside, and start the daemon with the environment
//                        saved in <file> (NUL-separated, as in /proc/<pid>/environ)
//     --keep <names>     OPENRIG_* settings to start it with, comma-separated; one that isn't the default is refused otherwise
//
// Both take --standby <dir> (default ~/openrig-builds/standby) and --prefix <npm prefix> (default `npm prefix -g`).
// `npm install -g` empties the installed package's folder and fills it again, about half a minute without `rig`. Here the
// slow part happens in the standby folder. The switch then exchanges the two package folders with one system call, so
// every path stays the same and always leads to a whole build. The old build is in standby afterwards: `switch <old commit>`
// goes back. The next `prepare` replaces it, so keep each build's tarball. Exit 0 done, 1 refused or failed.
//
// With --start it stops when a daemon runs or something listens on its port, before the swap and again before the move:
// any seat's `rig up` can start one meanwhile. Stop that one and run the same command again; what's done already is
// skipped. The daemon replaces a plugin or skill copy only when the version number goes up, and writes a missing one at
// its start, so moving them aside gives every build its own, forward and back. They're kept in <standby>/../copies, in a new
// folder each time.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseRigVersion } from "./check-running-version.mjs";

class Refused extends Error {}

const packageIn = (prefix) => join(prefix, "lib", "node_modules", "@openrig", "cli");
const incompleteMark = (standby) => join(standby, "incomplete");

/** What the build in this prefix prints for `rig --version`, or null when it can't. */
function versionIn(prefix) {
  const run = spawnSync(join(prefix, "bin", "rig"), ["--version"], { encoding: "utf8", timeout: 30_000 });
  return run.status === 0 ? run.stdout.trim() : null;
}

function isBuild(versionText, commit) {
  const build = parseRigVersion(versionText ?? "");
  return Boolean(build.commit) && !build.dirty && (commit.startsWith(build.commit) || build.commit.startsWith(commit));
}

/** Swaps two folders on one filesystem in one step. Node has no call for it, so Python makes it. */
function exchange(a, b) {
  const code = "import ctypes,os,sys; c=ctypes.CDLL(None,use_errno=True); "
    + "r=c.renameat2(-100,os.fsencode(sys.argv[1]),-100,os.fsencode(sys.argv[2]),2); " // AT_FDCWD, RENAME_EXCHANGE
    + "r and sys.exit(os.strerror(ctypes.get_errno()))";
  const run = spawnSync("python3", ["-c", code, a, b], { encoding: "utf8" });
  if (run.status !== 0) throw new Refused(`Couldn't exchange ${a} and ${b}: ${run.stderr?.trim() || run.error?.message}`);
}

/** Processes running the daemon in this package folder. */
function daemonsIn(packageDir) {
  const entry = join(packageDir, "daemon", "dist", "index.js");
  return readdirSync("/proc").filter((pid) => {
    if (!/^\d+$/.test(pid)) return false;
    try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(entry); } catch { return false; }
  });
}

/** The real path, also when the end of it doesn't exist yet. */
function real(path) {
  try { return realpathSync(path); } catch { return dirname(path) === path ? path : join(real(dirname(path)), basename(path)); }
}

/** An install into standby must not reach the live build, by its own path or through a link. */
function refuseSamePlace(live, standby) {
  for (const place of [(prefix) => prefix, packageIn]) {
    const [a, b] = [real(place(live)), real(place(standby))];
    if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
      throw new Refused(`${standby} and the live build in ${live} share a place (${a}, ${b}); name another folder with --standby. Nothing was changed.`);
    }
  }
}

function prepare(live, standby, tarball) {
  mkdirSync(standby, { recursive: true, mode: 0o700 });
  if (statSync(standby).dev !== statSync(live).dev) throw new Refused(`${standby} isn't on the same filesystem as ${live}; name another with --standby.`);
  writeFileSync(incompleteMark(standby), "");
  const run = spawnSync("npm", ["install", "-g", "--prefix", standby, "--no-audit", "--no-fund", resolve(tarball)], { stdio: ["ignore", "inherit", "inherit"] });
  const version = run.status === 0 ? versionIn(standby) : null;
  if (!version) throw new Refused("The install beside the live build failed. The live build is unchanged.");
  rmSync(incompleteMark(standby));
  console.log(`ready: ${version} in ${standby}. The live build is still ${versionIn(live)}.`);
}

const listens = (port) => new Promise((done) => {
  const socket = connect(port, "127.0.0.1", () => { socket.destroy(); done(true); }).on("error", () => done(false));
});

/** The environment to start the daemon with, from the one saved of the daemon before it, and where that daemon lived. */
function readSaved(file, keep) {
  const saved = Object.fromEntries(readFileSync(file, "utf8").split("\0").filter((line) => line.indexOf("=") > 0)
    .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  if (!saved.HOME || !saved.PATH) throw new Refused(`${file} isn't a daemon's saved environment.`);
  const kept = (name, otherwise) => (keep.includes(name) && saved[name]) || otherwise;
  const openrigHome = kept("OPENRIG_HOME", join(saved.HOME, ".openrig"));
  const port = kept("OPENRIG_PORT", "7433");
  // What every start sets itself, so dropping it loses nothing.
  const defaults = {
    OPENRIG_HOME: openrigHome, OPENRIG_PORT: port, OPENRIG_DB: join(openrigHome, "openrig.sqlite"), OPENRIG_DAEMON_STATE_BY_LAUNCHER: "1",
    OPENRIG_TRANSCRIPTS_ENABLED: "true", OPENRIG_TRANSCRIPTS_PATH: join(openrigHome, "transcripts"),
  };
  const own = Object.keys(saved).filter((name) => /^(OPENRIG|RIGGED)_/.test(name) && !keep.includes(name));
  const lost = own.filter((name) => saved[name] !== defaults[name]);
  if (lost.length > 0) throw new Refused(`The start would lose these settings of the saved daemon: ${lost.join(", ")}. Name the ones it needs with --keep.`);
  for (const name of own) delete saved[name];
  return { file, env: saved, home: saved.HOME, openrigHome, port: Number(port) };
}

const VENDOR_MARK = ".openrig-vendor-version";
const pluginName = (manifest) => { try { return JSON.parse(readFileSync(manifest, "utf8")).name; } catch { return undefined; } };
const isOwnPlugin = (dir) => [".claude-plugin", ".codex-plugin"].some((folder) => pluginName(join(dir, folder, "plugin.json")) === "openrig-core");
/** OpenRig's own copies that are there now: its plugin, and the skill folders it marked as its own. Refuses a link, and a
 *  plugin folder that isn't OpenRig's: the daemon leaves such a folder alone, and moving it would put another in its place. */
function copiesIn({ home, openrigHome }) {
  // One of the two folders may be a link to the other: then its copies are named once.
  const seen = new Set();
  const skills = [".claude", ".agents"].map((dir) => join(home, dir, "skills"))
    .filter((root) => existsSync(root) && !seen.has(realpathSync(root)) && seen.add(realpathSync(root)))
    .flatMap((root) => readdirSync(root).map((name) => join(root, name)).filter((dir) => existsSync(join(dir, VENDOR_MARK))));
  const plugin = join(openrigHome, "plugins", "openrig-core");
  const copies = [plugin, ...skills].filter((dir) => lstatSync(dir, { throwIfNoEntry: false }));
  for (const copy of copies) {
    const why = lstatSync(copy).isSymbolicLink() ? "is a link" : copy === plugin && !isOwnPlugin(copy) ? "isn't a copy OpenRig made" : undefined;
    if (why) throw new Refused(`${copy} ${why}, so it isn't moved, and the start would use it as it is. Put it elsewhere yourself, or switch without --start.`);
  }
  return copies;
}

/** Where the build in this package folder has the original of a copy, or undefined when it doesn't ship it. */
function originalOf(copy, packageDir) {
  const plugins = join(packageDir, "daemon", "assets", "plugins"), name = basename(copy);
  return [join(plugins, name), join(plugins, "openrig-core", "skills", name), join(packageDir, "daemon", "assets", "skills", name)].find((dir) => existsSync(dir));
}

function moveAside(copies, { home, openrigHome }, keepIn) {
  if (copies.length === 0) return;
  mkdirSync(keepIn, { recursive: true, mode: 0o700 });
  const folder = mkdtempSync(join(keepIn, `${new Date().toISOString().replace(/[:.]/g, "-")}-`));
  for (const copy of copies) {
    const to = join(folder, copy.startsWith(`${openrigHome}/`) ? join(".openrig", relative(openrigHome, copy)) : relative(home, copy));
    mkdirSync(dirname(to), { recursive: true });
    renameSync(copy, to);
  }
  console.log(`moved aside, into ${folder}: ${copies.join(", ")}`);
}

/** Moves the copies aside and starts the installed build's daemon, then compares what it wrote with what the build ships. */
function startInstalled(live, saved, keepIn, wayBack) {
  const before = copiesIn(saved);
  moveAside(before, saved, keepIn);
  const run = spawnSync(join(live, "bin", "rig"), ["daemon", "start"], { cwd: saved.home, env: saved.env, encoding: "utf8" });
  const said = `${run.stdout ?? ""}${run.stderr ?? ""}${run.error?.message ?? ""}`.trim();
  // The start gave up waiting, and its daemon still runs. Going back now could stop a long migration halfway. rig daemon start
  // finishes that start only while the same process answers; otherwise it could start another, without the saved environment.
  const pending = /pending after the readiness deadline \(child PID (\d+)\).*Launch endpoint: (\S+\/healthz)/s.exec(said)
    ?? /Daemon child (\d+) responds at (\S+\/healthz), but/.exec(said);
  if (pending) {
    const [, pid, url] = pending;
    throw new Refused(`${versionIn(live)} is installed, and its daemon (pid ${pid}) is still starting: ${said}\n`
      + `Start nothing, and don't go back yet. Look at ${join(saved.openrigHome, "daemon.log")}, and ask that daemon itself: curl -s ${url}\n`
      + `- Only if it answers with "status":"ok" and "pid":${pid}, run rig daemon start. That finishes this start.\n`
      + `- No such answer, and ps -p ${pid} still shows it: wait, and ask again.\n`
      + `- ps -p ${pid} no longer shows it: it ended before it was ready. Run this same command again; it starts with the saved environment.\n`
      + "The plugin and skill copies weren't compared with the build's own.");
  }
  // Not the exit code: that's also 1 when only Studio failed, and 0 when it finished a start someone else began.
  if (!/^Daemon started on port /m.test(run.stdout ?? "")) {
    throw new Refused(`${versionIn(live)} is installed, but it didn't start: ${said}\n`
      + "If another start got in between, stop that daemon with rig daemon stop and run this command again.\n"
      + `To go back: ${wayBack}`);
  }
  console.log(said);
  const wrong = [];
  for (const copy of new Set([join(saved.openrigHome, "plugins", "openrig-core"), ...before, ...copiesIn(saved)])) {
    const original = originalOf(copy, packageIn(live));
    if (!original) { console.log(`this build doesn't ship ${copy}`); continue; }
    const diff = spawnSync("diff", ["-rq", "-x", VENDOR_MARK, original, copy], { encoding: "utf8" });
    if (diff.status !== 0) wrong.push(`${diff.stdout}${diff.stderr}`.trim());
  }
  if (wrong.length > 0) throw new Refused(`The daemon runs, but these copies aren't this build's own (skills named in skills.core_leave_out are meant to be missing):\n${wrong.join("\n")}`);
  if (run.status !== 0) throw new Refused("The daemon runs, but its start reported the problem above.");
  console.log("the plugin and skill copies are this build's own");
}

function install(live, standby, commit) {
  const before = versionIn(live);
  if (isBuild(before, commit)) { console.log(`already installed: ${before}.`); return; }
  if (existsSync(incompleteMark(standby))) throw new Refused(`The last install into ${standby} didn't finish; run prepare again.`);
  const [from, to] = [packageIn(live), packageIn(standby)];
  for (const dir of [from, to]) {
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Refused(`${dir} isn't a folder with a build in it.`);
  }
  const next = versionIn(standby);
  if (!isBuild(next, commit)) throw new Refused(`standby holds ${next ?? "a build that doesn't run"}, not ${commit}.`);

  exchange(from, to);
  const now = versionIn(live);
  if (!isBuild(now, commit)) {
    try { exchange(from, to); } catch (error) {
      throw new Refused(`The new build printed ${now ?? "nothing"} and is still installed, because putting the old one back failed: ${error.message}. The old build is in ${standby}.`);
    }
    throw new Refused(`The new build printed ${now ?? "nothing"} once installed, so it's back on ${versionIn(live)}.`);
  }
  // A command only the new build has. One only the old build had keeps its link, for going back.
  for (const name of readdirSync(join(standby, "bin"))) {
    if (!lstatSync(join(live, "bin", name), { throwIfNoEntry: false })) symlinkSync(readlinkSync(join(standby, "bin", name)), join(live, "bin", name));
  }
  console.log(`installed: ${now}. ${before} is in ${standby}.`);
}

async function switchTo(live, standby, commit, saved) {
  const refuseBesideDaemon = async (then) => {
    const running = daemonsIn(packageIn(live));
    if (running.length > 0) throw new Refused(`The installed daemon still runs (pid ${running.join(", ")}). Stop it with: rig daemon stop. ${then}`);
    if (saved && await listens(saved.port)) throw new Refused(`Something listens on ${saved.port}. ${then}`);
  };
  await refuseBesideDaemon(isBuild(versionIn(live), commit)
    ? `${commit} is already installed, so keep the backup from before the switch: one made now can hold a database this build has changed.`
    : "If it was started after your backup, make the backup again: this one misses what it wrote.");
  if (!saved) return install(live, standby, commit);

  const keepIn = join(dirname(standby), "copies");
  const device = statSync(dirname(standby)).dev;
  const elsewhere = copiesIn(saved).filter((dir) => lstatSync(dir).dev !== device);
  if (elsewhere.length > 0) throw new Refused(`${elsewhere.join(", ")}: not on the same filesystem as ${keepIn}, so it can't be moved there in one step.`);
  install(live, standby, commit);
  await refuseBesideDaemon(`It was started during the switch. ${commit} is installed; the plugin and skill copies haven't been moved. Once it's stopped, run this command again.`);
  const other = parseRigVersion(versionIn(standby) ?? "").commit ?? "<commit>";
  const keep = saved.keep.length > 0 ? ` --keep ${saved.keep.join(",")}` : "";
  startInstalled(live, saved, keepIn, `node scripts/switch-build.mjs switch ${other} --start ${saved.file}${keep}`);
}

async function main(argv) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true,
    options: { standby: { type: "string" }, prefix: { type: "string" }, start: { type: "string" }, keep: { type: "string" } } });
  const [command, subject] = positionals;
  if (!["prepare", "switch"].includes(command) || !subject || positionals.length > 2 || (command === "switch" && !/^[0-9a-f]{7,40}$/.test(subject))
    || (values.start !== undefined && command !== "switch") || (values.keep !== undefined && values.start === undefined)) {
    throw new Refused("usage: switch-build.mjs prepare <tarball> | switch <commit> [--start <saved environment> [--keep <names>]] [--standby <dir>] [--prefix <npm prefix>]");
  }
  // The real path: it's what the daemon's own command line names.
  const live = realpathSync(values.prefix ?? spawnSync("npm", ["prefix", "-g"], { encoding: "utf8" }).stdout.trim());
  const standby = resolve(values.standby ?? join(homedir(), "openrig-builds", "standby"));
  refuseSamePlace(live, standby);
  if (command === "prepare") return prepare(live, standby, subject);
  const keep = (values.keep ?? "").split(",").filter(Boolean);
  return switchTo(live, standby, subject, values.start === undefined ? undefined : { ...readSaved(resolve(values.start), keep), keep });
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(`switch-build: ${error.message}`);
  process.exitCode = 1;
}
