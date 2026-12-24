import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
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

test("refuses a standby that is the live build's place, inside it or around it, also through a link, and touches neither", linuxOnly, (t) => {
  const s = setup(t);
  // An npm that would show up in the live build, if it were ever reached.
  mkdirSync(join(s.root, "fake"));
  writeFileSync(join(s.root, "fake", "npm"), `#!/bin/sh\ntouch "${s.root}/npm-ran"\n`, { mode: 0o755 });
  symlinkSync(s.live, join(s.root, "link"));
  mkdirSync(join(s.root, "linked-lib"));
  symlinkSync(join(s.live, "lib"), join(s.root, "linked-lib", "lib"));
  for (const standby of [s.live, join(s.root, "link"), join(s.root, "link", "new"), join(s.live, "standby"), s.root, join(s.root, "linked-lib")]) {
    for (const args of [["prepare", "build.tgz"], ["switch", NEW]]) {
      const r = spawnSync(process.execPath, [script, ...args, "--prefix", s.live, "--standby", standby],
        { encoding: "utf8", timeout: 60_000, env: { ...process.env, PATH: `${join(s.root, "fake")}:${process.env.PATH}` } });
      assert.equal(r.status, 1, standby);
      assert.match(r.stderr, /share a place/);
      assert.equal(existsSync(join(standby, "incomplete")), false, standby);
    }
  }
  assert.equal(existsSync(join(s.root, "npm-ran")), false);
  assert.deepEqual(readdirSync(s.live).sort(), ["bin", "lib"]);
  assert.equal(s.build(s.live), OLD);
});

const COPIES = [".openrig/plugins/openrig-core", ".claude/skills/refocusing", ".agents/skills/rigs"];
const ORIGINALS = ["plugins/openrig-core", "plugins/openrig-core/skills/refocusing", "skills/rigs"];

/** A `rig` whose `daemon start` writes the missing copies, as a real start does, and keeps the environment it got. */
const startingRig = (commit) => `#!/bin/sh
package=$(dirname "$(dirname "$(readlink -f "$0")")")
if [ "$1 $2" != "daemon start" ]; then echo "1.0.0 (${commit})"; exit; fi
[ ! -e "$package/broken" ] || { echo "the daemon exited"; exit 1; }
[ ! -e "$package/slow" ] || { echo "Daemon startup is pending after the readiness deadline (child PID 1). Readiness is not confirmed; child left running and startup reservation retained. Last probe: fetch failed. Launch endpoint: http://127.0.0.1:$OPENRIG_PORT/healthz. Inspect that URL." >&2; exit 1; }
[ ! -e "$package/stuck" ] || { echo "The start failed. Child PID 1 exit is unconfirmed; startup reservation retained. Inspect daemon-start.lock and daemon.log before recovery." >&2; exit 1; }
env > "$HOME/started-with"
copy() { [ -e "$HOME/$2" ] || { mkdir -p "$(dirname "$HOME/$2")"; cp -r "$package/daemon/assets/$1" "$HOME/$2"; }; }
${ORIGINALS.map((original, i) => `copy ${original} ${COPIES[i]}`).join("\n")}
touch "$HOME/.claude/skills/refocusing/.openrig-vendor-version" "$HOME/.agents/skills/rigs/.openrig-vendor-version"
echo "Daemon started on port $OPENRIG_PORT (pid 1)"
`;

