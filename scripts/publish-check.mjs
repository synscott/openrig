#!/usr/bin/env node
// Fork only (not upstream). The fork is public and GitHub keeps old versions of an edited text, so this looks for the
// Windows user name before anything is published, and stops the publish when it finds one.
//
//   node scripts/publish-check.mjs gh <gh arguments...>        check everything the command would send, then run gh
//   node scripts/publish-check.mjs pre-push <remote> <url>     check the commits a push sends (.githooks/pre-push)
//
// A hit is the Windows user name anywhere, or a C:\Users\<x>, C:/Users/<x> or /mnt/c/Users/<x> path where <x> is not a
// placeholder such as <name>. The name is read from the folders under /mnt/c/Users when this runs. It must never be written
// in this repository, so the output masks it too. Where it can't be read, the path patterns still apply and the output says so.
//
// Exit 1: something was found, nothing was published. Exit 2: the text can't be checked, nothing was published.
// Otherwise gh's own exit code, or 0.
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** A publish this check can't vouch for. */
export class CannotCheck extends Error {}

const SYSTEM_ACCOUNT = /^(public|default|default user|all users|defaultuser.*|desktop\.ini)$/i;
const MASK = "****";

/** The Windows account names on this machine, or [] when they can't be read. */
export function windowsUserNames(usersDir = process.env.OPENRIG_PUBLISH_CHECK_USERS_DIR ?? "/mnt/c/Users") {
  try {
    return readdirSync(usersDir, { withFileTypes: true })
      .filter((entry) => !entry.isFile() && !SYSTEM_ACCOUNT.test(entry.name))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// A space or dot in the name may have become another separator, as in a folder slug. A very short name is matched as a whole
// word only, or it would hit inside ordinary words.
const namePattern = (name) => {
  const body = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(escapeRegex).join("[^\\p{L}\\p{N}]{0,3}");
  return body.length < 4 ? `(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])` : body;
};
const PROFILE_PATH = /((?:[a-z]:|\/mnt\/[a-z])[\\/]+users[\\/]+)([^\\/\s"'`|,;:)\]]+)/giu;
const PLACEHOLDER = /^(?:[<{[$%*…].*|\.{3}.*|[^\p{L}\p{N}]*)$/u;

/** Finds the user names and profile paths in `text`. Each hit has its line and that line with every hit masked. */
export function scanText(text, names) {
  const patterns = names.map(namePattern).filter(Boolean).map((source) => new RegExp(source, "giu"));
  const hits = [];
  for (const [index, raw] of String(text).split(/\r\n|\r|\n/).entries()) {
    const kinds = new Set();
    let masked = percentDecoded(raw).normalize("NFC").replace(PROFILE_PATH, (whole, prefix, user) => {
      if (PLACEHOLDER.test(user) || SYSTEM_ACCOUNT.test(user)) return whole;
      kinds.add("Windows profile path");
      return prefix + MASK;
    });
    for (const pattern of patterns) {
      masked = masked.replace(pattern, () => { kinds.add("Windows user name"); return MASK; });
    }
    if (kinds.size === 0) continue;
    const at = Math.max(0, masked.indexOf(MASK) - 40);
    hits.push({ line: index + 1, kind: [...kinds].join(" and "), masked: masked.slice(at, at + 100).trim() });
  }
  return hits;
}

function percentDecoded(line) {
  return line.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try { return decodeURIComponent(run); } catch { return run; }
  });
}

/** Scans fields of the form { where, text, firstLine? }. `where` can hold a path, so it is masked as well. */
export function scanFields(fields, names) {
  return fields.flatMap(({ where, text, firstLine = 1 }) => scanText(text, names).map((hit) => ({
    ...hit, line: hit.line + firstLine - 1, where: scanText(where, names)[0]?.masked ?? where,
  })));
}

const VALUE_FLAGS = new Set(["-t", "--title", "-b", "--body", "-F", "--body-file", "--notes", "-n", "--notes-file", "-R",
  "--repo", "-H", "--head", "-B", "--base", "-X", "--method", "--input", "--field", "--raw-field", "--header", "-q", "--jq"]);
const FILE_FLAGS = new Set(["--body-file", "--notes-file", "--input"]);
// Text these take from somewhere this check doesn't read.
const UNSEEN_TEXT = new Set(["--fill", "--fill-first", "--fill-verbose", "--editor", "-e", "--web", "-w", "--template", "-T", "--recover",
  "--generate-notes"]);

/** Every text a gh command would send: its arguments, and the files and standard input they name. */
export function ghFields(args, { readFile = (path) => readFileSync(path, "utf8"), readStdin = () => readFileSync(0, "utf8") } = {}) {
  // Others, such as release and gist, upload files this check doesn't read.
  if (!["pr", "issue", "api"].includes(args[0])) throw new CannotCheck("only gh pr, gh issue and gh api can be checked");
  const api = args[0] === "api";
  const fields = [];
  let stdin;
  const load = (path, where, json = false) => {
    let text;
    try { text = path === "-" ? (stdin ??= readStdin()) : readFile(path); } catch (error) {
      throw new CannotCheck(`${where}: can't read its file (${error.code ?? "read failed"})`);
    }
    if (!json) return void fields.push({ where, text });
    let value;
    try { value = JSON.parse(text); } catch { throw new CannotCheck(`${where}: the file isn't valid JSON`); }
    // Read as values: JSON escapes would hide a path.
    collectStrings(value, where, fields);
  };
  for (let i = 0; i < args.length; i++) {
    let flag = args[i];
    if (!flag.startsWith("-") || flag === "-") { fields.push({ where: `argument ${i + 1}`, text: flag }); continue; }
    let value;
    const equals = flag.startsWith("--") ? flag.indexOf("=") : -1;
    if (equals > 0) { value = flag.slice(equals + 1); flag = flag.slice(0, equals); }
    // -bText, -Ffile and -df hide a value or a second flag.
    if (/^-[^-]./.test(flag)) throw new CannotCheck(`argument ${i + 1}: write short flags separately from each other and from their values`);
    if (!api && (UNSEEN_TEXT.has(flag) || flag === "-f")) {
      throw new CannotCheck(`${flag} publishes text this check can't see; use --title and --body-file`);
    }
    if (value === undefined && (VALUE_FLAGS.has(flag) || (api && flag === "-f"))) value = args[++i];
    if (value === undefined) continue;
    fields.push({ where: flag, text: value });
    if (FILE_FLAGS.has(flag) || (!api && flag === "-F")) load(value, flag, flag === "--input");
    const typed = api && (flag === "-F" || flag === "--field") ? /^([^=]*)=@(.*)$/s.exec(value) : null;
    if (typed) load(typed[2], `${flag} ${typed[1]}`);
  }
  return { fields, stdin };
}

function collectStrings(value, where, fields) {
  if (typeof value === "string") fields.push({ where, text: value });
  else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      fields.push({ where: `${where} key`, text: key });
      collectStrings(child, Array.isArray(value) ? where : `${where} ${key}`, fields);
    }
  }
}

const NO_COMMIT = /^0+$/;
const UPSTREAM = /[:/]mvschwarz\/openrig(?:\.git)?\/?$/;

/** The commit messages, identities, file names and added lines of every commit that `refLines` (git's pre-push input) would publish. */
export function pushFields(refLines, remote, cwd = process.cwd()) {
  const git = (...args) => execFileSync("git", ["-c", "core.quotePath=false", ...args],
    { cwd, encoding: "utf8", maxBuffer: 1024 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  const lines = (text) => text.split("\n").filter(Boolean);
  // Already public: what this remote has, and upstream's own history.
  const published = lines(git("remote")).filter((name) => name === remote || UPSTREAM.test(git("remote", "get-url", name).trim()))
    .map((name) => `--remotes=${name}`);
  const fields = [];
  const seen = new Set();
  for (const refLine of lines(refLines)) {
    const [localRef, localSha, remoteRef, remoteSha] = refLine.split(" ");
    if (NO_COMMIT.test(localSha)) continue; // a deletion sends nothing
    fields.push({ where: "branch or tag name", text: remoteRef });
    if (git("cat-file", "-t", localSha).trim() === "tag") fields.push({ where: "tag message", text: git("cat-file", "tag", localSha) });
    const known = NO_COMMIT.test(remoteSha) || spawnSync("git", ["cat-file", "-e", remoteSha], { cwd }).status !== 0 ? [] : [remoteSha];
    for (const sha of lines(git("rev-list", localSha, "--not", ...published, ...known))) {
      if (seen.has(sha)) continue;
      seen.add(sha);
      const commit = `commit ${sha.slice(0, 9)}`;
      fields.push({ where: `${commit} author or committer`, text: git("show", "-s", "--format=%an <%ae>%n%cn <%ce>", sha) });
      fields.push({ where: `${commit} message`, text: git("show", "-s", "--format=%B", sha) });
      // For a merge, only what the merge itself changed: its parents are in this list, or already public.
      fields.push(...addedFields(git("show", "--format=", "--unified=0", "--no-color", "--no-ext-diff", "--no-textconv", "--text",
        "--diff-merges=remerge", "--src-prefix=a/", "--dst-prefix=b/", sha), commit));
    }
  }
  return fields;
}

function addedFields(patch, commit) {
  const fields = [];
  let file = "";
  let line = 0;
  let inHunk = false;
  for (const text of patch.split("\n")) {
    if (text.startsWith("diff --git ")) {
      inHunk = false;
      file = text.slice(text.lastIndexOf(" b/") + 3);
      fields.push({ where: `${commit} file name`, text: file });
    } else if (text.startsWith("@@ ")) {
      inHunk = true;
      line = Number(/\+(\d+)/.exec(text)[1]);
    } else if (inHunk && text.startsWith("+")) {
      fields.push({ where: `${commit} ${file}`, text: text.slice(1), firstLine: line++ });
    }
  }
  return fields;
}

function main([mode, ...args]) {
  const names = windowsUserNames();
  if (names.length === 0) {
    console.error("publish-check: the Windows user name can't be read here, so the name check didn't run. Only path patterns were checked.");
  }
  let fields, stdin;
  try {
    if (mode === "gh" && args.length > 0) ({ fields, stdin } = ghFields(args));
    else if (mode === "pre-push" && args.length > 0) fields = pushFields(readFileSync(0, "utf8"), args[0]);
    else throw new CannotCheck("usage: publish-check.mjs gh <gh arguments...> | pre-push <remote> <url>");
  } catch (error) {
    // Only this script's own messages: git's errors and a stack trace can quote a path.
    console.error(`publish-check: nothing was published. ${error instanceof CannotCheck ? error.message : "The check itself failed."}`);
    return 2;
  }
  const hits = scanFields(fields, names);
  if (hits.length > 0) {
    console.error("publish-check: nothing was published. Write <name> instead of the Windows user name in:");
    for (const hit of hits) console.error(`  ${hit.where}, line ${hit.line}: ${hit.kind}: ${hit.masked}`);
    if (mode === "pre-push") console.error("Rewrite the commits that hold it: a later commit that removes it still publishes the earlier one.");
    return 1;
  }
  if (mode !== "gh") return 0;
  // No terminal input: gh would otherwise ask for text that was never checked.
  const run = spawnSync("gh", args, { input: stdin ?? "", stdio: ["pipe", "inherit", "inherit"] });
  if (run.error) console.error(`publish-check: gh didn't start (${run.error.code}).`);
  return run.status ?? 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main(process.argv.slice(2));
