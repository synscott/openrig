import { expect, it } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { startTranscriptRotation, stopTranscriptRotation } from "../src/domain/transcript-rotation.js";
import { tmuxFixtureName } from "../../../test/tmux-fixture-sweep.js";

let nativeAvailable = process.platform !== "win32";
try { execFileSync("tmux", ["-V"], { timeout: 2000, stdio: "ignore" }); } catch { nativeAvailable = false; }

it.skipIf(!nativeAvailable)("preserves the exact native trailing buffer and recovers idle panes on output", async () => {
  const root = mkdtempSync(join(tmpdir(), "capture-native-"));
  const socket = tmuxFixtureName(`cap-${randomUUID().slice(0, 6)}`);
  const exec = promisify(execFile);
  const run = async (...args: string[]) => (await exec("tmux", ["-L", socket, "-f", "/dev/null", ...args], { timeout: 5000 })).stdout;
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  let captures = 0;
  const adapter = new TmuxAdapter(async () => { throw new Error("expected argv transport"); }, undefined, async (argv) => {
    if (argv[1] === "capture-pane") captures += 1;
    return run(...argv.slice(1));
  });
  const file = join(root, "seat.log");
  try {
    await run("new-session", "-d", "-s", "seat", "-x", "100", "-y", "30", "cat");
    await run("send-keys", "-t", "seat", "-l", "seed αβ"); await run("send-keys", "-t", "seat", "Enter");
    await wait(100);
    startTranscriptRotation(adapter, "seat", file, { lines: 1000, pollIntervalMs: 200 });
    await wait(2400);
    // A fixed 200ms poll would read at least 12 times during this idle window.
    expect(captures).toBeLessThan(10);
    await run("send-keys", "-t", "seat", "-l", "new output γδ"); await run("send-keys", "-t", "seat", "Enter");
    const deadline = Date.now() + 9000;
    // The line lands twice: the tty echoes it as typed, then cat prints it after Enter. Wait for
    // both, or a capture taken between them leaves the transcript one line behind the pane.
    const landed = () => readFileSync(file, "utf8").split("new output γδ").length - 1 >= 2;
    while (Date.now() < deadline && !landed()) await wait(50);
    const expected = await run("capture-pane", "-p", "-t", "seat", "-S", "-1000");
    expect(readFileSync(file, "utf8")).toBe(expected);
    expect(expected).toContain("new output γδ");
  } finally {
    stopTranscriptRotation("seat");
    await run("kill-server").catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

it.skipIf(!nativeAvailable)("retains active native output before a normal stop despite capture latency", async () => {
  const root = mkdtempSync(join(tmpdir(), "capture-cadence-native-"));
  const socket = tmuxFixtureName(`cad-${randomUUID().slice(0, 6)}`);
  const exec = promisify(execFile);
  const run = async (...args: string[]) => (await exec("tmux", ["-L", socket, "-f", "/dev/null", ...args], { timeout: 5000 })).stdout;
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  // Every rotation tick reads its options before it decides to capture, so those reads count ticks. Bounds in ticks hold on
  // a loaded host, where the tmux calls a fixed wait has to cover can take longer than the wait.
  let ticks = 0;
  let lastCaptureTick = 0;
  const adapter = new TmuxAdapter(async () => { throw new Error("expected argv transport"); }, undefined, async (argv) => {
    if (argv[1] === "capture-pane") lastCaptureTick = ticks;
    const result = await run(...argv.slice(1));
    // Exercise a nonzero capture duration, retaining the actual tmux bytes.
    if (argv[1] === "capture-pane") await wait(100);
    return result;
  });
  const file = join(root, "seat.log");
  // One deadline for every wait below: a rotation that stops ticking fails here, inside the test's limit, so the cleanup
  // still runs. A wait that outlived the limit would leave the tmux server and the directory behind.
  const giveUpAt = performance.now() + 20_000;
  const until = async (what: string, met: () => boolean) => {
    while (!met()) {
      if (performance.now() >= giveUpAt) throw new Error(`gave up waiting for ${what} (${ticks} ticks, last capture at ${lastCaptureTick})`);
      await wait(20);
    }
  };
  try {
    await run("new-session", "-d", "-s", "seat", "-x", "100", "-y", "30", "cat");
    startTranscriptRotation(adapter, "seat", file, { lines: 1000, pollIntervalMs: 2000 }, () => { ticks += 1; return { lines: 1000, pollIntervalMs: 2000 }; });
    const holds = (text: string) => existsSync(file) && readFileSync(file, "utf8").includes(text);
    await run("send-keys", "-t", "seat", "-l", "first activity"); await run("send-keys", "-t", "seat", "Enter");
    await until("the first activity", () => holds("first activity"));
    // Let the tick between two captures pass, so the final output lands just before the next capture is due.
    const between = lastCaptureTick + 1;
    await until("the tick after a capture", () => ticks >= between);
    await run("send-keys", "-t", "seat", "-l", "final active output αβ"); await run("send-keys", "-t", "seat", "Enter");
    // An active seat is captured every second tick (2 s poll, 1 s timer step). Typing that outlasted the due tick waits
    // for the one after it. One tick more without the output means the capture slipped: stop there, as a stop would.
    const dueTick = Math.max(lastCaptureTick, ticks >= lastCaptureTick + 2 ? ticks : 0) + 2;
    await until("the final output or its overdue tick", () => holds("final active output αβ") || ticks > dueTick);
    stopTranscriptRotation("seat");
    expect(readFileSync(file, "utf8")).toContain("final active output αβ");
  } finally {
    stopTranscriptRotation("seat");
    await run("kill-server").catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
}, 40_000);


it.skipIf(!nativeAvailable)("keeps real idle transcript health fresh across a variable 4.2s capture", async () => {
  const root = mkdtempSync(join(tmpdir(), "capture-fresh-native-"));
  const socket = tmuxFixtureName(`fr-${randomUUID().slice(0, 6)}`);
  const exec = promisify(execFile);
  const run = async (...args: string[]) => (await exec("tmux", ["-L", socket, "-f", "/dev/null", ...args], { timeout: 5000 })).stdout;
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  let captures = 0;
  let slowCompleted = false;
  const adapter = new TmuxAdapter(async () => { throw new Error("expected argv transport"); }, undefined, async (argv) => {
    const result = await run(...argv.slice(1));
    if (argv[1] === "capture-pane" && ++captures === 5) {
      await wait(4200);
      slowCompleted = true;
    }
    return result;
  });
  const store = new TranscriptStore({ transcriptsRoot: root });
  const file = store.getTranscriptPath("rig", "seat");
  try {
    await run("new-session", "-d", "-s", "seat", "-x", "100", "-y", "30", "cat");
    await run("send-keys", "-t", "seat", "-l", "idle seed αβ"); await run("send-keys", "-t", "seat", "Enter");
    await wait(100);
    startTranscriptRotation(adapter, "seat", file, { lines: 1000, pollIntervalMs: 2000 }, () => ({ lines: 1000, pollIntervalMs: 2000 }));
    // The first capture runs two real tmux execs and a write before the transcript exists (until then health reads
    // capture_missing). Wait for that condition, not a fixed time: a loaded runner can take well over 200 ms.
    const firstBy = Date.now() + 10_000;
    let first = store.getIngestHealth("rig", "seat");
    while (first.reason !== "capture_fresh" && Date.now() < firstBy) {
      await wait(50);
      first = store.getIngestHealth("rig", "seat");
    }
    expect(first, "the first capture landed within 10 s").toMatchObject({ state: "live", reason: "capture_fresh" });
    const until = Date.now() + 25_000;
    let lastWrite = 0;
    while (Date.now() < until) {
      // Once the ticks stop, skipped ticks keep ingest live while the capture time stays the last capture.
      expect(store.getIngestHealth("rig", "seat").state).toBe("live");
      // A line every 3s keeps the seat capturing, so the slow fifth capture happens.
      if (!slowCompleted && Date.now() - lastWrite > 3000) {
        lastWrite = Date.now();
        await run("send-keys", "-t", "seat", "-l", "tick"); await run("send-keys", "-t", "seat", "Enter");
      }
      await wait(100);
    }
    expect(slowCompleted).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(await run("capture-pane", "-p", "-t", "seat", "-S", "-1000"));
  } finally {
    stopTranscriptRotation("seat");
    await run("kill-server").catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
}, 45_000);
