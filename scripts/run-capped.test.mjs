import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// A gate elsewhere on the machine must not stop these runs; beside-gate.test.mjs covers that.
process.env.OPENRIG_BESIDE_GATE = "1";
const script = fileURLToPath(new URL("./run-capped.sh", import.meta.url));
const { DBUS_SESSION_BUS_ADDRESS: _bus, ...noBus } = process.env;
const runIn = (env, ...args) => spawnSync(script, args, { encoding: "utf8", timeout: 60_000, env });
const run = (...args) => runIn(process.env, ...args);
const scopes = spawnSync("systemd-run", ["--user", "--scope", "-q", "-p", "MemoryMax=64M", "true"], { env: noBus }).status === 0;
const needsScopes = { skip: !scopes && "no systemd user scopes here" };
// What OpenRig gives every seat, so its programs don't find the user's session bus.
const seat = { ...noBus, DBUS_SESSION_BUS_ADDRESS: "disabled:" };
// systemd-run finds no user manager here, as on a host without one.
const noScopes = { ...noBus, XDG_RUNTIME_DIR: "/nonexistent" };

test("passes the command's own exit code and output through", () => {
  const r = run("256M", "sh", "-c", "echo out; echo err >&2; exit 3");
  assert.equal(r.status, 3);
  assert.equal(r.stdout, "out\n");
  assert.match(r.stderr, /^err$/m);
  assert.doesNotMatch(r.stderr, /MEMORY CAP HIT/);
});

test("refuses to run without a cap and a command", () => {
  assert.equal(run("256M").status, 2);
});

// The proof the cap holds, from a seat: a deliberate leak, run only inside a 200 MB cap.
test("kills a command that outgrows its cap, and says the cap did it", needsScopes, () => {
  const leak = "const a = []; for (let i = 0; i < 64; i++) a.push(Buffer.alloc(16 * 1024 * 1024, 1)); console.log('leaked 1 GB');";
  const r = runIn(seat, "200M", process.execPath, "-e", leak);
  assert.equal(r.status, 137);
  assert.doesNotMatch(r.stdout, /leaked 1 GB/);
  assert.match(r.stderr, /run-capped: MEMORY CAP HIT: the 200M cap killed \d+ process\(es\)/);
});

test("the capped command sees the session bus address its caller had", needsScopes, () => {
  const print = ["256M", "sh", "-c", 'echo "${DBUS_SESSION_BUS_ADDRESS-unset}"'];
  for (const [env, seen] of [[seat, "disabled:"], [{ ...noBus, DBUS_SESSION_BUS_ADDRESS: "" }, ""], [noBus, "unset"]]) {
    const r = runIn(env, ...print);
    assert.equal(r.stdout, `${seen}\n`);
    assert.doesNotMatch(r.stderr, /no systemd user scope/);
  }
});

test("without user scopes, warns and runs, or refuses when the hard cap is required", () => {
  const soft = runIn(noScopes, "256M", "echo", "ran");
  assert.equal(soft.status, 0);
  assert.equal(soft.stdout, "ran\n");
  assert.match(soft.stderr, /no systemd user scope here/);

  const hard = runIn(noScopes, "--require-hard-cap", "256M", "echo", "ran");
  assert.equal(hard.status, 2);
  assert.equal(hard.stdout, "");
  assert.match(hard.stderr, /REFUSING/);
});

test("runs the command when the hard cap is required and there", needsScopes, () => {
  const r = runIn(seat, "--require-hard-cap", "256M", "echo", "ran");
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "ran\n");
});

// A stand-in for a daemon a test left running: in a session of its own, so no signal to its parent reaches it.
const leaveBehind = "setsid sleep 30 >/dev/null 2>&1 & echo $!";
async function assertGone(pid) {
  for (let i = 0; i < 50 && existsSync(`/proc/${pid}`); i++) await sleep(100);
  assert.equal(existsSync(`/proc/${pid}`), false, `process ${pid} is still running`);
}

for (const [signal, code] of [["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]]) {
  test(`${signal} to the wrapper alone ends everything the command started, also in a nested run`, needsScopes, async () => {
    for (const command of [["sh", "-c", `${leaveBehind}; wait`], [script, "128M", "sh", "-c", `${leaveBehind}; wait`]]) {
      const child = spawn(script, ["256M", ...command], { env: seat, stdio: ["ignore", "pipe", "inherit"] });
      const ended = new Promise((resolve) => child.once("exit", (status) => resolve(status)));
      const pid = Number(await new Promise((resolve) => child.stdout.once("data", resolve)));
      assert.ok(pid > 0);
      child.kill(signal);
      assert.equal(await ended, code);
      await assertGone(pid);
    }
  });
}

test("what a finished command left running ends too, and the exit code stays the command's own", needsScopes, async () => {
  const r = runIn(seat, "256M", "sh", "-c", `${leaveBehind}; exit 3`);
  assert.equal(r.status, 3);
  await assertGone(Number(r.stdout));
});

test("the command reads its caller's input, and an interrupt still ends it", needsScopes, () => {
  const r = spawnSync(script, ["256M", "sh", "-c", "cat; kill -INT $$; echo survived"], { env: seat, input: "in\n", encoding: "utf8", timeout: 60_000 });
  assert.equal(r.stdout, "in\n");
  assert.equal(r.status, 130);
});

test("says to build first when a vitest run finds no built daemon, and still runs it", (t) => {
  const root = mkdtempSync(join(tmpdir(), "openrig-run-capped-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "packages", "daemon"), { recursive: true });
  const runAt = (cwd, ...command) => spawnSync(script, ["256M", ...command], { encoding: "utf8", timeout: 60_000, env: process.env, cwd });
  const hint = /run-capped: packages\/daemon\/dist is missing/;
  for (const cwd of [root, join(root, "packages", "daemon")]) {
    const r = runAt(cwd, "echo", "vitest", "run");
    assert.equal(r.stdout, "vitest run\n");
    assert.match(r.stderr, hint);
  }
  assert.doesNotMatch(runAt(root, "echo", "other").stderr, hint);
  mkdirSync(join(root, "packages", "daemon", "dist"));
  assert.doesNotMatch(runAt(root, "echo", "vitest", "run").stderr, hint);
});
