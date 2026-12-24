import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import assert from "node:assert/strict";
import { backupOpenRig, credentialEntries, sha256 } from "./backup-openrig.mjs";
import { restoreTest } from "./restore-test.mjs";

const REAL_DIST = new URL("../packages/daemon/dist/db/", import.meta.url).pathname;

/** A synthetic OpenRig home: a database with the given applied migrations, ordinary files and a credential. */
function fixture(t, applied = []) {
  const root = mkdtempSync(join(tmpdir(), "openrig-backup-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  mkdirSync(join(home, "topology"), { recursive: true });
  mkdirSync(join(home, "secrets"), { recursive: true });
  mkdirSync(join(home, "backups"), { recursive: true });
  writeFileSync(join(home, "topology", "LEARNED.md"), "kept\n");
  writeFileSync(join(home, "secrets", "token"), "synthetic-secret\n");
  mkdirSync(join(home, "a2a"), { recursive: true });
  writeFileSync(join(home, "a2a", "bearer.token"), "synthetic-bearer\n");
  writeFileSync(join(home, "a2a", "peers.json"), "{}\n");
  // Every credential file known in an OpenRig home on 2026-12-09, with synthetic values.
  writeFileSync(join(home, "activity-endpoint.json"), '{"url":"http://127.0.0.1:1","token":"synthetic-activity-token"}\n');
  writeFileSync(join(home, "activity-hook-token"), "synthetic-hook-token\n");
  for (const dir of ["private", "authority"]) { mkdirSync(join(home, dir)); writeFileSync(join(home, dir, "x"), "synthetic\n"); }
  // Network keys and seat credentials: ordinary file names inside a credential folder.
  mkdirSync(join(home, "network-secrets", "neti-1"), { recursive: true });
  writeFileSync(join(home, "network-secrets", "neti-1", "key.json"), "{}\n");
  mkdirSync(join(home, "environment-secrets", "b1"), { recursive: true });
  writeFileSync(join(home, "environment-secrets", "b1", "work.json"), "{}\n");
  writeFileSync(join(home, "terminal-token"), "synthetic\n");
  mkdirSync(join(home, "state", "omp", "seat", "agent"), { recursive: true });
  for (const file of ["agent.db", "agent.db-wal"]) writeFileSync(join(home, "state", "omp", "seat", "agent", file), "synthetic\n");
  mkdirSync(join(home, "state", "pi", "seat", "agent"), { recursive: true });
  writeFileSync(join(home, "state", "pi", "seat", "agent", "auth.json"), "{}\n");
  writeFileSync(join(home, "state", "pi", "seat", "agent", "models.json"), "{}\n");
  writeFileSync(join(home, "topology", "tls.key"), "synthetic\n");
  writeFileSync(join(home, "topology", "cert.pem"), "synthetic\n");
  // A nested OpenRig home (for example a test instance under workspace/) has its own credentials.
  const nested = join(home, "workspace", "inst");
  mkdirSync(join(nested, "secrets"), { recursive: true });
  writeFileSync(join(nested, "secrets", "s"), "synthetic\n");
  writeFileSync(join(nested, "activity-endpoint.json"), '{"token":"synthetic-nested-token"}\n');
  writeFileSync(join(nested, "activity-hook-token"), "synthetic\n");
  mkdirSync(join(nested, "a2a"), { recursive: true });
  writeFileSync(join(nested, "a2a", "bearer.token"), "synthetic\n");
  writeFileSync(join(nested, "notes.md"), "kept\n");
  mkdirSync(join(home, "transcripts"));
  writeFileSync(join(home, "transcripts", "seat.log"), "pasted into a terminal\n");
  writeFileSync(join(home, "backups", "old.sqlite"), "old backup\n");
  const db = new DatabaseSync(join(home, "openrig.sqlite"));
  db.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime('now')), content_hash TEXT)");
  db.exec("CREATE TABLE notes (body TEXT)");
  db.prepare("INSERT INTO notes VALUES (?)").run("row survives");
  for (const name of applied) db.prepare("INSERT INTO schema_migrations (name) VALUES (?)").run(name);
  db.close();
  const dist = join(root, "dist");
  mkdirSync(dist);
  writeFileSync(join(dist, "all-migrations.js"),
    "export const ALL_MIGRATIONS = [{ name: '001_a', sql: 'CREATE TABLE a (x)' }, { name: '002_b', sql: 'CREATE TABLE b (y)' }];\n");
  writeFileSync(join(dist, "migrate.js"), `export function migrate(db, migrations) {
    const done = new Set(db.prepare("SELECT name FROM schema_migrations").all().map((r) => r.name));
    for (const m of migrations) if (!done.has(m.name)) { db.exec(m.sql); db.prepare("INSERT INTO schema_migrations (name) VALUES (?)").run(m.name); }
  }\n`);
  return { root, home, target: join(root, "target"), dist };
}

