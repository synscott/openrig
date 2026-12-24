// `rig daemon stop --maintenance` keeps the daemon down until whoever stopped it starts it: no command of a seat brings it
// back by itself. Real start, stop and status code over an in-memory home; only the process and the network are stand-ins.
import { EventEmitter } from "node:events";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { daemonCommand } from "../src/commands/daemon.js";
import { placeHold, readHold } from "../src/daemon-hold.js";
import { startCommand } from "../src/commands/start.js";
import { upCommand } from "../src/commands/up.js";
import { STATE_FILE, getDaemonStatus, startDaemon, statusGuardMessage, stopDaemonForMaintenance, type LifecycleDeps } from "../src/daemon-lifecycle.js";

const preflight = vi.hoisted(() => ({ during: async () => {} }));
vi.mock("../src/system-preflight.js", () => ({ SystemPreflight: class { run = async () => { await preflight.during(); return { ready: true, checks: [] }; }; }, quietPreflightExec: async () => "" }));
vi.mock("../src/person-registration-offer.js", () => ({ personRegistrationOffer: async () => [] }));

const SEAT = "dev-build@workshop";
const PID = 4321;
let deps: LifecycleDeps;
let running: boolean;
let output: string[];

beforeEach(() => {
  for (const name of ["OPENRIG_URL", "RIGGED_URL", "OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME"]) vi.stubEnv(name, undefined);
  output = [];
  for (const method of ["log", "error", "warn"] as const) vi.spyOn(console, method).mockImplementation((...args) => { output.push(args.join(" ")); });
  running = true;
  const files = new Map([[STATE_FILE, JSON.stringify({ pid: PID, port: 7433, host: "127.0.0.1", db: "fixture.sqlite", startedAt: "2026-01-01T00:00:00Z" })]]);
  deps = {
    acquireStartLock: () => ({ recordChild: vi.fn(), release: vi.fn() }),
    spawn: vi.fn(() => {
      running = true;
      return Object.assign(new EventEmitter(), { pid: PID, exitCode: null, signalCode: null, unref: vi.fn() }) as never;
    }),
    fetch: vi.fn(async () => {
      if (!running) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      return { ok: true, json: async () => ({ pid: PID, bind: { mode: "explicit", hosts: ["127.0.0.1"], tailscaleDetected: false } }) };
    }),
    isPortOccupied: async () => running,
    kill: vi.fn(() => {
      running = false;
      const now = new Date().toISOString();
      files.set(path.join(path.dirname(STATE_FILE), "daemon-shutdown.json"), JSON.stringify({
        schema: "openrig.daemon-shutdown/v1", pid: PID, startedAt: now, completedAt: now, outcome: "clean", phase: "complete", failures: [],
      }));
      return true;
    }),
    readFile: (file) => files.get(file) ?? null,
    writeFile: (file, content) => { files.set(file, content); },
    removeFile: (file) => { files.delete(file); },
    exists: (file) => files.has(file),
    pathKind: (file) => files.has(file) ? "file" : "missing",
    mkdirp: vi.fn(),
    openForAppend: () => 3,
    isProcessAlive: () => running,
    sleep: async () => {},
  };
});
afterEach(() => { preflight.during = async () => {}; vi.restoreAllMocks(); vi.unstubAllEnvs(); process.exitCode = undefined; });

/** Runs one command as a seat, or outside any with `seat: undefined`, and gives what it printed. */
async function rig(args: string[], { seat }: { seat?: string } = {}): Promise<string> {
  output.length = 0;
  process.exitCode = undefined;
  vi.stubEnv("OPENRIG_SESSION_NAME", seat);
  const [name, ...rest] = args as [string, ...string[]];
  // Reaching the daemon is as far as a command needs to get here.
  const clientFactory = (() => new Proxy({}, { get: () => async () => { throw new Error("stop at the request"); } })) as never;
  const command = name === "daemon" ? daemonCommand(deps) : (name === "up" ? upCommand : startCommand)({ lifecycleDeps: deps, clientFactory, preflightExec: async () => "" });
  await command.exitOverride().parseAsync(rest, { from: "user" }).catch(() => {});
  return output.join("\n");
}

