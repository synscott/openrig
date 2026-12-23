#!/usr/bin/env node
// Fork only (not upstream): change the installed OpenRig build without `rig` ever being missing.
//
//   node scripts/switch-build.mjs prepare <tarball>    install it beside the live build; seats keep working
//   node scripts/switch-build.mjs switch <commit>      with the daemon stopped, swap the two builds in one step
//
// Both take --standby <dir> (default ~/openrig-builds/standby) and --prefix <npm prefix> (default `npm prefix -g`).
// `npm install -g` empties the installed package's folder and fills it again, about half a minute without `rig`. Here the
// slow part happens in the standby folder. The switch then exchanges the two package folders with one system call, so
// every path stays the same and always leads to a whole build. The old build is in standby afterwards: `switch <old commit>`
// goes back. The next `prepare` replaces it, so keep each build's tarball. Exit 0 done, 1 refused or failed.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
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

function switchTo(live, standby, commit) {
  if (existsSync(incompleteMark(standby))) throw new Refused(`The last install into ${standby} didn't finish; run prepare again.`);
  const [from, to] = [packageIn(live), packageIn(standby)];
  for (const dir of [from, to]) {
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Refused(`${dir} isn't a folder with a build in it.`);
  }
  const next = versionIn(standby);
  if (!isBuild(next, commit)) throw new Refused(`standby holds ${next ?? "a build that doesn't run"}, not ${commit}.`);
  const running = daemonsIn(from);
  if (running.length > 0) throw new Refused(`The installed daemon still runs (pid ${running.join(", ")}). Stop it with: rig daemon stop`);

  const before = versionIn(live);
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

function main(argv) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { standby: { type: "string" }, prefix: { type: "string" } } });
  const [command, subject] = positionals;
  if (!["prepare", "switch"].includes(command) || !subject || positionals.length > 2 || (command === "switch" && !/^[0-9a-f]{7,40}$/.test(subject))) {
    throw new Refused("usage: switch-build.mjs prepare <tarball> | switch <commit> [--standby <dir>] [--prefix <npm prefix>]");
  }
  // The real path: it's what the daemon's own command line names.
  const live = realpathSync(values.prefix ?? spawnSync("npm", ["prefix", "-g"], { encoding: "utf8" }).stdout.trim());
  const standby = resolve(values.standby ?? join(homedir(), "openrig-builds", "standby"));
  if (command === "prepare") prepare(live, standby, subject);
  else switchTo(live, standby, subject);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(`switch-build: ${error.message}`);
  process.exitCode = 1;
}