const list = (tarball) => spawnSync("tar", ["-tzf", tarball], { encoding: "utf8" }).stdout;

test("a backup holds the database and files, leaves out credentials and old backups, and refuses to overwrite", async (t) => {
  const { home, target } = fixture(t);
  const now = new Date("2026-12-09T06:00:00.000Z");
  const { folder, manifest } = await backupOpenRig({ home, target, now });
  assert.equal(folder, join(target, "openrig-20261209T060000Z"));
  assert.deepEqual(readdirSync(folder).sort(), ["files.tar.gz", "manifest.json", "openrig.sqlite"]);
  const entries = list(join(folder, "files.tar.gz"));
  assert.match(entries, /topology\/LEARNED\.md/);
  assert.deepEqual(credentialEntries(entries.split("\n").filter(Boolean)), []);
  for (const credential of ["secrets", "bearer.token", "activity-endpoint.json", "activity-hook-token", "private", "authority", "network-secrets", "environment-secrets", "terminal-token", "auth.json", "agent.db", "tls.key", "cert.pem"]) {
    assert.ok(!entries.includes(credential), credential);
  }
  assert.doesNotMatch(entries, /transcripts/);
  assert.match(entries, /a2a\/peers\.json/);
  assert.match(entries, /state\/pi\/seat\/agent\/models\.json/, "a seat's other files stay");
  assert.match(entries, /workspace\/inst\/notes\.md/, "the nested home's other files stay");
  assert.doesNotMatch(entries, /workspace\/inst\/(secrets|activity-endpoint|activity-hook-token|a2a\/bearer)/);
  assert.doesNotMatch(entries, /backups/);
  assert.doesNotMatch(entries, /openrig\.sqlite/);
  assert.equal(manifest.secretsIncluded, false);
  await assert.rejects(backupOpenRig({ home, target, now }), /already exists/);
});

test("--include-transcripts keeps the terminal logs, and still no credentials", async (t) => {
  const { home, target } = fixture(t);
  const { folder, manifest } = await backupOpenRig({ home, target, includeTranscripts: true });
  const entries = list(join(folder, "files.tar.gz"));
  assert.match(entries, /transcripts\/seat\.log/);
  assert.deepEqual(credentialEntries(entries.split("\n").filter(Boolean)), []);
  assert.equal(manifest.transcriptsIncluded, true);
});

test("the credential check names entries under credential paths or with credential names, and nothing else", () => {
  assert.deepEqual(credentialEntries(["./secrets/", "./secrets/x", "./a2a/bearer.token", "./activity-endpoint.json", "./x/key.pem",
    "./workspace/inst/activity-endpoint.json", "./workspace/inst/activity-hook-token", "./workspace/inst/secrets/s", "./network-secrets/neti-1/key.json", "./environment-secrets/b1/work.json", "./terminal-token", "./state/pi/seat/agent/auth.json", "./state/omp/seat/agent/agent.db-wal",
    "./topology/LEARNED.md", "./a2a/.venv/lib/token.py", "./workspace/author-suite.log", "./shared-docs/src/activity-endpoint.ts"]),
  ["./secrets/", "./secrets/x", "./a2a/bearer.token", "./activity-endpoint.json", "./x/key.pem",
    "./workspace/inst/activity-endpoint.json", "./workspace/inst/activity-hook-token", "./workspace/inst/secrets/s", "./network-secrets/neti-1/key.json", "./environment-secrets/b1/work.json", "./terminal-token", "./state/pi/seat/agent/auth.json", "./state/omp/seat/agent/agent.db-wal"]);
});