it("after an ordinary stop, a seat's rig up starts the daemon", async () => {
  await rig(["daemon", "stop"]);
  expect(running).toBe(false);
  await rig(["up", "some-rig"], { seat: SEAT });
  expect(deps.spawn).toHaveBeenCalledOnce();
});

it.each([["rig up", ["up", "some-rig"]], ["rig start", ["start", "--all"]], ["rig daemon start", ["daemon", "start"]]])(
  "after a stop for maintenance, a seat's %s starts nothing and says who stopped it", async (_name, args) => {
    await rig(["daemon", "stop", "--maintenance"], { seat: "operator-agent@kernel" });
    expect(running).toBe(false);
    const said = await rig(args, { seat: SEAT });
    expect(deps.spawn).not.toHaveBeenCalled();
    expect(process.exitCode).toBeGreaterThan(0);
    expect(said).toMatch(/stopped for maintenance since .*by operator-agent@kernel/);
  });

it("while it's held, no command's error tells a seat to start the daemon", async () => {
  await rig(["daemon", "stop", "--maintenance"]);
  const { fact, action } = statusGuardMessage(await getDaemonStatus(deps));
  expect(fact).toContain("stopped for maintenance");
  expect(action).toContain("don't start it yourself");
  expect(action).not.toContain("rig up");
  expect(await rig(["daemon", "status"])).toContain("stopped for maintenance");
});

it.each([
  ["rig daemon start outside a seat", ["daemon", "start"], undefined],
  ["a seat's rig daemon start --end-maintenance", ["daemon", "start", "--end-maintenance"], SEAT],
])("%s ends the hold", async (_name, args, seat) => {
  await rig(["daemon", "stop", "--maintenance"]);
  await rig(args, { seat });
  expect(deps.spawn).toHaveBeenCalledOnce();
  await rig(["daemon", "stop"]);
  await rig(["up", "some-rig"], { seat: SEAT });
  expect(deps.spawn).toHaveBeenCalledTimes(2);
});

it("a start that fails leaves the hold", async () => {
  await rig(["daemon", "stop", "--maintenance"]);
  vi.mocked(deps.spawn).mockImplementationOnce(() => { throw new Error("no such build"); });
  expect(await rig(["daemon", "start"])).toContain("no such build");
  await rig(["up", "some-rig"], { seat: SEAT });
  expect(deps.spawn).toHaveBeenCalledOnce();
});

it.each([
  ["rig daemon start outside a seat", ["daemon", "start"], undefined],
  ["a seat's rig daemon start --end-maintenance", ["daemon", "start", "--end-maintenance"], SEAT],
])("a stop for maintenance that couldn't stop the daemon leaves its hold, which %s ends while the daemon runs", async (_name, args, seat) => {
  deps.processLiveness = () => "unknown";
  expect(await rig(["daemon", "stop", "--maintenance"])).toMatch(/no signal sent.*The maintenance hold stays.*rig daemon start/s);
  delete deps.processLiveness;
  expect(readHold(deps)).toBeDefined();
  expect(await rig(args, { seat })).toMatch(/already running.*The maintenance hold is ended/s);
  expect(readHold(deps)).toBeUndefined();
  running = false; // it goes down later, for another reason
  await rig(["up", "some-rig"], { seat: SEAT });
  expect(deps.spawn).toHaveBeenCalledOnce();
});

it("a seat's plain rig daemon start beside a running daemon doesn't end the hold a failed stop left", async () => {
  deps.processLiveness = () => "unknown";
  await rig(["daemon", "stop", "--maintenance"]);
  delete deps.processLiveness;
  await rig(["daemon", "start"], { seat: SEAT });
  expect(readHold(deps)).toBeDefined();
});

// daemon.json outlived its daemon: its PID is another process now, and something else listens on its port.
it.each([
  ["another process's PID", { pid: 999 }], ["no PID", { status: "ok" }], ["no health at all", undefined],
])("rig daemon start leaves the hold when what answers on the recorded port gives %s", async (_name, body) => {
  deps.processLiveness = () => "unknown";
  await rig(["daemon", "stop", "--maintenance"]);
  delete deps.processLiveness;
  deps.fetch = vi.fn(async () => (body ? { ok: true, json: async () => body } : { ok: false, status: 404, json: async () => { throw new Error("not JSON"); } }) as never);
  const said = await rig(["daemon", "start"]);
  expect(said).toMatch(/isn't shown to be this home's daemon.*Nothing was started, and the maintenance hold stays/s);
  expect(said).not.toContain("already running");
  expect(process.exitCode).toBeGreaterThan(0);
  expect(readHold(deps)).toBeDefined();
  expect(deps.spawn).not.toHaveBeenCalled();
});

