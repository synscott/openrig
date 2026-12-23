#!/usr/bin/env node
// Fork only (not upstream): finds tests that only pass when nothing pauses between starting a short timer and the step
// that has to beat it. A slow machine turns those red at random; this makes the pause happen every time.
//
//   node scripts/late-step.mjs [cli|daemon|tui] [part of a file name]      (default: all three)
//
// For each test file that sets a timeout, deadline, budget, wait or grace of 20 to 2000 ms, it runs that file alone with
// this file preloaded in the Vitest worker. Right after code under test or the test itself starts a timer of that
// length, the process is held until the timer is due, or for 600 ms if that is sooner. A failure means: that limit has to
// cover setup. Start the limit after the setup (packages/daemon/test/helpers/deadline-on-cue.ts), or make it generous if
// it isn't what is tested.
// It can't see a limit in a child process (scripts/stall-run.mjs does), a mocked clock, or a number computed elsewhere: a
// file that passes with 0 held shows nothing, and is listed as "none", not as passed.
// Prints one line per file; exits 1 when any file fails. Run it with nothing else going: it takes three files at a time
// and doesn't start beside a gate (exit 3), unless it is for one to three files.
import { execFile, spawnSync } from "node:child_process";
import { appendFileSync, globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const LIMIT = /\b(\w*(?:timeout|deadline|budget|wait|grace)\w*)["']?\s*[:=]\s*(\d[\d_]*)\b(?!\s*[*\d.])|AbortSignal\.timeout\((\d[\d_]*)\)/gi;
/** A host stall this long has turned gates red; a longer hold would only outlast limits that are generous enough. */
const LONGEST_HOLD_MS = 600;
const OTHER_UNIT = /seconds|minutes|poll|lines|tokens|^timeout$/i;

/** The short limits, in ms, that a test file's text sets. */
export function shortLimits(source) {
  const found = new Set();
  for (const [, name, value, signal] of source.matchAll(LIMIT)) {
    const ms = Number((value ?? signal).replaceAll("_", ""));
    if (ms >= 20 && ms <= 2_000 && !(name && OTHER_UNIT.test(name))) found.add(ms);
  }
  return [...found].sort((a, b) => a - b);
}

/** In the worker: hold the process right after a timer of about one of these lengths starts. */
function holdAfter(limits, log) {
  const now = performance.now.bind(performance); // a test may stop or replace the clock
  const hold = (ms) => {
    // Code that arms what is left of a budget asks for a little less than the whole.
    if (!limits.some((limit) => ms <= limit && ms > limit * 0.8)) return;
    const caller = new Error().stack.split("\n")[3] ?? "";
    if (/node_modules|node:/.test(caller)) return;
    appendFileSync(log, `${ms} ${caller.trim()}\n`);
    for (const until = now() + Math.min(ms * 1.2 + 5, LONGEST_HOLD_MS); now() < until;) { /* held */ }
  };
  const { setTimeout: set } = globalThis;
  const signal = AbortSignal.timeout.bind(AbortSignal);
  globalThis.setTimeout = Object.assign(function setTimeout(fn, ms, ...args) { const timer = set(fn, ms, ...args); hold(ms); return timer; }, set);
  AbortSignal.timeout = (ms) => { const started = signal(ms); hold(ms); return started; };
}

async function sweep(packages, part) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const files = packages.flatMap((name) => globSync(`packages/${name}/test/**/*.test.{ts,tsx}`, { cwd: root }).map((file) => ({ name, file })))
    .filter(({ file }) => file.includes(part))
    .map((entry) => ({ ...entry, limits: shortLimits(readFileSync(join(root, entry.file), "utf8")) }))
    .filter(({ limits }) => limits.length > 0).sort((a, b) => a.file.localeCompare(b.file));
  // Each file's own run would only be warned about a gate; the whole sweep is what loads the machine.
  const gate = spawnSync(process.execPath, [join(root, "scripts/beside-gate.mjs"), "late-step", ...files.map(({ file }) => file)], { stdio: "inherit" });
  if (gate.status) process.exit(gate.status);
  const scratch = mkdtempSync(join(tmpdir(), "late-step-"));
  let failed = 0, unheld = 0;
  const next = async () => {
    for (let entry; (entry = files.shift());) {
      const { name, file, limits } = entry;
      const log = join(scratch, file.replaceAll("/", "_"));
      appendFileSync(log, "");
      const { TMUX, TMUX_PANE, ...env } = process.env;
      const { code, output } = await new Promise((done) => execFile(join(root, "scripts/run-capped.sh"),
        ["4G", "npx", "vitest", "run", file.slice(`packages/${name}/`.length)],
        { cwd: join(root, "packages", name), timeout: 600_000, maxBuffer: 1 << 28, env: { ...env, VITEST_MAX_WORKERS: "1",
          OPENRIG_LATE_STEP: limits.join(","), OPENRIG_LATE_STEP_LOG: log, NODE_OPTIONS: `--import ${import.meta.url}` } },
        (error, stdout, stderr) => done({ code: error ? error.code ?? 1 : 0, output: stdout + stderr })));
      const held = readFileSync(log, "utf8").split("\n").length - 1;
      if (code) failed++;
      else if (!held) unheld++;
      console.log(`${code ? "FAIL" : held ? "ok  " : "none"} ${file} (${limits.join(", ")} ms, ${held} held)`);
      if (code) console.log(output.split("\n").filter((line) => /^\s+×|NOT STARTED|MEMORY CAP/.test(line)).join("\n") || output.slice(-600));
    }
  };
  try { await Promise.all([next(), next(), next()]); }
  finally { rmSync(scratch, { recursive: true, force: true }); }
  return { failed, unheld };
}

const limits = process.env.OPENRIG_LATE_STEP;
if (limits) {
  // Preloaded in every Node process of the run; only the Vitest worker is held, and what the tests start runs normally.
  if (/vitest/.test(process.argv[1] ?? "") && typeof process.send === "function") {
    // Only this preload goes: run-capped.sh may have put a heap cap there too.
    process.env.NODE_OPTIONS = (process.env.NODE_OPTIONS ?? "").replace(`--import ${import.meta.url}`, "").trim();
    delete process.env.OPENRIG_LATE_STEP;
    holdAfter(limits.split(",").map(Number), process.env.OPENRIG_LATE_STEP_LOG);
  }
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const known = ["cli", "daemon", "tui"];
  const [first, second = ""] = process.argv.slice(2);
  const packages = known.includes(first) ? [first] : known;
  const { failed, unheld } = await sweep(packages, known.includes(first) ? second : first ?? "");
  console.log((failed ? `${failed} file(s) failed with the late step` : "no file failed with the late step")
    + (unheld ? `; ${unheld} held nothing, so they show nothing` : ""));
  process.exitCode = failed ? 1 : 0;
}
