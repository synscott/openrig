// Fork only. The backup leaves credentials out by name (SECRET_PATHS and SECRET_PATTERNS in backup-openrig.mjs), so a
// name missing there puts a key into every backup: network-secrets did, until 2026-12-23. This reads the paths that the
// code under packages/ builds and fails when one is named like a credential and the backup would keep it.
// It can't see a key file with an unremarkable name, a name put together elsewhere, or what other programs keep in the home.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { credentialEntries } from "./backup-openrig.mjs";

const PACKAGES = fileURLToPath(new URL("../packages/", import.meta.url));
const CREDENTIAL_NAME = /secret|token|credential|bearer|passw|(^|[-_.])(api)?keys?([-_.]|$)|(^|[-_.])auth([-_.]|$)|\.pem$/i;

/** Named like a credential, and the backup may keep it. Say why. */
const NOT_CREDENTIALS = {
  "auth-seat-registry.tsv": "which seat uses which login, by name; the logins are in auth-profiles",
  "mcp-http-tokens.json": "only the SHA-256 of random tokens; a restored home needs it for its callers to get in",
};

/** The paths in one source text that are named like a credential: the quoted parts of a path-building call, or a constant
 *  that names a file or folder. A part filled in at run time reads as X. */
export function credentialPaths(source) {
  const found = [];
  const add = (index, text) => {
    const parts = [...text.matchAll(/"([^"\n]*)"|'([^'\n]*)'|`([^`]*)`/g)]
      .flatMap(([, a, b, c]) => (a ?? b ?? c).replace(/\$\{[^}]*\}/g, "X").split("/")).filter((part) => part && !/\s/.test(part));
    if (parts.some((part) => CREDENTIAL_NAME.test(part))) found.push({ path: parts.join("/"), line: source.slice(0, index).split("\n").length });
  };
  for (const call of source.matchAll(/\b(?:join|resolve|pathJoin|get\w*OpenRigPath)\(/g)) {
    const start = call.index + call[0].length;
    let end = start;
    for (let depth = 1; end < source.length && depth > 0; end++) depth += source[end] === "(" ? 1 : source[end] === ")" ? -1 : 0;
    if (end - start < 400) add(call.index, source.slice(start, end - 1));
  }
  for (const constant of source.matchAll(/\bconst \w*(?:FILE|DIR|FOLDER|PATH)\w* = (["'`][^"'`\n]+["'`]);/g)) add(constant.index, constant[1]);
  return found;
}

/** Copies of other packages that build-package.sh puts into the CLI. Git ignores them, and one left behind can be old. */
const COPIES = ["daemon", "ui", "studio", "work-rules"].map((name) => join(PACKAGES, "cli", name));

function* sources(folder) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (["node_modules", "dist", "test", "tests"].includes(entry.name)) continue;
    const path = join(folder, entry.name);
    if (COPIES.includes(path)) continue;
    if (entry.isDirectory()) yield* sources(path);
    else if (/\.(ts|tsx|mjs|cjs|js)$/.test(entry.name) && !/\.test\./.test(entry.name)) yield path;
  }
}

test("the backup leaves out every path the code names like a credential", () => {
  const paths = [...sources(PACKAGES)].flatMap((file) => credentialPaths(readFileSync(file, "utf8"))
    .map(({ path, line }) => ({ path, at: `packages/${relative(PACKAGES, file).split(sep).join("/")}:${line}` })));
  // A scan that finds nothing would pass too: these are written today, one of them through a constant.
  for (const known of ["network-secrets", "terminal-token", "activity-hook-token"]) {
    assert.ok(paths.some(({ path }) => path.split("/").includes(known)), `the scan no longer finds ${known}`);
  }
  const kept = paths.filter(({ path }) => credentialEntries([path]).length === 0 && !Object.hasOwn(NOT_CREDENTIALS, path.split("/").at(-1)));
  assert.deepEqual(kept.map(({ path, at }) => `${path} (${at})`), [],
    "the backup would keep these: add the name to SECRET_PATHS in backup-openrig.mjs, or to NOT_CREDENTIALS here with the reason");
});

test("a new key folder is found, however its path is written", () => {
  const found = credentialPaths([
    "const file = join(home, 'device-secrets', id, `credential-${revision}.json`);",
    'return getDefaultOpenRigPath("hosted/api-keys/one.json");',
    'const KEY_FILE = "machine.key";',
    'const words = join(home, "the recorded token");',
    'const keyboard = join(home, "keyboard.json");',
  ].join("\n"));
  assert.deepEqual(found, [
    { path: "device-secrets/credential-X.json", line: 1 },
    { path: "hosted/api-keys/one.json", line: 2 },
    { path: "machine.key", line: 3 },
  ]);
});
