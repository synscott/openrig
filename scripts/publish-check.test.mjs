// Fork only. The user name here is made up; never put a real one in this file. Profile paths are joined from parts so that
// this file passes the check it tests.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { scanText, windowsUserNames } from "./publish-check.mjs";

const SCRIPT = resolve(import.meta.dirname, "publish-check.mjs");
const NAME = "Zorblatt";
const back = (user) => ["C:", "Users", user, "notes.txt"].join("\\");
const forward = (user) => ["C:", "Users", user, "notes.txt"].join("/");
const mounted = (user) => ["/mnt/c", "Users", user, "notes.txt"].join("/");

/** A machine with the made-up account (or none), and a gh that records what it was asked to send. */
function machine(t, { users = ["Public", "Default", "defaultuser0", NAME] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "publish-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const usersDir = join(root, "windows-users");
  if (users) for (const user of users) mkdirSync(join(usersDir, user), { recursive: true });
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${root}/sent"\ncat > "${root}/sent-stdin"\nexit \${GH_EXIT:-0}\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, OPENRIG_PUBLISH_CHECK_USERS_DIR: usersDir };
  const run = (args, { input = "", cwd = root, extraEnv = {} } = {}) => {
    const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, input, encoding: "utf8", env: { ...env, ...extraEnv } });
    return { code: result.status, output: result.stdout + result.stderr };
  };
  const file = (name, text) => { writeFileSync(join(root, name), text); return join(root, name); };
  const sent = () => (existsSync(join(root, "sent")) ? readFileSync(join(root, "sent"), "utf8") : null);
  return { root, run, file, sent, sentStdin: () => readFileSync(join(root, "sent-stdin"), "utf8") };
}

function assertStopped({ code, output }, where) {
  assert.equal(code, 1, output);
  assert.match(output, where);
  assert.match(output, /\*{4}/);
  assert.doesNotMatch(output, new RegExp(NAME, "i"), "the output must not show the name");
}

test("gh: a name in a title, body, comment, review or edit is stopped before gh runs", async (t) => {
  const cases = {
    title: [(m) => ["pr", "create", "--title", `fix ${NAME}'s path`, "--body-file", m.file("b.md", "ok")], /--title, line 1/],
    "body file": [(m) => ["pr", "create", "--title", "ok", "--body-file", m.file("b.md", `one\ntwo\nsee ${NAME}\n`)], /--body-file, line 3/],
    "short body flag": [(m) => ["pr", "edit", "7", "-F", m.file("b.md", NAME)], /-F, line 1/],
    "joined body flag": [(m) => ["pr", "edit", "7", `--body-file=${m.file("b.md", NAME)}`], /--body-file, line 1/],
    comment: [() => ["pr", "comment", "7", "--body", `hi ${NAME.toUpperCase()}`], /--body, line 1/],
    "closing comment": [() => ["pr", "close", "7", "-c", NAME], /argument 5, line 1/],
    review: [() => ["pr", "review", "7", "--comment", "-b", NAME], /-b, line 1/],
    "api edit from JSON": [(m) => ["api", "-X", "PATCH", "repos/o/r/pulls/7", "--input", m.file("b.json", JSON.stringify({ body: `x\n${back("someone")}` }))],
      /--input body, line 2/],
    "api edit from a file": [(m) => ["api", "repos/o/r/pulls/7", "-F", `body=@${m.file("b.md", `x\n${NAME}`)}`], /-F body, line 2/],
    "api field": [() => ["api", "repos/o/r/issues/7/comments", "-f", `body=${NAME}`], /-f, line 1/],
  };
  for (const [name, [args, where]] of Object.entries(cases)) {
    await t.test(name, (t) => {
      const m = machine(t);
      assertStopped(m.run(["gh", ...args(m)]), where);
      assert.equal(m.sent(), null, "gh must not run");
    });
  }
});

test("gh: standard input is checked, and reaches gh unchanged when clean", (t) => {
  const m = machine(t);
  assertStopped(m.run(["gh", "pr", "comment", "7", "--body-file", "-"], { input: NAME }), /--body-file, line 1/);
  assert.equal(m.sent(), null);
  assert.equal(m.run(["gh", "pr", "comment", "7", "--body-file", "-"], { input: "clean\ntext" }).code, 0);
  assert.equal(m.sentStdin(), "clean\ntext");
});

test("gh: a clean command is passed on as written, with gh's exit code", (t) => {
  const m = machine(t);
  const body = m.file("b.md", `Use ${back("<name>")} and /home/syn/code.`);
  assert.equal(m.run(["gh", "pr", "create", "--title", "a b", "--body-file", body]).code, 0);
  assert.equal(m.sent(), ["pr", "create", "--title", "a b", "--body-file", body, ""].join("\n"));
  assert.equal(m.run(["gh", "pr", "view", "7"], { extraEnv: { GH_EXIT: "4" } }).code, 4);
});

test("gh: text the check can't see is refused, not passed", (t) => {
  const m = machine(t);
  for (const args of [["pr", "create", "--fill"], ["pr", "create", "-f"], ["pr", "comment", "7", "--editor"], ["pr", "create", "-df"],
    ["pr", "comment", "7", `-b${NAME}`], ["pr", "comment", "7", "--body-file", join(m.root, "missing")],
    ["api", "x", "--input", m.file("bad.json", "{")], ["release", "create", "v1", "notes.zip"]]) {
    const { code, output } = m.run(["gh", ...args]);
    assert.equal(code, 2, `${args.join(" ")}: ${output}`);
    assert.match(output, /nothing was published/);
    assert.doesNotMatch(output, new RegExp(NAME, "i"));
  }
  assert.equal(m.sent(), null);
});