test("--include-secrets keeps the credential paths", async (t) => {
  const { home, target } = fixture(t);
  const { folder } = await backupOpenRig({ home, target, includeSecrets: true });
  assert.match(list(join(folder, "files.tar.gz")), /secrets\/token/);
  assert.match(list(join(folder, "files.tar.gz")), /a2a\/bearer\.token/);
  assert.match(list(join(folder, "files.tar.gz")), /activity-endpoint\.json/);
  assert.match(list(join(folder, "files.tar.gz")), /workspace\/inst\/secrets\/s/);
});

test("a good backup restores into a temporary home and takes this checkout's pending migrations", async (t) => {
  const { home, target, dist } = fixture(t, ["001_a"]);
  const { folder } = await backupOpenRig({ home, target });
  const report = await restoreTest({ backup: folder, daemonDist: dist, keep: true });
  t.after(() => rmSync(report.home, { recursive: true, force: true }));
  assert.equal(report.ok, true, JSON.stringify(report.steps));
  assert.deepEqual(report.steps.map(({ name }) => name), ["manifest", "extract", "copy-database", "integrity", "migrations-known", "migrate"]);
  assert.deepEqual(report.steps.at(-1).detail, { applied: 1 });
  assert.equal(readFileSync(join(report.home, "topology", "LEARNED.md"), "utf8"), "kept\n");
  const restored = new DatabaseSync(join(report.home, "openrig.sqlite"), { readOnly: true });
  assert.equal(restored.prepare("SELECT body FROM notes").get().body, "row survives");
  restored.close();
  // The backup itself is never written to.
  const original = new DatabaseSync(join(folder, "openrig.sqlite"), { readOnly: true });
  assert.equal(original.prepare("SELECT count(*) AS n FROM schema_migrations").get().n, 1);
  original.close();
});

test("a backup with read-only folders is tested and its temporary home removed", async (t) => {
  const { root, home, target, dist } = fixture(t, ["001_a"]);
  const readOnly = join(home, "workspace", "source");
  mkdirSync(join(readOnly, "inner"), { recursive: true });
  writeFileSync(join(readOnly, "inner", "file"), "kept\n", { mode: 0o444 });
  const temporary = join(root, "tmp");
  mkdirSync(temporary);
  const before = process.env.TMPDIR;
  const folders = [join(readOnly, "inner"), readOnly];
  try {
    for (const folder of folders) chmodSync(folder, 0o555);
    const { folder } = await backupOpenRig({ home, target });
    process.env.TMPDIR = temporary;
    const report = await restoreTest({ backup: folder, daemonDist: dist });
    assert.equal(report.ok, true, JSON.stringify(report.steps));
    assert.deepEqual(readdirSync(temporary), []);
  } finally {
    if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
    for (const folder of folders.reverse()) chmodSync(folder, 0o755);
    spawnSync("chmod", ["-R", "u+rwx", temporary]);
  }
});

test("a changed byte fails the manifest step before anything is restored", async (t) => {
  const { home, target, dist } = fixture(t);
  const { folder } = await backupOpenRig({ home, target });
  const tarball = join(folder, "files.tar.gz");
  const bytes = readFileSync(tarball); bytes[bytes.length - 1] ^= 0xff; writeFileSync(tarball, bytes);
  const report = await restoreTest({ backup: folder, daemonDist: dist });
  assert.equal(report.ok, false);
  assert.deepEqual(report.steps, [{ name: "manifest", ok: false, detail: { mismatched: ["files.tar.gz"] } }]);
});

test("data migrated by newer code than this checkout fails, and nothing is migrated", async (t) => {
  const { home, target, dist } = fixture(t, ["001_a", "999_from_the_future"]);
  const { folder } = await backupOpenRig({ home, target });
  const report = await restoreTest({ backup: folder, daemonDist: dist });
  assert.equal(report.ok, false);
  assert.deepEqual(report.steps.at(-1), { name: "migrations-known", ok: false, detail: { unknownToThisCheckout: ["999_from_the_future"] } });
});

