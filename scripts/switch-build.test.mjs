import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./switch-build.mjs", import.meta.url));
const linuxOnly = { skip: process.platform === "linux" ? false : "the exchange is a Linux call" };
const OLD = "aaaaaaaa";
const NEW = "bbbbbbbb";

/** The files of a stand-in @openrig/cli: a `rig` that prints its version, and a daemon that stays up. */
function writePackage(root, commit, reports = commit) {
  mkdirSync(join(root, "dist"), { recursive: true });
  mkdirSync(join(root, "daemon", "dist"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@openrig/cli", version: "1.0.0", bin: { rig: "dist/bin-wrapper.js" } }));
  writeFileSync(join(root, "dist", "bin-wrapper.js"), `#!/bin/sh\necho "1.0.0 (${reports})"\n`, { mode: 0o755 });
  writeFileSync(join(root, "daemon", "dist", "index.js"), "console.log('up'); setInterval(() => {}, 1000);\n");
  writeFileSync(join(root, "build"), commit);
}
const packageIn = (prefix) => join(prefix, "lib", "node_modules", "@openrig", "cli");
function install(prefix, commit, reports) {
  writePackage(packageIn(prefix), commit, reports);
  mkdirSync(join(prefix, "bin"), { recursive: true });
  symlinkSync("../lib/node_modules/@openrig/cli/dist/bin-wrapper.js", join(prefix, "bin", "rig"));
}
function setup(t, { standby = true, reports } = {}) {
  const root = mkdtempSync(join(tmpdir(), "openrig-switch-build-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dirs = { root, live: join(root, "live"), standby: join(root, "standby") };
  install(dirs.live, OLD);
  if (standby) install(dirs.standby, NEW, reports);
  const run = (...args) => spawnSync(process.execPath, [script, ...args, "--prefix", dirs.live, "--standby", dirs.standby],
    { encoding: "utf8", timeout: 60_000 });
  const build = (prefix) => readFileSync(join(packageIn(prefix), "build"), "utf8");
  return { ...dirs, run, build };
}

test("switches to the build beside, keeps the old one there, and goes back the same way", linuxOnly, (t) => {
  const s = setup(t);
  const there = s.run("switch", NEW);
  assert.equal(there.status, 0, there.stderr);
  assert.deepEqual([s.build(s.live), s.build(s.standby)], [NEW, OLD]);
  const back = s.run("switch", OLD);
  assert.equal(back.status, 0, back.stderr);
  assert.deepEqual([s.build(s.live), s.build(s.standby)], [OLD, NEW]);
});

test("rig is there the whole time", linuxOnly, async (t) => {
  const s = setup(t);
  const stop = join(s.root, "stop");
  const watcher = spawn("sh", ["-c", 'n=0; while [ ! -e "$2" ]; do [ -x "$1" ] || echo missing; n=$((n+1)); done; echo "looked $n"', "sh",
    join(s.live, "bin", "rig"), stop], { stdio: ["ignore", "pipe", "inherit"] });
  let seen = "";
  watcher.stdout.on("data", (chunk) => { seen += chunk; });
  const closed = new Promise((resolve) => watcher.on("close", resolve));
  try {
    for (const commit of [NEW, OLD, NEW, OLD, NEW]) assert.equal(s.run("switch", commit).status, 0);
  } finally {
    writeFileSync(stop, "");
    await closed;
  }
  assert.match(seen, /^looked [1-9]\d*\n$/);
});

test("refuses while the installed daemon runs", linuxOnly, async (t) => {
  const s = setup(t);
  const daemon = spawn(process.execPath, [join(packageIn(s.live), "daemon", "dist", "index.js")], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => daemon.kill("SIGKILL"));
  await new Promise((resolve) => daemon.stdout.once("data", resolve));
  const r = s.run("switch", NEW);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /daemon still runs/);
  assert.equal(s.build(s.live), OLD);
});

test("refuses a build beside that isn't the one asked for, or whose install didn't finish", linuxOnly, (t) => {
  const s = setup(t);
  assert.match(s.run("switch", "cccccccc").stderr, /standby holds 1\.0\.0 \(bbbbbbbb\)/);
  writeFileSync(join(s.standby, "incomplete"), "");
  assert.match(s.run("switch", NEW).stderr, /didn't finish/);
  assert.equal(s.build(s.live), OLD);
});

test("puts the old build back when the new one doesn't answer from its new place", linuxOnly, (t) => {
  const s = setup(t);
  // Answers beside the live one, and fails once it's in the live folder.
  writeFileSync(join(packageIn(s.standby), "dist", "bin-wrapper.js"),
    `#!/bin/sh\ncase "$0" in "${s.live}"/*) exit 1 ;; esac\necho "1.0.0 (${NEW})"\n`, { mode: 0o755 });
  const r = s.run("switch", NEW);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /back on 1\.0\.0 \(aaaaaaaa\)/);
  assert.deepEqual([s.build(s.live), s.build(s.standby)], [OLD, NEW]);
});

test("links a command the new build adds", linuxOnly, (t) => {
  const s = setup(t);
  symlinkSync("../lib/node_modules/@openrig/cli/dist/bin-wrapper.js", join(s.standby, "bin", "rig-extra"));
  assert.equal(s.run("switch", NEW).status, 0);
  assert.equal(readlinkSync(join(s.live, "bin", "rig-extra")), "../lib/node_modules/@openrig/cli/dist/bin-wrapper.js");
});

test("prepare installs a tarball beside the live build and leaves that alone", linuxOnly, (t) => {
  const s = setup(t, { standby: false });
  const source = join(s.root, "source");
  writePackage(source, NEW);
  const packed = spawnSync("npm", ["pack", "--pack-destination", s.root], { cwd: source, encoding: "utf8", timeout: 60_000 });
  assert.equal(packed.status, 0, packed.stderr);
  const r = s.run("prepare", join(s.root, packed.stdout.trim().split("\n").at(-1)));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ready: 1\.0\.0 \(bbbbbbbb\)/);
  assert.deepEqual([s.build(s.live), s.build(s.standby)], [OLD, NEW]);
  assert.equal(existsSync(join(s.standby, "incomplete")), false);
});

test("a failed prepare leaves a mark that stops the switch", linuxOnly, (t) => {
  const s = setup(t);
  assert.equal(s.run("prepare", join(s.root, "no-such.tgz")).status, 1);
  assert.match(s.run("switch", NEW).stderr, /didn't finish/);
});