/** Two builds with their own plugin and skill files, a home with the old one's copies, and the old daemon's saved environment. */
async function setupStart(t, { settings = {} } = {}) {
  const s = setup(t);
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  const free = () => new Promise((done) => server.close(done));
  t.after(() => server.close());
  const home = join(s.root, "home");
  for (const [prefix, commit] of [[s.live, OLD], [s.standby, NEW]]) {
    writeFileSync(join(packageIn(prefix), "dist", "bin-wrapper.js"), startingRig(commit), { mode: 0o755 });
    for (const original of ORIGINALS) {
      mkdirSync(join(packageIn(prefix), "daemon", "assets", original), { recursive: true });
      writeFileSync(join(packageIn(prefix), "daemon", "assets", original, "made-by"), commit);
    }
    const manifest = join(packageIn(prefix), "daemon", "assets", ORIGINALS[0], ".claude-plugin");
    mkdirSync(manifest);
    writeFileSync(join(manifest, "plugin.json"), JSON.stringify({ name: "openrig-core", version: "1.0.0" }));
  }
  const saved = join(s.root, "daemon-env.bin");
  const environment = { HOME: home, PATH: process.env.PATH, FROM: "the old daemon", OPENRIG_PORT: String(port), ...settings };
  writeFileSync(saved, Object.entries(environment).map(([name, value]) => `${name}=${value}\0`).join(""));
  mkdirSync(home);
  const first = spawnSync(join(s.live, "bin", "rig"), ["daemon", "start"], { env: environment, encoding: "utf8" });
  assert.equal(first.status, 0, first.stderr);
  const start = (commit) => s.run("switch", commit, "--start", saved, "--keep", "OPENRIG_PORT");
  const copies = () => COPIES.map((copy) => { try { return readFileSync(join(home, copy, "made-by"), "utf8"); } catch { return null; } });
  const keptFolders = () => { try { return readdirSync(join(s.root, "copies")).sort(); } catch { return []; } };
  return { ...s, home, free, start, copies, keptFolders };
}

test("--start gives each build its own plugin and skill copies, and keeps the earlier ones, each time", linuxOnly, async (t) => {
  const s = await setupStart(t);
  await s.free();
  for (const [commit, before] of [[NEW, OLD], [OLD, NEW], [NEW, OLD]]) {
    const r = s.start(commit);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual([s.build(s.live), ...s.copies()], [commit, commit, commit, commit]);
    const kept = join(s.root, "copies", s.keptFolders().at(-1));
    assert.deepEqual(COPIES.map((copy) => readFileSync(join(kept, copy, "made-by"), "utf8")), [before, before, before]);
  }
  assert.equal(s.keptFolders().length, 3);
});

test("--start uses the saved environment, not the caller's", linuxOnly, async (t) => {
  const s = await setupStart(t);
  await s.free();
  process.env.FROM = "the caller";
  process.env.ONLY_THE_CALLER = "1";
  t.after(() => { delete process.env.FROM; delete process.env.ONLY_THE_CALLER; });
  assert.equal(s.start(NEW).status, 0);
  const env = readFileSync(join(s.home, "started-with"), "utf8");
  assert.match(env, /^FROM=the old daemon$/m);
  assert.doesNotMatch(env, /ONLY_THE_CALLER/);
});

test("--start refuses to lose a setting of the saved daemon, and changes nothing", linuxOnly, async (t) => {
  const s = await setupStart(t, { settings: { OPENRIG_DB: "/elsewhere/openrig.sqlite" } });
  await s.free();
  const r = s.start(NEW);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /would lose .*OPENRIG_DB/);
  assert.deepEqual([s.build(s.live), ...s.copies(), s.keptFolders().length], [OLD, OLD, OLD, OLD, 0]);
});

