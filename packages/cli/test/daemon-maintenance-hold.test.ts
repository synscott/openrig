// `rig daemon stop --maintenance` keeps the daemon down until whoever stopped it starts it: no command of a seat brings it
// back by itself. Real start, stop and status code over an in-memory home; only the process and the network are stand-ins.
import { EventEmitter } from "node:events";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { daemonCommand } from "../src/commands/daemon.js";
import { startCommand } from "../src/commands/start.js";
import { upCommand } from "../src/commands/up.js";
import { STATE_FILE, getDaemonStatus, statusGuardMessage, type LifecycleDeps } from "../src/daemon-lifecycle.js";

vi.mock("../src/system-preflight.js", () => ({ SystemPreflight: class { run = async () => ({ ready: true, checks: [] }); }, quietPreflightExec: async () => "" }));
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
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); process.exitCode = undefined; });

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

it("a stop for maintenance that couldn't stop the daemon leaves no hold", async () => {
  deps.processLiveness = () => "unknown";
  expect(await rig(["daemon", "stop", "--maintenance"])).toMatch(/no signal sent.*No maintenance hold is left/s);
  delete deps.processLiveness;
  running = false; // it goes down later, for another reason
  await rig(["up", "some-rig"], { seat: SEAT });
  expect(deps.spawn).toHaveBeenCalledOnce();
});

it("a repeated stop for maintenance that fails keeps the first one's hold", async () => {
  await rig(["daemon", "stop", "--maintenance"], { seat: "operator-agent@kernel" });
  vi.mocked(deps.fetch).mockRejectedValueOnce(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }));
  expect(await rig(["daemon", "stop", "--maintenance"], { seat: SEAT })).toMatch(/cannot stop safely.*The maintenance hold stays/s);
  expect(await rig(["up", "some-rig"], { seat: SEAT })).toContain("by operator-agent@kernel");
  expect(deps.spawn).not.toHaveBeenCalled();
});

it("an ordinary stop ends a hold that a daemon started without ending", async () => {
  await rig(["daemon", "stop", "--maintenance"]);
  running = true; // an older build started it
  deps.writeFile(STATE_FILE, JSON.stringify({ pid: PID, port: 7433, host: "127.0.0.1", db: "fixture.sqlite", startedAt: "2026-01-01T00:00:00Z" }));
  await rig(["daemon", "stop"]);
  await rig(["up", "some-rig"], { seat: SEAT });
  expect(deps.spawn).toHaveBeenCalledOnce();
});
