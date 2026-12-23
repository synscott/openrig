// A daemon that stops while a seat is starting leaves the seat's startup "pending". The next daemon's own start is the
// only thing that can notice, so these run the real startup on the database the stopped one left behind.
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDaemon } from "../src/startup.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { EventBus } from "../src/domain/event-bus.js";
import { getNodeInventory, seatNeedsAttention } from "../src/domain/node-inventory.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { closeComposedDaemon } from "./helpers/close-composed-daemon.js";

type Daemon = Awaited<ReturnType<typeof createDaemon>>;

const GONE = "gone@left";
const roots: string[] = [];
let daemon: Daemon | undefined;

afterEach(async () => {
  if (daemon) await closeComposedDaemon(daemon);
  daemon = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** The database of a daemon that is about to stop, and the ways its seats can be when it does. */
function stoppingDaemon() {
  const root = mkdtempSync(join(tmpdir(), "startup-left-pending-"));
  roots.push(root);
  const path = join(root, "db.sqlite");
  const db = createDb(path);
  migrate(db, ALL_MIGRATIONS);
  const rigs = new RigRepository(db), sessions = new SessionRegistry(db), events = new EventBus(db);
  const rig = rigs.createRig("left");
  let panes = 0;

  /** What the launcher records once a seat's terminal runs, before its startup begins. */
  const launch = (member: string) => {
    const node = rigs.getRig(rig.id)!.nodes.find((n) => n.logicalId === member)
      ?? rigs.addNode(rig.id, member, { runtime: "claude-code", cwd: root });
    const name = `${member}@left`;
    const session = sessions.registerSession(node.id, name);
    sessions.updateStatus(session.id, "running");
    const binding = sessions.updateBinding(node.id, { tmuxSession: name, tmuxPane: `%${++panes}` });
    events.emit({ type: "node.launched", rigId: rig.id, nodeId: node.id, logicalId: member, sessionName: name });
    return { nodeId: node.id, sessionId: session.id, name, binding };
  };

  /** Start the seat's harness for real and stop there: the launch never answers, as when the daemon ends under it. */
  const startAndLose = async (seat: ReturnType<typeof launch>) => {
    const launchHarness = vi.fn(() => new Promise<never>(() => {}));
    const adapter = {
      runtime: "claude-code",
      listInstalled: async () => [],
      project: async () => ({ projected: [], skipped: [], failed: [] }),
      deliverStartup: async () => ({ delivered: 0, failed: [] }),
      checkReady: async () => ({ ready: true }),
      launchHarness,
    } as unknown as RuntimeAdapter;
    const orchestrator = new StartupOrchestrator({ db, sessionRegistry: sessions, eventBus: events, tmuxAdapter: new TmuxAdapter(async () => "") });
    void orchestrator.startNode({
      rigId: rig.id, nodeId: seat.nodeId, sessionId: seat.sessionId, sessionName: seat.name,
      binding: { ...seat.binding, cwd: root }, adapter,
      plan: { runtime: "claude-code", cwd: root, entries: [], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] },
      resolvedStartupFiles: [], isRestore: false,
      startupActions: [{ type: "send_text", value: "You are this seat.", phase: "after_ready", appliesOn: ["fresh_start", "restore"], idempotent: true, builtin: "session_identity" }],
    });
    await vi.waitFor(() => expect(launchHarness).toHaveBeenCalled());
  };

  return { path, db, rigId: rig.id, sessions, events, launch, startAndLose };
}

/** The next daemon on that database, with every seat's terminal still there except GONE's. */
async function startNext(path: string) {
  vi.stubEnv("OPENRIG_NO_KERNEL", "1");
  const commands: string[] = [];
  daemon = await createDaemon({
    dbPath: path,
    tmuxExec: async (command) => {
      commands.push(command);
      if (command.includes("has-session") && command.includes(GONE)) throw new Error(`can't find session: ${GONE}`);
      return "";
    },
    cmuxFactory: async () => { throw Object.assign(new Error("no socket"), { code: "ENOENT" }); },
  });
  return { daemon, commands };
}

const failures = (from: Daemon, nodeId: string) => (from.db.prepare(
  "SELECT payload FROM events WHERE node_id = ? AND type = 'node.startup_failed' ORDER BY seq",
).all(nodeId) as Array<{ payload: string }>).map((row) => JSON.parse(row.payload) as Record<string, unknown>);

it("says a seat needs attention when the daemon stopped while it was starting, and never replays or clears that by itself", async () => {
  const before = stoppingDaemon();
  const seat = before.launch("worker");
  await before.startAndLose(seat);
  before.db.close();

  const { daemon: next, commands } = await startNext(before.path);
  const entry = () => getNodeInventory(next.db, before.rigId).find((e) => e.nodeId === seat.nodeId)!;

  expect(entry()).toMatchObject({ sessionStatus: "running", startupStatus: "attention_required", startupContinuable: false });
  expect(seatNeedsAttention(entry(), null)).toBe(true);
  expect(entry().latestError).toContain("daemon stopped before this seat's startup finished");
  expect(entry().startupContinuableReason).toContain("daemon stopped");
  expect(failures(next, seat.nodeId)).toEqual([expect.objectContaining({ sessionId: seat.sessionId, hasPendingWork: true })]);

  // What the agent already got isn't known, so continuing is refused and nothing is typed.
  const typedBefore = commands.length;
  const response = await next.app.request(`/api/seat/continue/${encodeURIComponent(seat.name)}`, { method: "POST" });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "continuation_unavailable" });
  expect(commands.slice(typedBefore).filter((c) => /send-keys|paste-buffer/.test(c))).toEqual([]);

  // A live prompt doesn't show that the startup files arrived, so the usual readiness checks leave it for a person.
  const checkReady = vi.spyOn(next.deps.runtimeAdapters!["claude-code"]!, "checkReady").mockResolvedValue({ ready: true });
  await next.contextMonitor.pollOnce();
  expect(checkReady).toHaveBeenCalled();
  expect(entry().startupStatus).toBe("attention_required");
}, 60_000);