test("the three path forms are stopped for any name; placeholders and system accounts pass", () => {
  for (const path of [back, forward, mounted]) {
    const [hit] = scanText(`at ${path("someone")}`, []);
    assert.equal(hit?.kind, "Windows profile path", path("x"));
    assert.doesNotMatch(hit.masked, /someone/);
    for (const fine of ["<name>", "%USERNAME%", "$USER", "${user}", "{user}", "...", "*", "Public", "Default"]) {
      assert.deepEqual(scanText(path(fine), []), [], path(fine));
    }
  }
  assert.deepEqual(scanText("the folders under /mnt/c/Users/. And /home/syn.", []), []);
});

test("the name is found in other spellings; a short one only as a whole word", () => {
  for (const text of [`c--Users-${NAME}-code`, encodeURIComponent(back(NAME)), `my${NAME.toLowerCase()}file`, JSON.stringify(back(NAME))]) {
    assert.equal(scanText(text, [NAME]).length, 1, text);
    assert.doesNotMatch(scanText(text, [NAME])[0].masked, new RegExp(NAME, "i"));
  }
  assert.equal(scanText("folder zor-blatt", ["Zor Blatt"]).length, 1);
  assert.equal(scanText("ask Bo today", ["Bo"]).length, 1);
  assert.deepEqual(scanText("the body", ["Bo"]), []);
});

test("when the name can't be read, the output says so and paths are still stopped", (t) => {
  const m = machine(t, { users: null });
  const clean = m.run(["gh", "pr", "comment", "7", "--body", `hello ${NAME}`]);
  assert.equal(clean.code, 0);
  assert.match(clean.output, /can't be read here, so the name check didn't run/);
  assert.equal(m.run(["gh", "pr", "comment", "7", "--body", mounted("someone")]).code, 1);
  assert.deepEqual(windowsUserNames(join(m.root, "windows-users")), []);
});

/** A clone with one pushed commit, and a way to run the hook's check on a push of HEAD. */
function clone(t) {
  const m = machine(t);
  const work = join(m.root, "work");
  const git = (...args) => execFileSync("git", args, { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } }).trim();
  mkdirSync(work);
  execFileSync("git", ["init", "-q", "--bare", join(m.root, "remote.git")]);
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", join(m.root, "remote.git"));
  const commit = (message, files = {}) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(work, name), text);
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", message);
  };
  commit("start", { "a.txt": "one\n" });
  git("push", "-q", "origin", "main");
  const push = (ref = "HEAD", name = "refs/heads/topic") => m.run(["pre-push", "origin", "url"],
    { cwd: work, input: `${name} ${git("rev-parse", ref)} ${name} ${"0".repeat(40)}\n` });
  return { git, commit, push };
}

test("pre-push: a commit message is stopped, and so is one below the tip", (t) => {
  const { commit, push } = clone(t);
  commit("clean");
  assert.equal(push().code, 0);
  commit(`subject\n\nseen by ${NAME}`);
  commit("clean again");
  assertStopped(push(), /commit [0-9a-f]{9} message, line 3/);
});

test("pre-push: an added line is stopped with its file and line, even when a later commit removes it", (t) => {
  const { commit, push } = clone(t);
  commit("add", { "a.txt": `one\ntwo\n${mounted("someone")}\n` });
  commit("remove", { "a.txt": "one\ntwo\n" });
  assertStopped(push(), /commit [0-9a-f]{9} a\.txt, line 3: Windows profile path/);
});

test("pre-push: file names, author names, branch names and tag messages are checked", (t) => {
  const byFile = clone(t);
  byFile.commit("add", { [`${NAME}.txt`]: "x\n" });
  assertStopped(byFile.push(), /file name/);
  const byAuthor = clone(t);
  byAuthor.git("commit", "-q", "--allow-empty", "-m", "clean", "--author", `${NAME} <t@example.invalid>`);
  assertStopped(byAuthor.push(), /author or committer/);
  const byRef = clone(t);
  byRef.commit("clean");
  assertStopped(byRef.push("HEAD", `refs/heads/${NAME}`), /branch or tag name/);
  byRef.git("tag", "-a", "v1", "-m", `for ${NAME}`);
  assertStopped(byRef.push("v1", "refs/tags/v1"), /tag message/);
});

test("pre-push: what the remote already has is not checked again, and a merge is checked for its own changes", (t) => {
  const { git, commit, push } = clone(t);
  commit("old", { "old.txt": `${NAME}\n` });
  git("push", "-q", "origin", "main");
  git("checkout", "-q", "-b", "topic", "HEAD~1");
  commit("mine", { "mine.txt": "x\n" });
  git("merge", "-q", "--no-ff", "--no-commit", "main");
  git("commit", "-q", "-m", "merge main");
  assert.equal(push().code, 0, push().output);
  commit("next");
  git("checkout", "-q", "-b", "other", "main");
  commit("theirs", { "theirs.txt": "x\n" });
  git("merge", "-q", "--no-ff", "--no-commit", "topic");
  commit("merge with an edit", { "mine.txt": `${NAME}\n` });
  assertStopped(push(), /mine\.txt, line 1/);
});

test("pre-push: a deletion passes, and a check that fails stops the push", (t) => {
  const { git } = clone(t);
  const m = machine(t);
  assert.equal(m.run(["pre-push", "origin", "url"], { cwd: git("rev-parse", "--show-toplevel"), input: `(delete) ${"0".repeat(40)} refs/heads/x ${git("rev-parse", "HEAD")}\n` }).code, 0);
  assert.equal(m.run(["pre-push", "origin", "url"], { input: `refs/heads/x ${"1".repeat(40)} refs/heads/x ${"0".repeat(40)}\n` }).code, 2);
});
