#!/usr/bin/env node
// Fork only (not upstream): back up a running OpenRig home without stopping it.
//
//   node scripts/backup-openrig.mjs --target <dir> [--home <OPENRIG_HOME>] [--include-transcripts] [--include-secrets]
//
// Writes <dir>/openrig-<UTC stamp>/ holding:
//   openrig.sqlite   the daemon database, copied with SQLite's online backup API (safe while the daemon writes)
//   files.tar.gz     the rest of the home, minus what EXCLUDED lists and folders marked as caches (CACHEDIR.TAG)
//   manifest.json    what was copied, sizes and SHA-256s; scripts/restore-test.mjs checks a backup against it
// Never overwrites: a backup folder that already exists is refused. Fails closed: if the finished archive still lists
// an entry under a credential path or named like a credential file (an exclusion that didn't match), it deletes the
// partial backup and exits non-zero. It only knows credentials by name. backup-key-files.test.mjs fails when the code
// writes one with a telling name that isn't here; one with an unremarkable name must be added to SECRET_PATHS by hand.
// Prints the manifest as JSON.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Left out of files.tar.gz. The database goes through the backup API instead of a file copy. */
export const EXCLUDED = ["openrig.sqlite", "openrig.sqlite-wal", "openrig.sqlite-shm", "openrig.sqlite-journal", "backups", "logs", "run"];
/**
 * Credentials, by name, at any depth (a nested OpenRig home under workspace/ has its own). Left out unless
 * --include-secrets, because the target may be a disk other accounts can read. A folder anywhere with one of these
 * names is left out whole, even when it isn't a credential: losing it from a backup is the safe mistake.
 */
export const SECRET_PATHS = ["secrets", "network-secrets", "environment-secrets", "terminal-token", "auth.json", "auth-profiles", ".credentials.json", "private", "authority", "activity-hook-token", "activity-endpoint.json"];
/** Raw terminal logs: anything pasted into a seat's terminal is in them. Left out unless --include-transcripts. */
export const TRANSCRIPT_PATHS = ["transcripts"];
/** Credential files anywhere in the home (for example a2a/bearer.token), matched by name. Also left out by default. */
// agent.db (with its -wal and -shm) is where an OMP seat keeps its login.
export const SECRET_PATTERNS = ["*.token", "*.key", "*.pem", "*token.json", "agent.db*"];

/** In pieces: Node refuses to read a file over 2 GiB at once, and the archive can grow past that. */
export function sha256(path) {
  const hash = createHash("sha256"), piece = Buffer.allocUnsafe(4 * 1024 * 1024), file = openSync(path, "r");
  try {
    for (let read; (read = readSync(file, piece)) > 0;) hash.update(piece.subarray(0, read));
  } finally { closeSync(file); }
  return hash.digest("hex");
}

