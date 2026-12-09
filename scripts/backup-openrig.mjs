#!/usr/bin/env node
// Fork only (not upstream): back up a running OpenRig home without stopping it.
//
//   node scripts/backup-openrig.mjs --target <dir> [--home <OPENRIG_HOME>] [--include-secrets]
//
// Writes <dir>/openrig-<UTC stamp>/ holding:
//   openrig.sqlite   the daemon database, copied with SQLite's online backup API (safe while the daemon writes)
//   files.tar.gz     the rest of the home, minus what EXCLUDED lists
//   manifest.json    what was copied, sizes and SHA-256s; scripts/restore-test.mjs checks a backup against it
// Never overwrites: a backup folder that already exists is refused. Prints the manifest as JSON.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Left out of files.tar.gz. The database goes through the backup API instead of a file copy. */
export const EXCLUDED = ["openrig.sqlite", "openrig.sqlite-wal", "openrig.sqlite-shm", "openrig.sqlite-journal", "backups", "logs", "run"];
/** Credentials. Left out unless --include-secrets, because the target may be a disk other accounts can read. */
export const SECRET_PATHS = ["secrets", "private", "authority", "activity-hook-token"];
/** Credential files anywhere in the home (for example a2a/bearer.token), matched by name. Also left out by default. */
export const SECRET_PATTERNS = ["*.token", "*.key", "*.pem", "*token.json"];

export function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function stampFor(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

export async function backupOpenRig({ home, target, includeSecrets = false, now = new Date() }) {
  const sqlite = await import("node:sqlite").catch(() => null);
  if (!sqlite?.backup) throw new Error("node:sqlite with backup() is required (Node 22.16+ or 24).");
  const database = join(home, "openrig.sqlite");
  if (!existsSync(database)) throw new Error(`No OpenRig database at ${database}.`);
  const name = `openrig-${stampFor(now)}`;
  const folder = join(target, name);
  if (existsSync(folder)) throw new Error(`Backup folder already exists: ${folder}`);
  const partial = `${folder}.partial`;
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true });

  const source = new sqlite.DatabaseSync(database, { readOnly: true });
  try {
    await sqlite.backup(source, join(partial, "openrig.sqlite"));
  } finally {
    source.close();
  }
  const check = new sqlite.DatabaseSync(join(partial, "openrig.sqlite"), { readOnly: true });
  const integrity = check.prepare("PRAGMA integrity_check").get();
  check.close();
  if (Object.values(integrity)[0] !== "ok") throw new Error(`Backup integrity check failed: ${JSON.stringify(integrity)}`);

  const excluded = includeSecrets ? EXCLUDED : [...EXCLUDED, ...SECRET_PATHS];
  const patterns = includeSecrets ? [] : SECRET_PATTERNS;
  const tar = spawnSync("tar", ["-czf", join(partial, "files.tar.gz"), "-C", home,
    ...excluded.map((entry) => `--exclude=./${entry}`), ...patterns.map((pattern) => `--exclude=${pattern}`), "."], { encoding: "utf8" });
  // GNU tar exits 1 when a file changed while it was read: expected on a live home, and recorded.
  if (tar.status !== 0 && tar.status !== 1) throw new Error(`tar failed (${tar.status}): ${tar.stderr.trim()}`);

  const files = ["openrig.sqlite", "files.tar.gz"].map((file) => ({
    file, bytes: statSync(join(partial, file)).size, sha256: sha256(join(partial, file)),
  }));
  const manifest = {
    kind: "openrig-home-backup", version: 1, createdAt: now.toISOString(), home, excluded, excludedPatterns: patterns,
    secretsIncluded: includeSecrets, filesChangedWhileReading: tar.status === 1, files,
  };
  writeFileSync(join(partial, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  renameSync(partial, folder);
  return { folder, manifest };
}

function argument(argv, name) {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
}

async function main(argv) {
  const target = argument(argv, "--target");
  if (!target) {
    process.stderr.write("Usage: node scripts/backup-openrig.mjs --target <dir> [--home <OPENRIG_HOME>] [--include-secrets]\n");
    return 2;
  }
  const home = resolve(argument(argv, "--home") ?? process.env.OPENRIG_HOME ?? join(homedir(), ".openrig"));
  const result = await backupOpenRig({ home, target: resolve(target), includeSecrets: argv.includes("--include-secrets") });
  process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`${JSON.stringify({ ok: false, error: error.message })}\n`);
    process.exitCode = 1;
  });
}
