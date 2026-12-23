import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./rollback-drill.mjs", import.meta.url));
const linuxOnly = { skip: process.platform === "linux" ? false : "switch-build.mjs needs Linux" };

/** The commands the drill uses, over a rows file. `blindTo` is a build whose rows this one can't read. */
const standInRig = (commit, blindTo) => `#!/usr/bin/env node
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
  const child = spawn(process.execPath, [path.join(root, "daemon/dist/index.js")], { detached: true, stdio: "ignore" });
  fs.writeFileSync(at("pid"), String(child.pid));
  child.unref();
} else if (command === "daemon stop") {
  const pid = Number(fs.readFileSync(at("pid"), "utf8"));
  process.kill(pid);
  const wait = setInterval(() => { if (!alive(pid)) { clearInterval(wait); console.log("Daemon stopped"); } }, 20);
} else if (args[0] === "up") execFileSync("tmux", ["new-session", "-d", "-s", "dev-worker@scn-baton", "sleep 600"]);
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

function pack(root, commit, blindTo) {
  const dir = join(root, commit);
  const plugin = join(dir, "daemon", "assets", "plugins", "openrig-core");
  mkdirSync(join(dir, "dist"), { recursive: true });
  mkdirSync(join(dir, "daemon", "dist"), { recursive: true });
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@openrig/cli", version: "1.0.0", bin: { rig: "dist/rig.cjs" } }));
  writeFileSync(join(dir, "dist", "rig.cjs"), standInRig(commit, blindTo), { mode: 0o755 });
  writeFileSync(join(dir, "daemon", "dist", "index.js"), "setInterval(() => {}, 1000);\n");
  writeFileSync(join(plugin, "made-by"), commit);
  const packed = spawnSync("npm", ["pack", "--pack-destination", dir], { cwd: dir, encoding: "utf8" });
  assert.equal(packed.status, 0, packed.stderr);
  return join(dir, packed.stdout.trim().split("\n").at(-1));
}

/** Runs the drill in its own temp folder. `left` is what remains of its private home. */
function drill(t, blindTo) {
  const root = mkdtempSync(join(tmpdir(), "drill-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const temp = join(root, "t");
  mkdirSync(temp);
  const result = spawnSync(process.execPath, ["--import", "tsx", script, pack(root, "aaaaaaaa", blindTo), pack(root, "bbbbbbbb")],
    { encoding: "utf8", timeout: 120_000, env: { ...process.env, TMPDIR: temp } });
  return { ...result, left: readdirSync(temp).filter((name) => /^o\w{6}$/.test(name)) };
}

test("goes to the new build and back, and leaves nothing behind", linuxOnly, (t) => {
  const result = drill(t);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /DRILL PASSED: aaaaaaaa to bbbbbbbb and back/);
  assert.deepEqual(result.left, []);
});

test("fails when the old build can't read what the new one wrote", linuxOnly, (t) => {
  const result = drill(t, "bbbbbbbb");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /DRILL FAILED: .*queue show.*no such row/s);
  assert.deepEqual(result.left, []);
});
