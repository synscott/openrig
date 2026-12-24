import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./gate-clean-env.sh", import.meta.url));

const { DBUS_SESSION_BUS_ADDRESS: _bus, ...noBus } = process.env;
const scopes = spawnSync("systemd-run", ["--user", "--scope", "-q", "-p", "MemoryMax=64M", "true"], { env: noBus }).status === 0;
const needsScopes = { skip: !scopes && "no systemd user scopes here" };

// The real gate takes 30 minutes: a stand-in npm says it was started, then runs `then`.
function gate(t, env, then = "") {
  const dir = mkdtempSync(join(tmpdir(), "gate-clean-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tmpRoot = join(dir, "tmp-root");
  mkdirSync(tmpRoot);
  writeFileSync(join(dir, "npm"), `#!/bin/sh\necho "started: npm $*"\n${then}\n`);
  chmodSync(join(dir, "npm"), 0o755);
  const gateEnv = { ...noBus, PATH: `${dir}:/somewhere/.pi/agent/bin:${process.env.PATH}`, OPENRIG_GATE_TMP_ROOT: tmpRoot, OPENRIG_GATE_MEMORY_MAX: "256M", ...env };
  const run = (more = {}) => spawnSync(script, [], { encoding: "utf8", timeout: 60_000, env: { ...gateEnv, ...more } });
  return { run, tmpRoot, gateEnv };
}

test("a gate that can't have the hard memory cap doesn't start: nothing would end what it detached", (t) => {
  // XDG_RUNTIME_DIR hides the user's systemd, as on a host without one. The variable once started the gate anyway.
  for (const env of [{}, { OPENRIG_GATE_ALLOW_SOFT_CAP: "1" }]) {
    const { run, tmpRoot } = gate(t, { XDG_RUNTIME_DIR: "/nonexistent", ...env });
    const r = run();
    assert.equal(r.status, 2);
    assert.doesNotMatch(r.stdout, /started: npm/);
    assert.match(r.stderr, /REFUSING/);
    assert.deepEqual(readdirSync(tmpRoot), []);
  }
});

test("the gate's temporary files go in its own folder under the root, removed when it ends, also when it fails", needsScopes, (t) => {
  const { run, tmpRoot } = gate(t, {}, 'echo data > "$TMPDIR/file" && echo "wrote $TMPDIR/file"; exit 7');
  const r = run();
  assert.equal(r.status, 7);
  assert.ok(r.stdout.includes(`wrote ${tmpRoot}/`), r.stdout + r.stderr);
  assert.deepEqual(readdirSync(tmpRoot), []);
});

test("the gate runs 10 Vitest workers, or the number its caller sets", needsScopes, (t) => {
  const { run } = gate(t, { VITEST_MAX_WORKERS: "" }, 'echo "workers: $VITEST_MAX_WORKERS"');
  assert.match(run().stdout, /^workers: 10$/m);
  assert.match(run({ VITEST_MAX_WORKERS: "4" }).stdout, /^workers: 4$/m);
});

test("Vitest doesn't take the gate for an agent's run, which would print no test times", needsScopes, (t) => {
  // std-env is what Vitest asks.
  const ask = `node --input-type=module -e 'import { isAgent } from "std-env"; console.log("agent: " + isAgent)'`;
  const agent = { CLAUDECODE: "1", CLAUDE_CODE: "1", AI_AGENT: "claude-code", CODEX_SANDBOX: "x", CODEX_THREAD_ID: "x", CURSOR_AGENT: "1" };
  const r = gate(t, agent, ask).run();
  assert.match(r.stdout, /^agent: false$/m, r.stdout + r.stderr);
});

test("a gate removes the folder that a killed gate left", needsScopes, (t) => {
  const { run, tmpRoot } = gate(t, {}, `[ -n "$KILL_GATE" ] || exit 0
gate=$PPID; until grep -qa gate-clean-env.sh /proc/$gate/cmdline; do gate=$(ps -o ppid= -p $gate | tr -d ' '); done
kill -9 $gate`);
  assert.equal(run({ KILL_GATE: "1" }).signal, "SIGKILL");
  assert.equal(readdirSync(tmpRoot).length, 1);
  assert.equal(run().status, 0);
  assert.deepEqual(readdirSync(tmpRoot), []);
});

test("a second gate leaves a running gate's folder alone", needsScopes, (t) => {
  const { run } = gate(t, {}, `[ -n "$SECOND" ] && exit 0
SECOND=1 OPENRIG_GATE_TMP_ROOT="$(dirname "$TMPDIR")" '${script}'
echo "second gate exited $?"; [ -d "$TMPDIR" ] && echo "first gate's folder is there"`);
  const r = run();
  assert.match(r.stdout, /second gate exited 0/);
  assert.match(r.stdout, /first gate's folder is there/);
});

test("refuses when it can't make the folder", (t) => {
  const r = gate(t, { OPENRIG_GATE_TMP_ROOT: "/nonexistent" }).run();
  assert.equal(r.status, 2);
  assert.doesNotMatch(r.stdout, /started: npm/);
  assert.match(r.stderr, /REFUSING/);
});

test("files that fill the cap end the gate, say so, and are removed", needsScopes, (t) => {
  // In memory, as in a real gate: on a disk the files wouldn't count against the cap.
  const root = mkdtempSync("/dev/shm/gate-test-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { OPENRIG_GATE_TMP_ROOT: root, OPENRIG_GATE_MEMORY_MAX: "100M" };
  const r = gate(t, env, 'head -c 300M /dev/zero > "$TMPDIR/big"').run();
  assert.equal(r.status, 137);
  assert.match(r.stderr, /MEMORY CAP HIT/);
  assert.deepEqual(readdirSync(root), []);
});

test("stopping only the gate's script ends what the gate started, and removes its folder", needsScopes, async (t) => {
  // The stand-in daemon has a session of its own, so no signal to its parent reaches it.
  const { gateEnv, tmpRoot } = gate(t, {},
    'setsid sleep 30 >/dev/null 2>&1 & echo "daemon: $!"; wait');
  const running = spawn(script, [], { env: gateEnv, stdio: ["ignore", "pipe", "inherit"] });
  const ended = new Promise((resolve) => running.once("exit", (status) => resolve(status)));
  let output = "";
  const pid = await new Promise((resolve) => running.stdout.on("data", (chunk) => {
    output += chunk;
    const daemon = /^daemon: (\d+)$/m.exec(output);
    if (daemon) resolve(daemon[1]);
  }));
  running.kill("SIGTERM");
  assert.equal(await ended, 143);
  for (let i = 0; i < 50 && existsSync(`/proc/${pid}`); i++) await sleep(100);
  assert.equal(existsSync(`/proc/${pid}`), false, `process ${pid} is still running`);
  assert.deepEqual(readdirSync(tmpRoot), []);
});