export function stampFor(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

/** Archive entries that look like credentials: any path segment named in SECRET_PATHS, or a SECRET_PATTERNS name. */
export function credentialEntries(entries) {
  const names = SECRET_PATTERNS.map((pattern) => new RegExp(`^${pattern.replace(/[.]/g, "\\.").replace(/\*/g, ".*")}$`));
  return entries.filter((entry) => {
    const segments = entry.replace(/\/$/, "").split("/");
    return segments.some((segment) => SECRET_PATHS.includes(segment)) || names.some((name) => name.test(segments.at(-1)));
  });
}

export async function backupOpenRig({ home, target, includeSecrets = false, includeTranscripts = false, now = new Date() }) {
  const sqlite = await import("node:sqlite").catch(() => null);
  if (!sqlite?.backup) throw new Error("node:sqlite with backup() is required (Node 22.16+ or 24).");
  const database = join(home, "openrig.sqlite");
  if (!existsSync(database)) throw new Error(`No OpenRig database at ${database}.`);
  const name = `openrig-${stampFor(now)}`;
  const folder = join(target, name);
  if (existsSync(folder)) throw new Error(`Backup folder already exists: ${folder}`);
  const partial = `${folder}.partial`;
  if (existsSync(partial)) throw new Error(`An unfinished backup is already at ${partial}: inspect or remove it first.`);
  mkdirSync(target, { recursive: true });
  // Created exclusively (no recursive): if another run made it since the check, this throws instead of sharing it.
  mkdirSync(partial);

  const source = new sqlite.DatabaseSync(database, { readOnly: true });
  try {
    // A rate above the number of pages copies them all in one step (newer Node 24 versions refuse -1). SQLite starts a
    // stepwise copy over whenever another process writes between steps, so on a busy daemon the default (100 pages a
    // step) never finishes. The daemon's database is in WAL mode, where a long read doesn't hold up its writes.
    await sqlite.backup(source, join(partial, "openrig.sqlite"), { rate: 2 ** 31 - 1 });
  } finally {
    source.close();
  }
  const check = new sqlite.DatabaseSync(join(partial, "openrig.sqlite"), { readOnly: true });
  const integrity = check.prepare("PRAGMA integrity_check").get();
  check.close();
  if (Object.values(integrity)[0] !== "ok") throw new Error(`Backup integrity check failed: ${JSON.stringify(integrity)}`);

  // Top-level paths are anchored (./backups); credential names are not, so they match at any depth.
  const excluded = [...EXCLUDED, ...(includeTranscripts ? [] : TRANSCRIPT_PATHS)];
  const patterns = includeSecrets ? [] : [...SECRET_PATHS, ...SECRET_PATTERNS];
  // --exclude-caches-all skips folders that build tools mark with a CACHEDIR.TAG (Cargo's target/, for one): they can
  // be built again, and one seat's checkout inside the home can hold many gigabytes of them.
  const tar = spawnSync("tar", ["-czf", join(partial, "files.tar.gz"), "--exclude-caches-all", "-C", home,
    ...excluded.map((entry) => `--exclude=./${entry}`), ...patterns.map((pattern) => `--exclude=${pattern}`), "."], { encoding: "utf8" });
  // GNU tar exits 1 when a file changed while it was read: expected on a live home, and recorded.
  if (tar.status !== 0 && tar.status !== 1) throw new Error(`tar failed (${tar.status}): ${tar.stderr.trim()}`);
  if (!includeSecrets) {
    const listing = spawnSync("tar", ["-tzf", join(partial, "files.tar.gz")], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    const leaked = listing.status === 0 ? credentialEntries(listing.stdout.split("\n").filter(Boolean)) : null;
    if (!leaked || leaked.length) {
      rmSync(partial, { recursive: true, force: true });
      throw new Error(leaked ? `Refused: the archive held credential-like entries: ${leaked.slice(0, 5).join(", ")}` : "Could not list the archive to check it for credentials.");
    }
  }

  const files = ["openrig.sqlite", "files.tar.gz"].map((file) => ({
    file, bytes: statSync(join(partial, file)).size, sha256: sha256(join(partial, file)),
  }));
  const manifest = {
    kind: "openrig-home-backup", version: 1, createdAt: now.toISOString(), home, excluded, excludedAnyDepth: patterns, taggedCachesExcluded: true,
    secretsIncluded: includeSecrets, transcriptsIncluded: includeTranscripts, filesChangedWhileReading: tar.status === 1, files,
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
    process.stderr.write("Usage: node scripts/backup-openrig.mjs --target <dir> [--home <OPENRIG_HOME>] [--include-transcripts] [--include-secrets]\n");
    return 2;
  }
  const home = resolve(argument(argv, "--home") ?? process.env.OPENRIG_HOME ?? join(homedir(), ".openrig"));
  const result = await backupOpenRig({ home, target: resolve(target), includeSecrets: argv.includes("--include-secrets"),
    includeTranscripts: argv.includes("--include-transcripts") });
  process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`${JSON.stringify({ ok: false, error: error.message })}\n`);
    process.exitCode = 1;
  });
}
