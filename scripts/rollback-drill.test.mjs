import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./rollback-drill.mjs", import.meta.url));
const linuxOnly = { skip: process.platform === "linux" ? false : "switch-build.mjs needs Linux" };

/** The commands the drill uses, over a rows file. `blindTo` is a build whose rows this one can't read; with `upHangs`,
 *  `rig up` never ends. */
const standInRig = (commit, { blindTo, upHangs } = {}) => `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), { spawn, execFileSync } = require("node:child_process");
const home = process.env.OPENRIG_HOME, args = process.argv.slice(2), at = (name) => path.join(home, name);
const root = path.dirname(path.dirname(fs.realpathSync(__filename)));
const rows = () => fs.existsSync(at("rows.json")) ? JSON.parse(fs.readFileSync(at("rows.json"), "utf8")) : [];
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const command = args.slice(0, 2).join(" ");
if (args[0] === "--version") console.log("1.0.0 (${commit})");
else if (command === "daemon start") {
  const copy = at("plugins/openrig-core");
  if (!fs.existsSync(copy)) fs.cpSync(path.join(root, "daemon/assets/plugins/openrig-core"), copy, { recursive: true });
  const child = spawn(process.execPath, [path.join(root, "daemon/dist/index.js")], { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  child.once("exit", () => { console.error("the daemon exited"); process.exit(1); });
  child.once("message", () => {
    fs.writeFileSync(at("daemon.json"), JSON.stringify({ pid: child.pid }));
    console.log("Daemon started on port " + process.env.OPENRIG_PORT + " (pid " + child.pid + ")");
    process.exit(0);
  });
} else if (command === "daemon stop") {
  if (!fs.existsSync(at("daemon.json"))) return console.log("No daemon target recorded");
  const { pid } = JSON.parse(fs.readFileSync(at("daemon.json"), "utf8"));
  process.kill(pid);
  const wait = setInterval(() => { if (!alive(pid)) { clearInterval(wait); fs.rmSync(at("daemon.json")); console.log("Daemon stopped"); } }, 20);
} else if (args[0] === "up" && ${Boolean(upHangs)}) { fs.writeFileSync(at("up-hangs"), ""); setInterval(() => {}, 1000); }
else if (args[0] === "up") execFileSync("tmux", ["new-session", "-d", "-s", "dev-worker@scn-baton", "sleep 600"]);
else if (args[0] === "ps") console.log(JSON.stringify([{ canonicalSessionName: "dev-worker@scn-baton" }]));
else if (command === "queue create") {
  const row = { qitemId: "qitem-" + (rows().length + 1), by: "${commit}", body: args[args.indexOf("--body") + 1] };
  fs.writeFileSync(at("rows.json"), JSON.stringify([...rows(), row]));
  console.log(JSON.stringify(row));
} else if (command === "queue show") {
  const row = rows().find((each) => each.qitemId === args[2] && each.by !== ${JSON.stringify(blindTo ?? null)});
  if (row) console.log(JSON.stringify(row)); else { console.error("no such row"); process.exitCode = 1; }
}
`;

function pack(root, commit, options) {
  const dir = join(root, commit);
  const plugin = join(dir, "daemon", "assets", "plugins", "openrig-core");
  mkdirSync(join(dir, "dist"), { recursive: true });
  mkdirSync(join(dir, "daemon", "dist"), { recursive: true });
  mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@openrig/cli", version: "1.0.0", bin: { rig: "dist/rig.cjs" } }));
  writeFileSync(join(dir, "dist", "rig.cjs"), standInRig(commit, options), { mode: 0o755 });
  writeFileSync(join(dir, "daemon", "dist", "index.js"), "process.send('up'); process.disconnect(); setInterval(() => {}, 1000);\n");
  writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "openrig-core" }));
  writeFileSync(join(plugin, "made-by"), commit);
  const packed = spawnSync("npm", ["pack", "--pack-destination", dir], { cwd: dir, encoding: "utf8" });
  assert.equal(packed.status, 0, packed.stderr);
  return join(dir, packed.stdout.trim().split("\n").at(-1));
}

const privateHomes = (temp) => readdirSync(temp).filter((name) => /^o\w{6}$/.test(name));

/** The drill's command line and its own temp folder, with `oldBuild` as the options of the build it starts from. */
function prepareDrill(t, oldBuild) {
  const root = mkdtempSync(join(tmpdir(), "drill-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const temp = join(root, "t");
  mkdirSync(temp);
  return { temp, args: ["--import", "tsx", script, pack(root, "aaaaaaaa", oldBuild), pack(root, "bbbbbbbb")], env: { ...process.env, TMPDIR: temp } };
}

/** Runs the drill to its end. `left` is what remains of its private home. */
function drill(t, oldBuild) {
  const { temp, args, env } = prepareDrill(t, oldBuild);
  const result = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 120_000, env });
  return { ...result, left: privateHomes(temp) };
}

test("goes to the new build and back, and leaves nothing behind", linuxOnly, (t) => {
  const result = drill(t);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /DRILL PASSED: aaaaaaaa to bbbbbbbb and back, also when bbbbbbbb doesn't start/);
  assert.deepEqual(result.left, []);
});

test("fails when the old build can't read what the new one wrote", linuxOnly, (t) => {
  const result = drill(t, { blindTo: "bbbbbbbb" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /DRILL FAILED: .*queue show.*no such row/s);
  assert.deepEqual(result.left, []);
});

for (const signal of ["SIGTERM", "SIGHUP"]) {
  test(`${signal} to the drill alone stops the command in progress and the private daemon`, { ...linuxOnly, timeout: 120_000 }, async (t) => {
    const { temp, args, env } = prepareDrill(t, { upHangs: true });
    const child = spawn(process.execPath, args, { stdio: ["ignore", "ignore", "pipe"], env });
    t.after(() => child.kill("SIGKILL"));
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (text) => { stderr += text; });
    const closed = once(child, "close");
    const inHome = (name) => privateHomes(temp).map((home) => join(temp, home, "openrig-home", name)).find((path) => existsSync(path));
    while (!inHome("up-hangs")) {
      assert.equal(child.exitCode, null, stderr);
      await sleep(20);
    }
    const daemon = JSON.parse(readFileSync(inHome("daemon.json"), "utf8")).pid;
    t.after(() => { try { process.kill(daemon, "SIGKILL"); } catch { /* already gone */ } });

    child.kill(signal);
    assert.deepEqual(await closed, [1, null]);
    assert.match(stderr, new RegExp(`DRILL FAILED: stopped by ${signal}`));
    assert.throws(() => process.kill(daemon, 0), { code: "ESRCH" });
    assert.deepEqual(privateHomes(temp), []);
  });
}
