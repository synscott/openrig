import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./gate-clean-env.sh", import.meta.url));

// The real gate takes 30 minutes: a stand-in npm says it was started. XDG_RUNTIME_DIR hides the user's systemd, as on
// a host without one.
function gateWithoutScopes(t, env) {
  const bin = mkdtempSync(join(tmpdir(), "gate-clean-env-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, "npm"), '#!/bin/sh\necho "started: npm $*"\n');
  chmodSync(join(bin, "npm"), 0o755);
  const { DBUS_SESSION_BUS_ADDRESS: _bus, OPENRIG_GATE_ALLOW_SOFT_CAP: _soft, ...rest } = process.env;
  return spawnSync(script, [], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...rest, PATH: `${bin}:${process.env.PATH}`, XDG_RUNTIME_DIR: "/nonexistent", ...env },
  });
}

test("a gate that can't have the hard memory cap doesn't start, and says how to opt in", (t) => {
  const r = gateWithoutScopes(t, {});
  assert.equal(r.status, 2);
  assert.doesNotMatch(r.stdout, /started: npm/);
  assert.match(r.stderr, /REFUSING/);
  assert.match(r.stderr, /OPENRIG_GATE_ALLOW_SOFT_CAP=1/);
});

test("OPENRIG_GATE_ALLOW_SOFT_CAP=1 starts it anyway, with the warning and the cap OPENRIG_GATE_MEMORY_MAX names", (t) => {
  const r = gateWithoutScopes(t, { OPENRIG_GATE_ALLOW_SOFT_CAP: "1", OPENRIG_GATE_MEMORY_MAX: "1G" });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /started: npm run gate/);
  assert.match(r.stderr, /no systemd user scope here; .* 1024 MB/);
});
