import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireGateLane } from "./gate-lane-lock.mjs";

const scripts = dirname(fileURLToPath(import.meta.url));
const { OPENRIG_BESIDE_GATE: _override, ...env } = process.env;

/** A port of this test's own, so a real gate on this machine neither matters nor is disturbed. */
async function lane(t, { held }) {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const root = mkdtempSync(join(tmpdir(), "beside-gate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (held) {
    const taken = await acquireGateLane({ port, holderInfoPath: join(root, "openrig-gate.test", "openrig-gate", "gate-lane.holder.json") });
    assert.equal(taken.ok, true);
    t.after(() => taken.release());
  }
  // Not spawnSync: the lock's holder is this process, and it has to answer.
  const run = (file, args, more = {}) => new Promise((resolve) => {
    const child = spawn(file, args, { env: { ...env, OPENRIG_GATE_LANE_PORT: String(port), OPENRIG_GATE_TMP_ROOT: root, ...more }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.once("close", (code) => resolve({ code, output }));
  });
  const capped = (args, more) => run(join(scripts, "run-capped.sh"), ["256M", ...args], more);
  return { port, root, run, capped };
}

test("run-capped: with no gate running, the command runs and nothing is said", async (t) => {
  const { capped } = await lane(t, { held: false });
  const r = await capped(["echo", "ran"]);
  assert.equal(r.code, 0);
  assert.match(r.output, /^ran$/m);
  assert.doesNotMatch(r.output, /a gate is running/);
});

test("run-capped: while a gate runs, a heavy command doesn't start, and the message says where the gate is and how to go on", async (t) => {
  const { capped } = await lane(t, { held: true });
  for (const command of [["echo", "ran"], ["echo", "ran", "scripts/*.test.mjs"], ["echo", "ran", "a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts"]]) {
    const r = await capped(command);
    assert.equal(r.code, 3, r.output);
    assert.doesNotMatch(r.output, /^ran/m);
    assert.ok(r.output.includes(`a gate is running in ${process.cwd()}`), r.output);
    assert.match(r.output, /OPENRIG_BESIDE_GATE=1/);
  }
});

test("run-capped: while a gate runs, a few named test files run with a warning, also inside sh -c, and so does what they start", async (t) => {
  const { capped } = await lane(t, { held: true });
  const nested = `cd / && "${join(scripts, "run-capped.sh")}" 128M echo nested # test/one.test.ts`;
  for (const [command, seen] of [[["echo", "ran", "test/one.test.ts"], /^ran/m], [["sh", "-c", nested], /^nested$/m]]) {
    const r = await capped(command);
    assert.equal(r.code, 0, r.output);
    assert.match(r.output, seen);
    assert.equal(r.output.match(/a gate is running/g).length, 1, r.output);
  }
});

test("run-capped: OPENRIG_BESIDE_GATE=1 starts it anyway", async (t) => {
  const { capped } = await lane(t, { held: true });
  const r = await capped(["echo", "ran"], { OPENRIG_BESIDE_GATE: "1" });
  assert.equal(r.code, 0);
  assert.doesNotMatch(r.output, /a gate is running/);
});

test("the gate's own runs are never stopped by its lock", async (t) => {
  const { port, root, run } = await lane(t, { held: true });
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "npm"), `#!/bin/sh\nexec "${join(scripts, "run-capped.sh")}" 128M echo "inside: npm $*"\n`, { mode: 0o755 });
  // gate-clean-env.sh drops every OPENRIG_ variable, this test's port too: this stand-in node puts the port back.
  writeFileSync(join(bin, "node"), `#!/bin/sh\nOPENRIG_GATE_LANE_PORT=${port} exec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  const r = await run(join(scripts, "gate-clean-env.sh"), [], { PATH: `${bin}:${env.PATH}`, OPENRIG_GATE_ALLOW_SOFT_CAP: "1" });
  assert.equal(r.code, 0, r.output);
  assert.match(r.output, /^inside: npm run gate$/m);
});

test("pre-push: while a gate runs, the push stops before the typecheck; without one it typechecks", async (t) => {
  for (const held of [true, false]) {
    const { root, run } = await lane(t, { held });
    // The real hook, check and lock in a folder of their own, with stand-ins for the name check and npm.
    for (const dir of ["hooks", "scripts", "bin"]) mkdirSync(join(root, dir));
    copyFileSync(join(scripts, "../.githooks/pre-push"), join(root, "hooks/pre-push"));
    for (const file of ["beside-gate.mjs", "gate-lane-lock.mjs"]) copyFileSync(join(scripts, file), join(root, "scripts", file));
    writeFileSync(join(root, "scripts/publish-check.mjs"), "console.log('names checked');\n");
    writeFileSync(join(root, "bin/npm"), '#!/bin/sh\necho "typecheck: npm $*"\n', { mode: 0o755 });
    const r = await run("/bin/sh", [join(root, "hooks/pre-push"), "origin", "url"], { PATH: `${join(root, "bin")}:${env.PATH}` });
    assert.match(r.output, /names checked/);
    assert.equal(r.code, held ? 3 : 0, r.output);
    assert[held ? "doesNotMatch" : "match"](r.output, /typecheck: npm run lint/);
  }
});
