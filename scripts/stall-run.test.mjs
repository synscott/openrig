import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startsProcesses } from "./stall-run.mjs";

test("finds test files that start child processes themselves or through a helper, not ones that mock them", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "stall-run-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "test/helpers"), { recursive: true });
  const file = (name, text) => { writeFileSync(join(dir, "test", name), text); return join(dir, "test", name); };
  file("helpers/daemon.ts", 'import { spawn } from "node:child_process";');
  file("helpers/through.ts", 'export * from "./daemon.js";');
  assert.equal(startsProcesses(file("a.test.ts", 'import { execFile } from "node:child_process";')), true);
  assert.equal(startsProcesses(file("b.test.ts", 'import { start } from "./helpers/through.js";')), true);
  assert.equal(startsProcesses(file("e.test.ts", 'const { start } = await import("./helpers/through.js");')), true);
  assert.equal(startsProcesses(file("c.test.ts", 'vi.mock("node:child_process", () => ({}));')), false);
  assert.equal(startsProcesses(file("d.test.ts", 'import { rows } from "./helpers/rows.js";')), false);
});
