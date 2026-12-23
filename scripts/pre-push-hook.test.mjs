import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const hook = fileURLToPath(new URL("../.githooks/pre-push", import.meta.url));
const ZERO = "0".repeat(40);

/** A repository with the real hook, whose name check, gate check and typecheck only leave a file saying they ran. */
function fixture(t, { nameCheck = 0, gate = 0 } = {}) {
  const root = mkdtempSync(join(tmpdir(), "openrig-pre-push-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  const git = (...args) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  mkdirSync(join(root, ".githooks"));
  copyFileSync(hook, join(root, ".githooks/pre-push"));
  chmodSync(join(root, ".githooks/pre-push"), 0o755);
  write("scripts/publish-check.mjs", `import { readFileSync, writeFileSync } from "node:fs"; writeFileSync("name-check.ran", readFileSync(0)); process.exit(${nameCheck});\n`);
  write("scripts/beside-gate.mjs", `process.exit(${gate});\n`);
  write("package.json", JSON.stringify({ scripts: { lint: "touch typecheck.ran" } }));
  write(".gitignore", "*.ran\n");
  write("README.md", "one\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const push = (files, remote = ZERO) => {
    for (const ran of ["typecheck.ran", "name-check.ran"]) rmSync(join(root, ran), { force: true });
    for (const [path, text] of Object.entries(files)) write(path, text);
    git("add", "-A");
    git("commit", "-qm", "change");
    const input = `refs/heads/x ${git("rev-parse", "HEAD")} refs/heads/x ${remote}\n`;
    const r = spawnSync(join(root, ".githooks/pre-push"), ["origin", "url"], { cwd: root, input, encoding: "utf8" });
    return { status: r.status, typecheck: existsSync(join(root, "typecheck.ran")), nameCheck: existsSync(join(root, "name-check.ran")) };
  };
  return { push, git };
}

test("a push of Markdown only checks for the name and skips the typecheck, also while a gate runs", (t) => {
  assert.deepEqual(fixture(t, { gate: 3 }).push({ "README.md": "two\n", "docs/new.md": "new\n" }), { status: 0, typecheck: false, nameCheck: true });
});

test("a push of Markdown only is still stopped by the name check", (t) => {
  assert.equal(fixture(t, { nameCheck: 1 }).push({ "README.md": "two\n" }).status, 1);
});

test("a push with any other file runs the typecheck, and waits for a running gate", (t) => {
  assert.deepEqual(fixture(t).push({ "README.md": "two\n", "src/a.ts": "export {};\n" }), { status: 0, typecheck: true, nameCheck: true });
  assert.deepEqual(fixture(t, { gate: 3 }).push({ "src/a.ts": "export {};\n" }), { status: 3, typecheck: false, nameCheck: true });
});

test("a code change in an earlier commit of the same branch still runs the typecheck", (t) => {
  const f = fixture(t);
  assert.equal(f.push({ "src/a.ts": "export {};\n" }).typecheck, true);
  assert.equal(f.push({ "README.md": "two\n" }).typecheck, true);
});

test("a code file renamed to Markdown still runs the typecheck", (t) => {
  const f = fixture(t);
  f.push({ "src/a.ts": "export const kept = 'the same text, so git sees a rename';\n" });
  f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  f.git("mv", "src/a.ts", "a.md");
  assert.equal(f.push({}).typecheck, true);
});

test("when the commits can't be compared with main, the typecheck runs", (t) => {
  const f = fixture(t);
  f.git("update-ref", "-d", "refs/remotes/origin/main");
  assert.equal(f.push({ "README.md": "two\n" }).typecheck, true);
});