it.each([["a 404", { ok: false, status: 404, json: async () => ({ error: "not found" }) }], ["a health answer without a PID", { ok: true, json: async () => ({ status: "ok" }) }]])(
  "rig daemon start leaves the hold when daemon.json has lost its PID and its port gives %s", async (_name, answer) => {
    deps.processLiveness = () => "unknown";
    await rig(["daemon", "stop", "--maintenance"]);
    deps.writeFile(STATE_FILE, JSON.stringify({ port: 7433, host: "127.0.0.1", db: "fixture.sqlite" }));
    deps.fetch = vi.fn(async () => answer as never);
    expect(await rig(["daemon", "start"])).toMatch(/isn't shown to be this home's daemon.*the maintenance hold stays/s);
    expect(readHold(deps)).toBeDefined();
  });

it("a repeated stop for maintenance that fails keeps the first one's hold", async () => {
  await rig(["daemon", "stop", "--maintenance"], { seat: "operator-agent@kernel" });
  vi.mocked(deps.fetch).mockRejectedValueOnce(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }));
  expect(await rig(["daemon", "stop", "--maintenance"], { seat: SEAT })).toMatch(/cannot stop safely.*The maintenance hold stays/s);
  expect(await rig(["up", "some-rig"], { seat: SEAT })).toContain("by operator-agent@kernel");
  expect(deps.spawn).not.toHaveBeenCalled();
});

it("an ordinary stop leaves a hold that a daemon started without ending, and says what ends it", async () => {
  await rig(["daemon", "stop", "--maintenance"]);
  running = true; // an older build started it
  deps.writeFile(STATE_FILE, JSON.stringify({ pid: PID, port: 7433, host: "127.0.0.1", db: "fixture.sqlite", startedAt: "2026-01-01T00:00:00Z" }));
  expect(await rig(["daemon", "stop"])).toMatch(/Daemon stopped.*stopped for maintenance since.*rig daemon start/s);
  await rig(["up", "some-rig"], { seat: SEAT });
  expect(deps.spawn).not.toHaveBeenCalled();
  await rig(["daemon", "start"]);
  expect(deps.spawn).toHaveBeenCalledOnce();
  expect(readHold(deps)).toBeUndefined();
});

const HOLD_FILE = path.join(path.dirname(STATE_FILE), "daemon-hold.json");
/** One owner at a time, as the launch lock's file gives. */
function realLock(): void {
  let owned = false;
  deps.acquireStartLock = () => {
    if (owned) throw new Error("Daemon startup is already reserved");
    owned = true;
    return { recordChild: vi.fn(), release: () => { owned = false; } };
  };
}

