import test from "node:test";
import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { shortLimits } from "./late-step.mjs";

const script = fileURLToPath(new URL("./late-step.mjs", import.meta.url));
const { OPENRIG_BESIDE_GATE: _override, ...env } = process.env;

test("finds the short limits a test sets, not long ones, other units or a test's own timeout", () => {
  assert.deepEqual(shortLimits("{ resolverTimeoutMs: 120, waitForIdleMs: 10_000, waitSeconds: 50, timeout: 300, pollWaitMs: 40, passTimeoutMs: 1000 }"), [120, 1000]);
  assert.deepEqual(shortLimits("const graceMs = 30; fetch(url, { signal: AbortSignal.timeout(25) })"), [25, 30]);
});

/** Runs a worker that starts a 100 ms timer, then takes its next step; resolves to how late that step came. */
async function step(t, name) {
  const dir = mkdtempSync(join(tmpdir(), "late-step-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = join(dir, name);
  const log = join(dir, "log");
  writeFileSync(log, "");
  writeFileSync(worker, "const from = performance.now(); setTimeout(() => {}, 100); process.send(performance.now() - from, () => process.disconnect());\n");
  const child = fork(worker, { execArgv: ["--import", script], env: { ...env, OPENRIG_LATE_STEP: "100", OPENRIG_LATE_STEP_LOG: log } });
  const late = await new Promise((resolve, reject) => { child.once("message", resolve); child.once("error", reject); });
  return { late, held: readFileSync(log, "utf8") };
}

test("in a Vitest worker, the step after a short timer comes only once the timer is due", async (t) => {
  const { late, held } = await step(t, "vitest-worker.mjs");
  assert.ok(late >= 100, `${late} ms`);
  assert.match(held, /^100 /);
});

test("a process the tests start isn't held", async (t) => {
  assert.equal((await step(t, "daemon.mjs")).held, "");
});

test("the whole sweep doesn't start beside a gate", async (t) => {
  const gate = createServer((socket) => socket.destroy());
  await new Promise((resolve) => gate.listen(0, "127.0.0.1", resolve));
  t.after(() => gate.close());
  const child = spawn(process.execPath, [script, "cli"], { env: { ...env, OPENRIG_GATE_LANE_PORT: String(gate.address().port) }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
  assert.equal(await new Promise((resolve) => child.once("close", resolve)), 3, output);
  assert.match(output, /late-step: NOT STARTED/);
});
