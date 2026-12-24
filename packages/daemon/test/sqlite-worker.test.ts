import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { startSqliteWorker, type SqliteWorkerSpec } from "../src/db/sqlite-worker.js";

// #3895: the lifecycle the checkpoint and heartbeat workers share. Here, a stop that comes while the worker is still
// starting: a "ready" that comes later must not make the worker active. And no worker is ever terminated: terminate() while
// the thread is inside better-sqlite3 aborts the whole daemon.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fileDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-worker-"));
  const file = path.join(dir, "openrig.sqlite");
  const db = createDb(file);
  cleanups.push(() => { if (db.open) db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { db, file };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A stand-in that says ready only after `readyAfterMs`, as a worker opening the file on a stalled disk would. */
function slowStarter(readyAfterMs: number, spawned: Worker[]) {
  return (_source: URL, options: ConstructorParameters<typeof Worker>[1]) => {
    const worker = new Worker(
      `const { parentPort } = require("node:worker_threads");
       const timer = setTimeout(() => parentPort.postMessage({ type: "ready" }), ${readyAfterMs});
       parentPort.on("message", (m) => { if (m === "stop") { clearTimeout(timer); parentPort.postMessage({ type: "stopped" }); parentPort.close(); } });`,
      { ...options, eval: true },
    );
    spawned.push(worker);
    return worker;
  };
}

function spec(file: string, over: Partial<SqliteWorkerSpec>): SqliteWorkerSpec {
  return {
    file, source: new URL("data:text/javascript,"), workerData: {}, watchMs: 20,
    onStartFailed: vi.fn(), onLost: vi.fn(), onReady: vi.fn(), onStopped: vi.fn(),
    ...over,
  };
}

describe("startSqliteWorker: stop() while the worker is still starting", () => {
  it("asks the worker to stop instead of waiting for readiness, and a late ready is ignored", async () => {
    const { db, file } = fileDb();
    const spawned: Worker[] = [];
    const s = spec(file, { spawn: slowStarter(1_500, spawned), stopTimeoutMs: 2000 });
    const worker = startSqliteWorker(db, s)!;
    const exited = new Promise<void>((resolve) => spawned[0]!.once("exit", () => resolve()));
    await sleep(30);
    const t0 = Date.now();
    await worker.stop();
    // Well under the 1.5 s the worker would take to be ready, and the thread has ended by the time stop() returns.
    expect(Date.now() - t0).toBeLessThan(1_000);
    await expect(Promise.race([exited.then(() => "exited"), sleep(0).then(() => "running")])).resolves.toBe("exited");
    expect(await worker.ready).toBe(false);
    await sleep(1_600);
    expect(worker.active).toBe(false);
    expect(s.onReady).not.toHaveBeenCalled();
    expect(s.onStartFailed).not.toHaveBeenCalled();
    expect(s.onLost).not.toHaveBeenCalled();
    expect(s.onStopped).toHaveBeenCalledTimes(1);
  });

  it("a ready worker keeps the stop handshake: asked to stop, it answers stopped", async () => {
    const { db, file } = fileDb();
    const spawned: Worker[] = [];
    const s = spec(file, { spawn: slowStarter(0, spawned), stopTimeoutMs: 2000 });
    const worker = startSqliteWorker(db, s)!;
    expect(await worker.ready).toBe(true);
    expect(worker.active).toBe(true);
    expect(s.onReady).toHaveBeenCalledTimes(1);
    const posted = vi.spyOn(spawned[0]!, "postMessage");
    await worker.stop();
    expect(posted).toHaveBeenCalledWith("stop");
    expect(worker.active).toBe(false);
    expect(s.onStopped).toHaveBeenCalledTimes(1);
    expect(s.onLost).not.toHaveBeenCalled();
  });
  it("a ready that was already on its way when stop() began does not make the worker active", async () => {
    const { db, file } = fileDb();
    // The stand-in posts ready as soon as it runs; stop() is called before that message can be handled.
    const ready = (_source: URL, options: ConstructorParameters<typeof Worker>[1]) => new Worker(
      `const { parentPort } = require("node:worker_threads"); parentPort.postMessage({ type: "ready" }); parentPort.on("message", () => parentPort.close());`,
      { ...options, eval: true },
    );
    const s = spec(file, { spawn: ready, stopTimeoutMs: 2000 });
    const worker = startSqliteWorker(db, s)!;
    // Let the thread start and post ready, without letting the main thread handle that message.
    const until = Date.now() + 300;
    while (Date.now() < until) { /* busy wait: no event-loop turn */ }
    await worker.stop();
    await sleep(50);
    expect(await worker.ready).toBe(false);
    expect(worker.active).toBe(false);
    expect(s.onReady).not.toHaveBeenCalled();
  });
});

describe("startSqliteWorker: an onReady hook that throws", () => {
  it("is a failed start: onStartFailed once, ready settles false, the thread ends, nothing escapes", async () => {
    const { db, file } = fileDb();
    const spawned: Worker[] = [];
    const s = spec(file, { spawn: slowStarter(0, spawned), onReady: vi.fn(() => { throw new Error("main connection gone"); }) });
    const worker = startSqliteWorker(db, s)!;
    const exited = new Promise<void>((resolve) => spawned[0]!.once("exit", () => resolve()));
    expect(await worker.ready).toBe(false);
    expect(s.onReady).toHaveBeenCalledTimes(1);
    expect(s.onStartFailed).toHaveBeenCalledTimes(1);
    expect(vi.mocked(s.onStartFailed).mock.calls[0]![0]).toMatch(/main connection gone/);
    expect(worker.active).toBe(false);
    await exited;
    await worker.stop();
    expect(s.onLost).not.toHaveBeenCalled();
  });
});

describe("startSqliteWorker: stop() after a failed start", () => {
  it("waits for the failed start's cleanup no longer than the stop timeout, and the cleanup still settles ready", async () => {
    const { db, file } = fileDb();
    const spawned: Worker[] = [];
    // The stand-in fails its start at once and then takes ~800 ms to end, as a thread inside a synchronous SQLite call
    // on a stalled disk would. That is inside the 1000 ms failed-start bound, far beyond a 50 ms stop timeout.
    const failing = (_source: URL, options: ConstructorParameters<typeof Worker>[1]) => {
      const worker = new Worker(
        `const { parentPort } = require("node:worker_threads"); parentPort.postMessage({ type: "failed", message: "disk" }); setTimeout(() => {}, 800);`,
        { ...options, eval: true },
      );
      spawned.push(worker);
      return worker;
    };
    const s = spec(file, { spawn: failing, stopTimeoutMs: 50 });
    const worker = startSqliteWorker(db, s)!;
    await vi.waitFor(() => expect(s.onStartFailed).toHaveBeenCalledTimes(1));
    const posted = vi.spyOn(spawned[0]!, "postMessage");
    const t0 = Date.now();
    await worker.stop();
    // The failed-start branch: bounded by the 50 ms stop timeout, not the ~800 ms the thread takes.
    expect(Date.now() - t0).toBeLessThan(700);
    // Neither the ready nor the starting branch: the failed start has already asked it to stop.
    expect(posted).not.toHaveBeenCalled();
    expect(s.onStopped).toHaveBeenCalledTimes(1);
    expect(s.onReady).not.toHaveBeenCalled();
    expect(s.onLost).not.toHaveBeenCalled();
    // The original cleanup goes on after stop() returns and still settles ready false.
    expect(await worker.ready).toBe(false);
  });
});

describe("startSqliteWorker: a worker busy inside better-sqlite3", () => {
  /** Blocks its thread for `busyMs`, as a native call does, before it says ready (`when: "starting"`) or after. */
  function busyWorker(when: "starting" | "ready", busyMs: number, seen: { terminated: number; stoppedItself: boolean }) {
    return (_source: URL, options: ConstructorParameters<typeof Worker>[1]) => {
      const busy = `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${busyMs});`;
      const ready = `parentPort.postMessage({ type: "ready" });`;
      const worker = new Worker(
        `const { parentPort } = require("node:worker_threads");
         parentPort.on("message", (m) => { if (m === "stop") { parentPort.postMessage({ type: "stopped" }); parentPort.close(); } });
         ${when === "starting" ? busy + ready : ready + busy}`,
        { ...options, eval: true },
      );
      const terminate = worker.terminate.bind(worker);
      vi.spyOn(worker, "terminate").mockImplementation(() => { seen.terminated += 1; return terminate(); });
      worker.on("message", (m: { type: string }) => { if (m.type === "stopped") seen.stoppedItself = true; });
      return worker;
    };
  }

  it.each([
    ["stop() while it starts", "starting", {}, true],
    ["a start that times out", "starting", { startTimeoutMs: 50 }, false],
    ["stop() while it works, past the stop timeout", "ready", { stopTimeoutMs: 50 }, true],
    ["stop() while it starts, past the stop timeout", "starting", { stopTimeoutMs: 50 }, true],
  ] as const)("%s: it is never terminated, and stops itself when the call returns", async (_case, when, timeouts, stops) => {
    const { db, file } = fileDb();
    const seen = { terminated: 0, stoppedItself: false };
    const s = spec(file, { spawn: busyWorker(when, 600, seen), ...timeouts });
    const worker = startSqliteWorker(db, s)!;
    if (when === "ready") expect(await worker.ready).toBe(true);
    if (stops) await worker.stop();
    else await vi.waitFor(() => expect(s.onStartFailed).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(seen.stoppedItself).toBe(true), { timeout: 10_000 });
    expect(seen.terminated).toBe(0);
    expect(worker.active).toBe(false);
    expect(s.onReady).toHaveBeenCalledTimes(when === "ready" ? 1 : 0);
    expect(s.onLost).not.toHaveBeenCalled();
  });
});