it.each([["an automatic start", false], ["a person's start", true]])("%s that began before a stop for maintenance starts nothing after it", async (_name, endsHold) => {
  realLock();
  await rig(["daemon", "stop"]);
  // The start has read that nothing is held and doesn't own the launch lock yet.
  const starting = startDaemon({ endsHold }, deps).then(() => "started", (error: Error) => error.message);
  expect(await stopDaemonForMaintenance(deps, SEAT)).toBe("no-target");
  expect(await starting).toMatch(/stopped for maintenance since .*It wasn't started/);
  expect(deps.spawn).not.toHaveBeenCalled();
  expect((await getDaemonStatus(deps)).hold).toMatchObject({ by: SEAT });
});

it("a stop for maintenance waits for a start under way, then stops that daemon and keeps its hold", async () => {
  realLock();
  await rig(["daemon", "stop"]);
  const answer = vi.mocked(deps.fetch).getMockImplementation()!;
  let ready = false;
  vi.mocked(deps.fetch).mockImplementation(async (...args) => {
    if (running && !ready) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    return answer(...args);
  });
  const starting = startDaemon({}, deps);
  await vi.waitFor(() => expect(deps.spawn).toHaveBeenCalledOnce());
  const stopping = stopDaemonForMaintenance(deps, SEAT);
  ready = true;
  await starting;
  expect(await stopping).toBe("stopped");
  expect(running).toBe(false);
  await rig(["up", "some-rig"], { seat: SEAT });
  expect(deps.spawn).toHaveBeenCalledOnce();
});

it("an ordinary stop leaves a hold that was placed while it ran", async () => {
  const kill = vi.mocked(deps.kill).getMockImplementation()!;
  vi.mocked(deps.kill).mockImplementation((...args) => {
    deps.writeFile(HOLD_FILE, JSON.stringify({ schema: "openrig.daemon-hold/v1", since: "2026-01-02T00:00:00Z" }));
    return kill(...args);
  });
  await rig(["daemon", "stop"]);
  expect(running).toBe(false);
  await rig(["up", "some-rig"], { seat: SEAT });
  expect(deps.spawn).not.toHaveBeenCalled();
});

it.each([["cut off", '{"schema":"openrig.daemon-hold/v1","sin'], ["empty", ""], ["not a hold", "null"]])(
  "a hold file that is %s still holds, until a person starts the daemon", async (_name, content) => {
    await rig(["daemon", "stop"]);
    deps.writeFile(HOLD_FILE, content);
    expect(await rig(["up", "some-rig"], { seat: SEAT })).toContain("can't be read");
    expect(deps.spawn).not.toHaveBeenCalled();
    await rig(["daemon", "start"]);
    expect(deps.spawn).toHaveBeenCalledOnce();
    expect(deps.exists(HOLD_FILE)).toBe(false);
  });

it("a stop for maintenance doesn't call the daemon down while an earlier start's child still runs", async () => {
  await rig(["daemon", "stop"]);
  const launcher = 11, child = 12;
  deps.writeFile(path.join(path.dirname(STATE_FILE), "daemon-start.lock"),
    `${JSON.stringify({ launcherPid: launcher, startedAt: "2026-01-01T00:00:00Z" })}\n${JSON.stringify({ childPid: child })}\n`);
  deps.acquireStartLock = () => { throw new Error("Daemon startup is already reserved"); };
  deps.isProcessAlive = (pid) => pid === child;
  await expect(stopDaemonForMaintenance(deps, SEAT)).rejects.toThrow(/PID 12.*still runs/);
});

it("a stop for maintenance whose daemon is gone but left no record keeps the hold", async () => {
  deps.removeFile(STATE_FILE);
  deps.writesOutputTo = () => true; // the daemon is known by its log
  vi.mocked(deps.kill).mockImplementation(() => { running = false; return true; }); // it leaves no shutdown receipt
  expect(await rig(["daemon", "stop", "--maintenance"])).toMatch(/drain completion unverified.*The maintenance hold stays/s);
  expect(running).toBe(false);
  await rig(["up", "some-rig"], { seat: SEAT });
  expect(deps.spawn).not.toHaveBeenCalled();
});

it("a start that may end a hold doesn't end it for a stop for maintenance that came after", async () => {
  realLock();
  await rig(["daemon", "stop", "--maintenance"], { seat: "operator-agent@kernel" });
  // The person's start has read the first stop's hold and doesn't own the launch lock yet.
  const starting = startDaemon({ endsHold: true }, deps).then(() => "started", (error: Error) => error.message);
  await stopDaemonForMaintenance(deps, SEAT);
  expect(await starting).toMatch(/by operator-agent@kernel.*It wasn't started/);
  expect(deps.spawn).not.toHaveBeenCalled();
  expect((await getDaemonStatus(deps)).hold).toMatchObject({ by: "operator-agent@kernel" });
});

it("a person's rig daemon start leaves a hold placed while it still checked the machine", async () => {
  realLock();
  await rig(["daemon", "stop"]);
  preflight.during = async () => { await stopDaemonForMaintenance(deps, SEAT); };
  expect(await rig(["daemon", "start"])).toMatch(/stopped for maintenance since .*It wasn't started/);
  expect(deps.spawn).not.toHaveBeenCalled();
  expect(readHold(deps)).toMatchObject({ by: SEAT });
});

it("a stop for maintenance whose hold a start ended meanwhile doesn't say the daemon is held", async () => {
  const kill = vi.mocked(deps.kill).getMockImplementation()!;
  vi.mocked(deps.kill).mockImplementation((...signal) => { deps.removeFile(HOLD_FILE); return kill(...signal); });
  const said = await rig(["daemon", "stop", "--maintenance"]);
  expect(said).toContain("a start ended the maintenance hold meanwhile");
  expect(said).not.toContain("Held for maintenance");
  expect(process.exitCode).toBe(1);
});

it.each([["starts the daemon", false, "the daemon runs, but the maintenance hold wasn't ended"], ["finds it running", true, "The maintenance hold stays"]])(
  "a start that %s says so when the hold can't be removed", async (_name, beside, words) => {
    if (beside) placeHold(deps, SEAT); else await rig(["daemon", "stop", "--maintenance"]);
    const remove = deps.removeFile;
    deps.removeFile = (file) => { if (file !== HOLD_FILE) remove(file); };
    const said = await rig(["daemon", "start"]);
    expect(said).toContain(words);
    expect(said).not.toContain("The maintenance hold is ended");
    expect(running).toBe(true);
  });

it.each([["an ordinary stop", ["daemon", "stop"]], ["a failed stop for maintenance", ["daemon", "stop", "--maintenance"]]])(
  "%s leaves the hold another stop for maintenance has confirmed meanwhile", async (_name, args) => {
    let confirmed = false;
    const kill = vi.mocked(deps.kill).getMockImplementation()!;
    if (args.length === 2) deps.writeFile(HOLD_FILE, JSON.stringify({ schema: "openrig.daemon-hold/v1", since: "2026-01-02T00:00:00Z", by: "other@rig" }));
    vi.mocked(deps.kill).mockImplementation((...signal) => {
      if (!confirmed) { confirmed = true; placeHold(deps, SEAT); }
      if (args.length === 2) return kill(...signal);
      throw new Error("not permitted"); // the daemon stays up
    });
    await rig(args);
    expect(readHold(deps)).toBeDefined();
  });

it("of two stops for maintenance at once, the one that fails leaves the other's hold", async () => {
  realLock();
  const answer = vi.mocked(deps.fetch).getMockImplementation()!;
  let second: Promise<unknown> | undefined;
  // The first has placed its hold and asks the daemon; the second places its own, then the first fails.
  vi.mocked(deps.fetch).mockImplementationOnce(async () => {
    second = stopDaemonForMaintenance(deps, "other@rig");
    throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
  });
  vi.mocked(deps.fetch).mockImplementation(async (...args) => answer(...args));
  await expect(stopDaemonForMaintenance(deps, SEAT)).rejects.toThrow(/The maintenance hold stays/);
  expect(await second).toBe("stopped");
  expect(running).toBe(false);
  await rig(["up", "some-rig"], { seat: SEAT });
  expect(deps.spawn).not.toHaveBeenCalled();
});

it("a stop for maintenance that gives up on a start under way says that the hold it wrote stays", async () => {
  const lockFile = path.join(path.dirname(STATE_FILE), "daemon-start.lock");
  deps.writeFile(lockFile, `${JSON.stringify({ launcherPid: 11, startedAt: "2026-01-01T00:00:00Z" })}\n${JSON.stringify({ childPid: 12 })}\n`);
  deps.acquireStartLock = () => { throw new Error("Daemon startup is already reserved"); };
  deps.isProcessAlive = (pid) => pid === 12;
  // The earlier start is finished right after the hold is written, and another start takes the lock.
  const { writeFile } = deps;
  deps.writeFile = (file, content) => { writeFile(file, content); if (file === HOLD_FILE) deps.removeFile(lockFile); };
  vi.useFakeTimers();
  try {
    const failed = stopDaemonForMaintenance(deps, SEAT).then(() => "stopped", (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await failed).toMatch(/nothing was stopped\. The maintenance hold is placed and stays/);
  } finally {
    vi.useRealTimers();
  }
  expect(readHold(deps)).toBeDefined();
});