test("an unfinished backup at the same name is refused and left as it was", async (t) => {
  const { home, target } = fixture(t);
  const now = new Date("2026-12-09T06:00:00Z");
  const partial = join(target, "openrig-20261209T060000Z.partial");
  mkdirSync(partial, { recursive: true });
  writeFileSync(join(partial, "sentinel"), "earlier attempt\n");
  await assert.rejects(backupOpenRig({ home, target, now }), /unfinished backup is already at/);
  assert.equal(readFileSync(join(partial, "sentinel"), "utf8"), "earlier attempt\n");
  assert.ok(!existsSync(join(target, "openrig-20261209T060000Z")));
});

test("a folder marked as a build cache is left out, and its neighbours are kept", async (t) => {
  const { home, target } = fixture(t);
  const repo = join(home, "seat", "repo");
  mkdirSync(join(repo, "target", "debug"), { recursive: true });
  writeFileSync(join(repo, "target", "CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
  writeFileSync(join(repo, "target", "debug", "binary"), "built\n");
  writeFileSync(join(repo, "main.rs"), "kept\n");
  mkdirSync(join(home, "plain", "target"), { recursive: true });
  writeFileSync(join(home, "plain", "target", "notes.md"), "kept\n");
  const { folder } = await backupOpenRig({ home, target });
  const entries = spawnSync("tar", ["-tzf", join(folder, "files.tar.gz")], { encoding: "utf8" }).stdout.split("\n");
  assert.ok(entries.includes("./seat/repo/main.rs"));
  assert.ok(entries.includes("./plain/target/notes.md"), "a folder called target without the mark is kept");
  assert.ok(!entries.some((entry) => entry.startsWith("./seat/repo/target")), "the marked folder is left out");
});

test("a backup finishes while the database is written without a break", async (t) => {
  const { home, target } = fixture(t);
  const db = new DatabaseSync(join(home, "openrig.sqlite"));
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF");
  // About 1,000 pages: ten steps at SQLite's default step size, each one open to a write in between.
  db.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000) INSERT INTO notes SELECT hex(randomblob(2000)) FROM n");
  // The writer gives up after LIMIT writes, so a copy that keeps starting over fails here instead of hanging.
  const LIMIT = 20_000;
  let writes = 0;
  let stopped = false;
  const insert = db.prepare("INSERT INTO notes VALUES ('written meanwhile')");
  const write = () => { if (stopped || writes >= LIMIT) return; insert.run(); writes += 1; setImmediate(write); };
  write();
  try {
    const { folder } = await backupOpenRig({ home, target });
    assert.ok(writes < LIMIT, `the copy only finished once the writes had stopped (${writes})`);
    const copy = new DatabaseSync(join(folder, "openrig.sqlite"), { readOnly: true });
    assert.equal(copy.prepare("SELECT count(*) AS n FROM notes WHERE body = 'row survives'").get().n, 1);
    copy.close();
  } finally {
    stopped = true;
    db.close();
  }
});

test("without a built daemon the restore test fails instead of skipping the migration check", async (t) => {
  const { home, target } = fixture(t);
  const { folder } = await backupOpenRig({ home, target });
  const report = await restoreTest({ backup: folder, daemonDist: join(target, "no-such-dist") });
  assert.equal(report.ok, false);
  assert.equal(report.steps.at(-1).name, "migrations-known");
  assert.equal(report.steps.at(-1).ok, false);
  assert.match(report.steps.at(-1).detail, /no built daemon/);
});

test("the real daemon migrations apply to a restored database", { skip: !existsSync(join(REAL_DIST, "all-migrations.js")) && "daemon not built" }, async (t) => {
  const { home, target } = fixture(t);
  const { folder } = await backupOpenRig({ home, target });
  const report = await restoreTest({ backup: folder });
  assert.equal(report.ok, true, JSON.stringify(report.steps));
  assert.ok(report.steps.at(-1).detail.applied > 100);
});

test("a file over 2 GiB is hashed too", (t) => {
  const root = mkdtempSync(join(tmpdir(), "openrig-backup-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const big = join(root, "big");
  writeFileSync(big, "");
  truncateSync(big, 2 ** 31 + 1); // all zeros, and takes no disk space
  assert.equal(sha256(big), "b8030a8ab89280935633d8d991da3d9907c0f12e8b6fc3bfc515f4d440872b6e"); // from sha256sum
});