test("--start refuses a plugin or skill copy that is a link or isn't OpenRig's, and changes nothing", linuxOnly, async (t) => {
  const s = await setupStart(t);
  await s.free();
  const [plugin, skill] = [join(s.home, COPIES[0]), join(s.home, COPIES[1])];
  const elsewhere = join(s.root, "elsewhere");
  const refused = (why) => {
    const r = s.start(NEW);
    assert.equal(r.status, 1);
    assert.match(r.stderr, why);
    assert.deepEqual([s.build(s.live), s.build(s.standby), ...s.copies(), s.keptFolders().length], [OLD, NEW, OLD, OLD, OLD, 0]);
  };
  for (const copy of [plugin, skill]) {
    renameSync(copy, elsewhere);
    symlinkSync(elsewhere, copy);
    refused(/is a link/);
    assert.equal(readlinkSync(copy), elsewhere);
    rmSync(copy);
    renameSync(elsewhere, copy);
  }
  const manifest = join(plugin, ".claude-plugin", "plugin.json");
  writeFileSync(manifest, JSON.stringify({ name: "someone-elses", version: "1.0.0" }));
  refused(/isn't a copy OpenRig made/);
  rmSync(manifest);
  refused(/isn't a copy OpenRig made/);
});

test("--start refuses when something listens on the daemon's port, and changes nothing", linuxOnly, async (t) => {
  const s = await setupStart(t);
  const r = s.start(NEW);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Something listens on/);
  assert.deepEqual([s.build(s.live), ...s.copies(), s.keptFolders().length], [OLD, OLD, OLD, OLD, 0]);
});

test("--start leaves the copies alone when a daemon started during the switch, and finishes once it's stopped", linuxOnly, async (t) => {
  const s = await setupStart(t);
  await s.free();
  // The new build's first answer from the live folder also starts its daemon, as a seat's `rig up` could at that moment.
  const wrapper = join(packageIn(s.standby), "dist", "bin-wrapper.js");
  const pidFile = join(s.root, "intruder");
  writeFileSync(wrapper, readFileSync(wrapper, "utf8").replace("#!/bin/sh\n", `#!/bin/sh
case "$0" in "${s.live}"/*) [ -e "${pidFile}" ] || { "${process.execPath}" "${packageIn(s.live)}/daemon/dist/index.js" </dev/null >/dev/null 2>&1 & echo $! > "${pidFile}"; while ! grep -qa index.js "/proc/$!/cmdline"; do sleep 0.01; done; } ;; esac
`), { mode: 0o755 });
  const stopIntruder = () => { try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* not started, or gone */ } };
  t.after(stopIntruder);

  const r = s.start(NEW);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /daemon still runs.*started during the switch/s);
  assert.deepEqual([s.build(s.live), ...s.copies()], [NEW, OLD, OLD, OLD]);

  assert.match(s.start(NEW).stderr, /already installed, so keep the backup from before the switch/);

  const pid = Number(readFileSync(pidFile, "utf8"));
  stopIntruder();
  const runs = () => { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8") !== ""; } catch { return false; } };
  while (runs()) await new Promise((done) => setTimeout(done, 20));
  const again = s.start(NEW);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(s.copies(), [NEW, NEW, NEW]);
});

test("--start names the way back when the new build doesn't start, and that way works", linuxOnly, async (t) => {
  const s = await setupStart(t);
  await s.free();
  writeFileSync(join(packageIn(s.standby), "broken"), "");
  const r = s.start(NEW);
  assert.equal(r.status, 1);
  assert.match(r.stderr, new RegExp(`didn't start: the daemon exited.*switch ${OLD} --start \\S+daemon-env\\.bin --keep OPENRIG_PORT`, "s"));
  const back = s.start(OLD);
  assert.equal(back.status, 0, back.stderr);
  assert.deepEqual([s.build(s.live), ...s.copies()], [OLD, OLD, OLD, OLD]);
});

test("--start names the daemon that is still starting and doesn't say to go back; the same command starts it once it's gone", linuxOnly, async (t) => {
  const s = await setupStart(t);
  await s.free();
  const slow = join(packageIn(s.live), "slow");
  writeFileSync(join(packageIn(s.standby), "slow"), "");
  const r = s.start(NEW);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /daemon \(pid 1\) is still starting: Daemon startup is pending.*don't go back yet\. Look at \S+daemon\.log.*curl -s http:\/\/127\.0\.0\.1:\d+\/healthz\n.*"pid":1, run rig daemon start/s);
  assert.doesNotMatch(r.stderr, /To go back:/);

  rmSync(slow);
  const again = s.start(NEW);
  assert.equal(again.status, 0, again.stderr);
  assert.match(readFileSync(join(s.home, "started-with"), "utf8"), /^FROM=the old daemon$/m);
  assert.deepEqual(s.copies(), [NEW, NEW, NEW]);
});

test("--start doesn't call a start that failed still starting", linuxOnly, async (t) => {
  const s = await setupStart(t);
  await s.free();
  writeFileSync(join(packageIn(s.standby), "stuck"), "");
  const r = s.start(NEW);
  assert.match(r.stderr, /didn't start: The start failed\. Child PID 1 exit is unconfirmed/);
  assert.doesNotMatch(r.stderr, /still starting/);
});

test("--start moves each copy once when one skills folder is a link to the other", linuxOnly, async (t) => {
  const s = await setupStart(t);
  await s.free();
  renameSync(join(s.home, ".agents", "skills", "rigs"), join(s.home, ".claude", "skills", "rigs"));
  rmSync(join(s.home, ".agents", "skills"), { recursive: true });
  symlinkSync(join(s.home, ".claude", "skills"), join(s.home, ".agents", "skills"));
  const r = s.start(NEW);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(s.copies(), [NEW, NEW, NEW]);
});
