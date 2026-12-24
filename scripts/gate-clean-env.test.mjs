import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./gate-clean-env.sh", import.meta.url));

// The real gate takes 30 minutes: a stand-in npm says it was started, then runs `then`. XDG_RUNTIME_DIR hides the
// user's systemd, as on a host without one.
function gateWithoutScopes(t, env, then = "") {
  const dir = mkdtempSync(join(tmpdir(), "gate-clean-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tmpRoot = join(dir, "tmp-root");
  mkdirSync(tmpRoot);
  writeFileSync(join(dir, "npm"), `#!/bin/sh\necho "started: npm $*"\n${then}\n`);
  chmodSync(join(dir, "npm"), 0o755);
  const { DBUS_SESSION_BUS_ADDRESS: _bus, OPENRIG_GATE_ALLOW_SOFT_CAP: _soft, ...rest } = process.env;
  const gateEnv = { ...rest, PATH: `${dir}:/somewhere/.pi/agent/bin:${process.env.PATH}`, XDG_RUNTIME_DIR: "/nonexistent", OPENRIG_GATE_TMP_ROOT: tmpRoot, ...env };
  const run = (more = {}) => spawnSync(script, [], { encoding: "utf8", timeout: 60_000, env: { ...gateEnv, ...more } });
  return { run, tmpRoot, gateEnv };
}
const soft = { OPENRIG_GATE_ALLOW_SOFT_CAP: "1" };

test("a gate that can't have the hard memory cap doesn't start, and says how to opt in", (t) => {
  const r = gateWithoutScopes(t, {}).run();
  assert.equal(r.status, 2);
  assert.doesNotMatch(r.stdout, /started: npm/);
  assert.match(r.stderr, /REFUSING/);
  assert.match(r.stderr, /OPENRIG_GATE_ALLOW_SOFT_CAP=1/);
});

test("OPENRIG_GATE_ALLOW_SOFT_CAP=1 starts it anyway, with the warning and the cap OPENRIG_GATE_MEMORY_MAX names", (t) => {
  const r = gateWithoutScopes(t, { ...soft, OPENRIG_GATE_MEMORY_MAX: "1G" }).run();
  assert.equal(r.status, 0);
  assert.match(r.stdout, /started: npm run gate/);
  assert.match(r.stderr, /no systemd user scope here; .* 1024 MB/);
});

test("the gate's temporary files go in its own folder under the root, removed when it ends, also when it fails", (t) => {
  const { run, tmpRoot } = gateWithoutScopes(t, soft, 'echo data > "$TMPDIR/file" && echo "wrote $TMPDIR/file"; exit 7');
  const r = run();
  assert.equal(r.status, 7);
  assert.ok(r.stdout.includes(`wrote ${tmpRoot}/`), r.stdout + r.stderr);
  assert.deepEqual(readdirSync(tmpRoot), []);
});

test("the gate runs 10 Vitest workers, or the number its caller sets", (t) => {
  const { run } = gateWithoutScopes(t, { ...soft, VITEST_MAX_WORKERS: "" }, 'echo "workers: $VITEST_MAX_WORKERS"');
  assert.match(run().stdout, /^workers: 10$/m);
  assert.match(run({ VITEST_MAX_WORKERS: "4" }).stdout, /^workers: 4$/m);
});

test("Vitest doesn't take the gate for an agent's run, which would print no test times", (t) => {
  // std-env is what Vitest asks.
  const ask = `node --input-type=module -e 'import { isAgent } from "std-env"; console.log("agent: " + isAgent)'`;
  const agent = { CLAUDECODE: "1", CLAUDE_CODE: "1", AI_AGENT: "claude-code", CODEX_SANDBOX: "x", CODEX_THREAD_ID: "x", CURSOR_AGENT: "1" };
  const r = gateWithoutScopes(t, { ...soft, ...agent }, ask).run();
  assert.match(r.stdout, /^agent: false$/m, r.stdout + r.stderr);
});

test("a gate removes the folder that a killed gate left", (t) => {
  const { run, tmpRoot } = gateWithoutScopes(t, soft, '[ -n "$KILL_GATE" ] && kill -9 $(ps -o ppid= -p $PPID); exit 0' /* npm's parent is gate-slow-tests.mjs */);
  assert.equal(run({ KILL_GATE: "1" }).signal, "SIGKILL");
  assert.equal(readdirSync(tmpRoot).length, 1);
  assert.equal(run().status, 0);
  assert.deepEqual(readdirSync(tmpRoot), []);
});

test("a second gate leaves a running gate's folder alone", (t) => {
  const { run } = gateWithoutScopes(t, soft, `[ -n "$SECOND" ] && exit 0
SECOND=1 OPENRIG_GATE_ALLOW_SOFT_CAP=1 OPENRIG_GATE_TMP_ROOT="$(dirname "$TMPDIR")" '${script}'
echo "second gate exited $?"; [ -d "$TMPDIR" ] && echo "first gate's folder is there"`);
  const r = run();
  assert.match(r.stdout, /second gate exited 0/);
  assert.match(r.stdout, /first gate's folder is there/);
});

test("refuses when it can't make the folder", (t) => {
  const r = gateWithoutScopes(t, { ...soft, OPENRIG_GATE_TMP_ROOT: "/nonexistent" }).run();
  assert.equal(r.status, 2);
  assert.doesNotMatch(r.stdout, /started: npm/);
  assert.match(r.stderr, /REFUSING/);
});

const { DBUS_SESSION_BUS_ADDRESS: _bus, ...noBus } = process.env;
const scopes = spawnSync("systemd-run", ["--user", "--scope", "-q", "-p", "MemoryMax=64M", "true"], { env: noBus }).status === 0;
test("files that fill the cap end the gate, say so, and are removed", { skip: !scopes && "no systemd user scopes here" }, (t) => {
  // In memory, as in a real gate: on a disk the files wouldn't count against the cap.
  const root = mkdtempSync("/dev/shm/gate-test-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, OPENRIG_GATE_TMP_ROOT: root, OPENRIG_GATE_MEMORY_MAX: "100M" };
  const r = gateWithoutScopes(t, env, 'head -c 300M /dev/zero > "$TMPDIR/big"').run();
  assert.equal(r.status, 137);
  assert.match(r.stderr, /MEMORY CAP HIT/);
  assert.deepEqual(readdirSync(root), []);
});

test("stopping only the gate's script ends what the gate started, and removes its folder", { skip: !scopes && "no systemd user scopes here" }, async (t) => {
  // The stand-in daemon has a session of its own, so no signal to its parent reaches it.
  const { gateEnv, tmpRoot } = gateWithoutScopes(t, { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, OPENRIG_GATE_MEMORY_MAX: "256M" },
    'setsid sleep 30 >/dev/null 2>&1 & echo "daemon: $!"; wait');
  const gate = spawn(script, [], { env: gateEnv, stdio: ["ignore", "pipe", "inherit"] });
  const ended = new Promise((resolve) => gate.once("exit", (status) => resolve(status)));
  let output = "";
  const pid = await new Promise((resolve) => gate.stdout.on("data", (chunk) => {
    output += chunk;
    const daemon = /^daemon: (\d+)$/m.exec(output);
    if (daemon) resolve(daemon[1]);
  }));
  gate.kill("SIGTERM");
  assert.equal(await ended, 143);
  for (let i = 0; i < 50 && existsSync(`/proc/${pid}`); i++) await sleep(100);
  assert.equal(existsSync(`/proc/${pid}`), false, `process ${pid} is still running`);
  assert.deepEqual(readdirSync(tmpRoot), []);
});
