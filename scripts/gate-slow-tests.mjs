#!/usr/bin/env node
// Fork only. Runs a command, passes its output on, and ends with the Vitest tests that took longer than 20 s.
//   node scripts/gate-slow-tests.mjs npm run gate
// packages/daemon/vitest.config.ts lets a test run for 60 s, so that a machine that is slow for a few minutes doesn't
// turn the gate red. This list keeps such tests visible. It is a note: the exit code is the command's own. A test that
// keeps showing up on a quiet machine needs a look.
import { spawn } from "node:child_process";
import { constants } from "node:os";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const LIMIT_MS = 20_000;
// The project name comes as |parallel|, or in colour as " parallel ".
const FILE = /^ [✓❯×] (?:\|[^|]+\| | \S+  )?(\S+\.test\.\w+) \(/;
const TEST = /^ {2,}[✓×] (.+?) (\d+)ms(?: \(.*\))?$/;

/** Reads the default reporter's lines: each file's line, then its slow and failed tests, indented. */
export function slowTestReader(limitMs = LIMIT_MS) {
  const slow = [];
  let file = null;
  let timed = false;
  return {
    line(raw) {
      const line = raw.replace(/\x1b\[[0-9;]*m/g, "");
      const inFile = FILE.exec(line);
      if (inFile) { file = inFile[1]; timed ||= line[1] === "✓"; return; }
      const test = TEST.exec(line);
      if (test && Number(test[2]) > limitMs) slow.push({ file, name: test[1], ms: Number(test[2]) });
    },
    note() {
      // The default reporter prints a line for every file; the one Vitest picks for agents only for failed ones.
      const head = timed ? `gate-slow-tests: ${slow.length} test(s) took longer than ${limitMs / 1000} s (a note, not a failure)`
        : `gate-slow-tests: NO TEST TIMES for files that passed, so slow tests can be missing here${slow.length ? "; seen:" : ""} (a note, not a failure)`;
      return [head, ...slow.sort((a, b) => b.ms - a.ms).map((t) => `  ${(t.ms / 1000).toFixed(1)} s  ${t.file} > ${t.name}`)].join("\n");
    },
  };
}

function main([command, ...args]) {
  if (!command) {
    console.error("usage: node scripts/gate-slow-tests.mjs <command> [args...]");
    process.exit(2);
  }
  // The gate counts other node processes by name (gate-lane.mjs); this one is its own.
  process.title = "gate-slow-tests";
  const reader = slowTestReader();
  const child = spawn(command, args, { stdio: ["inherit", "pipe", "inherit"] });
  // Ctrl-C and a hang-up reach the command too; a TERM may reach only this process.
  for (const signal of ["SIGINT", "SIGHUP"]) process.on(signal, () => {});
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  child.stdout.pipe(process.stdout, { end: false });
  createInterface({ input: child.stdout }).on("line", (line) => reader.line(line));
  child.on("error", (error) => { console.error(`gate-slow-tests: ${error.message}`); process.exit(127); });
  child.on("exit", (code, signal) => {
    const end = () => {
      process.stdout.write(`${reader.note()}\n`, () => process.exit(code ?? 128 + constants.signals[signal]));
    };
    // Something a test left behind can hold the output open. So wait only while output still arrives, and never long.
    const late = setTimeout(end, 2_000);
    const latest = Date.now() + 30_000;
    child.stdout.on("data", () => { if (Date.now() < latest) late.refresh(); });
    child.on("close", () => { clearTimeout(late); end(); });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main(process.argv.slice(2));