it("leaves every other seat as it was: started, only launched, gone, being stopped, or relaunched after an older start", async () => {
  const before = stoppingDaemon();
  const ready = before.launch("ready");
  await before.startAndLose(ready);
  before.sessions.updateStartupStatus(ready.sessionId, "ready", new Date().toISOString());
  before.events.emit({ type: "node.startup_ready", rigId: before.rigId, nodeId: ready.nodeId });
  // A plain launch opens a terminal and runs no startup, so its status stays pending for good.
  const bare = before.launch("bare");
  const gone = before.launch("gone");
  await before.startAndLose(gone);
  const stopping = before.launch("stopping");
  await before.startAndLose(stopping);
  before.sessions.requestStop(stopping.sessionId, "attempt-1");
  // The older start was lost too, but the session running now is a later plain launch.
  const older = before.launch("again");
  await before.startAndLose(older);
  before.sessions.updateStatus(older.sessionId, "superseded");
  const again = before.launch("again");
  // One that must be marked, so the rest aren't passing because nothing ran.
  const lost = before.launch("lost");
  await before.startAndLose(lost);
  before.db.close();

  const { daemon: next } = await startNext(before.path);
  const row = (id: string) => next.db.prepare("SELECT status, startup_status AS startup FROM sessions WHERE id = ?").get(id);

  expect(row(lost.sessionId)).toEqual({ status: "running", startup: "attention_required" });
  expect(row(ready.sessionId)).toEqual({ status: "running", startup: "ready" });
  expect(row(bare.sessionId)).toEqual({ status: "running", startup: "pending" });
  expect(row(gone.sessionId)).toEqual({ status: "detached", startup: "pending" });
  expect(row(stopping.sessionId)).toEqual({ status: "running", startup: "pending" });
  expect(row(older.sessionId)).toEqual({ status: "superseded", startup: "pending" });
  expect(row(again.sessionId)).toEqual({ status: "running", startup: "pending" });
  for (const seat of [ready, bare, gone, stopping, again]) expect(failures(next, seat.nodeId)).toEqual([]);
}, 60_000);
