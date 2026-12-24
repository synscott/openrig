#!/usr/bin/env node
// Fork only (not upstream): prove a backup from scripts/backup-openrig.mjs restores, without touching any live home.
//
//   node scripts/restore-test.mjs --backup <dir>/openrig-<stamp> [--keep]
//
// Restores into a new temporary OPENRIG_HOME and checks, in order:
//   1. every file matches manifest.json (size and SHA-256)
//   2. files.tar.gz extracts
//   3. the restored database passes PRAGMA integrity_check
//   4. its schema_migrations are all known to this checkout's daemon (otherwise this code is older than the data)
//   5. this checkout's daemon migrations apply to it cleanly (on the restored copy only)
// Step 5 needs a built daemon (npm run build) and is skipped, and reported, without one.
// Prints a JSON report; exit 0 only when every step that ran passed. Removes the temporary home unless --keep.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sha256 } from "./backup-openrig.mjs";

const DAEMON_DIST = fileURLToPath(new URL("../packages/daemon/dist/db/", import.meta.url));

async function loadDaemonMigrations(dist) {
  if (!existsSync(join(dist, "all-migrations.js"))) return null;
  const [{ migrate }, { ALL_MIGRATIONS }] = await Promise.all([
    import(pathToFileURL(join(dist, "migrate.js")).href),
    import(pathToFileURL(join(dist, "all-migrations.js")).href),
  ]);
  return { migrate, migrations: ALL_MIGRATIONS };
}

export async function restoreTest({ backup, keep = false, daemonDist = DAEMON_DIST }) {
  const steps = [];
  const step = (name, ok, detail) => { steps.push({ name, ok, ...(detail === undefined ? {} : { detail }) }); return ok; };
  const home = mkdtempSync(join(tmpdir(), "openrig-restore-test-"));
  try {
    const manifest = JSON.parse(readFileSync(join(backup, "manifest.json"), "utf8"));
    const mismatched = manifest.files.filter(({ file, bytes, sha256: expected }) =>
      !existsSync(join(backup, file)) || statSync(join(backup, file)).size !== bytes || sha256(join(backup, file)) !== expected);
    if (!step("manifest", mismatched.length === 0, mismatched.length ? { mismatched: mismatched.map(({ file }) => file) } : undefined)) {
      return { ok: false, backup, steps };
    }

    const tar = spawnSync("tar", ["-xzf", join(backup, "files.tar.gz"), "-C", home], { encoding: "utf8" });
    if (!step("extract", tar.status === 0, tar.status === 0 ? undefined : tar.stderr.trim())) return { ok: false, backup, steps };

    const { DatabaseSync } = await import("node:sqlite");
    const database = join(home, "openrig.sqlite");
    const copied = spawnSync("cp", [join(backup, "openrig.sqlite"), database]);
    if (!step("copy-database", copied.status === 0)) return { ok: false, backup, steps };
    const db = new DatabaseSync(database);
    const integrity = Object.values(db.prepare("PRAGMA integrity_check").get())[0];
    const applied = db.prepare("SELECT name FROM schema_migrations").all().map(({ name }) => name);
    db.close();
    if (!step("integrity", integrity === "ok", integrity === "ok" ? undefined : integrity)) return { ok: false, backup, steps };

    const daemon = await loadDaemonMigrations(daemonDist);
    if (!daemon) {
      // Without this checkout's migrations the restore is unproven, so it is not a pass.
      step("migrations-known", false, "no built daemon to check migrations against: run npm run build -w packages/daemon");
      return { ok: false, backup, steps };
    }
    const known = new Set(daemon.migrations.map(({ name }) => name));
    const unknown = applied.filter((name) => !known.has(name));
    const pending = daemon.migrations.filter(({ name }) => !applied.includes(name)).map(({ name }) => name);
    if (!step("migrations-known", unknown.length === 0, unknown.length ? { unknownToThisCheckout: unknown } : { applied: applied.length, pending: pending.length })) {
      return { ok: false, backup, steps };
    }
    const { default: Database } = await import("better-sqlite3");
    const writable = new Database(database);
    try {
      daemon.migrate(writable, daemon.migrations);
      step("migrate", true, { applied: pending.length });
    } catch (error) {
      step("migrate", false, error.message);
    } finally {
      writable.close();
    }
    return { ok: steps.every(({ ok }) => ok !== false), backup, home: keep ? home : undefined, steps };
  } finally {
    if (!keep) {
      // Read-only folders in the backup can't be emptied; chmod -R doesn't follow the links it meets.
      spawnSync("chmod", ["-R", "u+rwx", home]);
      rmSync(home, { recursive: true, force: true });
    }
  }
}

async function main(argv) {
  const index = argv.indexOf("--backup");
  if (index === -1 || !argv[index + 1]) {
    process.stderr.write("Usage: node scripts/restore-test.mjs --backup <dir>/openrig-<stamp> [--keep]\n");
    return 2;
  }
  const report = await restoreTest({ backup: resolve(argv[index + 1]), keep: argv.includes("--keep") });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report.ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`${JSON.stringify({ ok: false, error: error.message })}\n`);
    process.exitCode = 1;
  });
}
