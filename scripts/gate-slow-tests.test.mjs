import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./gate-slow-tests.mjs", import.meta.url));
const run = (code) => spawnSync(process.execPath, [script, process.execPath, "-e", code], { encoding: "utf8", timeout: 30_000 });

// As Vitest 5.1.2's default reporter prints them, with and without a project name.
const OUTPUT = [
  " ✓ |parallel| test/quick.test.ts (3 tests) 45000ms",
  "   ✓ just under 20000ms",
  " \u001b[32m✓\u001b[39m \u001b[30m\u001b[46m parallel \u001b[49m\u001b[39m test/slow.test.ts \u001b[2m(2 tests)\u001b[22m 61000ms",
  "   ✓ a group (2)",
  "     ✓ passes late 20001ms",
  "\u001b[33m     ✓ in colour \u001b[33m41000\u001b[2mms\u001b[22m\u001b[39m",
  "some test's own output 99999ms",
  " ❯ test/red.test.ts (1 test | 1 failed) 60010ms",
  "     × never ends 60005ms (retry x1)",
].join("\n");

test("the tests over 20 s are listed after the output, slowest first, with their file", () => {
  const r = run(`console.log(${JSON.stringify(OUTPUT)})`);
  assert.equal(r.status, 0);
  assert.ok(r.stdout.startsWith(OUTPUT), r.stdout);
  assert.equal(r.stdout.slice(OUTPUT.length).trim(), [
    "gate-slow-tests: 3 test(s) took longer than 20 s (a note, not a failure)",
    "  60.0 s  test/red.test.ts > never ends",
    "  41.0 s  test/slow.test.ts > in colour",
    "  20.0 s  test/slow.test.ts > passes late",
  ].join("\n"));
});

test("the exit code is the command's own, with nothing slow too", () => {
  const r = run(`console.log(" ✓ test/quick.test.ts (3 tests) 45ms"); process.exitCode = 7`);
  assert.equal(r.status, 7);
  assert.match(r.stdout, /0 test\(s\) took longer/);
});

test("output without test times is said to have none, not zero slow tests", () => {
  // What Vitest prints for a red run that an agent started: only the failed file.
  const r = run(`console.log(" ❯ test/red.test.ts (4 tests | 1 failed) 62647ms\\n     × too slow 18134ms")`);
  assert.match(r.stdout, /NO TEST TIMES/);
  assert.doesNotMatch(r.stdout, /0 test\(s\)|seen:/);
});

test("without the times of passed files, the slow tests seen are still listed, as possibly incomplete", () => {
  const r = run(`console.log(" ❯ test/red.test.ts (4 tests | 1 failed) 62647ms\\n     × too slow 60005ms")`);
  assert.match(r.stdout, /NO TEST TIMES .* can be missing here; seen:.*\n  60\.0 s  test\/red\.test\.ts > too slow/);
});

test("output that still arrives after the command ended is read to its end", () => {
  const late = `let n = 0; const t = setInterval(() => { console.log(++n < 4 ? "still printing" : " ✓ test/late.test.ts (1 test) 30000ms\\n   ✓ came late 30000ms"); if (n === 4) clearInterval(t); }, 1000)`;
  const r = run(`require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(late)}], { stdio: ["ignore", "inherit", "ignore"], detached: true }).unref()`);
  assert.match(r.stdout, /1 test\(s\) took longer than 20 s.*\n  30\.0 s  test\/late\.test\.ts > came late/);
});

test("a process that the command leaves behind doesn't hold up the end", () => {
  const began = Date.now();
  const r = run(`require("node:child_process").spawn("sleep", ["12"], { stdio: ["ignore", "inherit", "ignore"], detached: true }).unref(); console.log("done")`);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^done$/m);
  assert.ok(Date.now() - began < 10_000);
});
