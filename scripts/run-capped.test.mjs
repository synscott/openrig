import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./run-capped.sh", import.meta.url));
const run = (...args) => spawnSync(script, args, { encoding: "utf8", timeout: 60_000 });
const scopes = spawnSync("systemd-run", ["--user", "--scope", "-q", "-p", "MemoryMax=64M", "true"]).status === 0;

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

// The proof the cap holds: a deliberate leak, run only inside a 200 MB cap.
test("kills a command that outgrows its cap, and says the cap did it", { skip: !scopes && "no systemd user scopes here" }, () => {
  const leak = "const a = []; for (let i = 0; i < 64; i++) a.push(Buffer.alloc(16 * 1024 * 1024, 1)); console.log('leaked 1 GB');";
  const r = run("200M", process.execPath, "-e", leak);
  assert.equal(r.status, 137);
  assert.doesNotMatch(r.stdout, /leaked 1 GB/);
  assert.match(r.stderr, /run-capped: MEMORY CAP HIT: the 200M cap killed \d+ process\(es\)/);
});
