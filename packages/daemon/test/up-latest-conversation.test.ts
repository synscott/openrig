import { afterEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { SnapshotData, StartupFailureStage } from "../src/domain/types.js";

// `rig up <rig> --existing` brings each seat back in its own latest conversation, by the same rule as `rig launch <rig>
// <seat>`. Real SQLite, routes, teardown and restore; the terminal and the agents are inert.

const databases: ReturnType<typeof createFullTestDb>[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

type Body = { snapshotKind?: string; error?: string; warnings?: string[]; nodes: Array<{ logicalId: string; status: string; error?: string; resumeCommand?: string; intendedAction?: string; reason?: string }> };

/** A daemon whose Claude launches are typed into the seat's terminal, as the real ones are, and report the conversation they
 *  resumed. The agents never run, so nothing proves them: what a seat was asked to resume is what these tests read. */
function daemonOn(db: ReturnType<typeof createFullTestDb>, tmux: TmuxAdapter, deliverStartup: RuntimeAdapter["deliverStartup"] = async () => ({ delivered: 0, failed: [] })) {
  const claude: RuntimeAdapter = {
    runtime: "claude-code",
    listInstalled: async () => [],
    project: async () => ({ projected: [], skipped: [], failed: [] }),
    deliverStartup,
    launchHarness: async (binding, { resumeToken }) => {
      await tmux.sendText(binding.tmuxSession!, resumeToken ? `claude --resume ${resumeToken}` : "claude");
      return resumeToken ? { ok: true, resumeToken, resumeType: "claude_id" } : { ok: true };
    },
    checkReady: async () => ({ ready: true }),
  };
  return createTestApp(db, { tmux, wireRuntimeAdapters: true, adapters: { "claude-code": claude }, listProcesses: async () => [{ pid: 100, ppid: 1, command: "bash" }] });
}

/** A rig with three running Claude seats, each in its own conversation. `fresh` names seats last started fresh. */
function fixture(opts: { seats?: string[]; fresh?: string[]; tokenless?: string[]; podless?: string[] } = {}) {
  const db = createFullTestDb(); databases.push(db);
  const live = new Set<string>();
  const sent: string[] = [];
  const tmux = {
    hasSession: vi.fn(async (name: string) => live.has(name)),
    probeSession: vi.fn(async (name: string) => ({ state: live.has(name) ? "present" : "absent" })),
    startServer: vi.fn(async () => ({ ok: true })),
    createSession: vi.fn(async (name: string) => { live.add(name); return { ok: true }; }),
    killSession: vi.fn(async (name: string) => { live.delete(name); return { ok: true }; }),
    listSessions: vi.fn(async () => [...live].map(name => ({ name }))),
    listWindows: vi.fn(async () => []),
    listPanes: vi.fn(async () => [{ id: "%fixture", index: 0, cwd: "/tmp", width: 80, height: 24, active: true }]),
    getPanePid: vi.fn(async () => 100),
    getPaneCommand: vi.fn(async () => "claude"),
    capturePaneContent: vi.fn(async () => "Claude Code\n❯"),
    sendText: vi.fn(async (_target: string, text: string) => { sent.push(text); return { ok: true }; }),
    sendKeys: vi.fn(async () => ({ ok: true })),
    setSessionOption: vi.fn(async () => ({ ok: true })),
  } as unknown as TmuxAdapter;
  const h = daemonOn(db, tmux);
  const rig = h.rigRepo.createRig("latest");
  db.prepare("INSERT INTO pods (id, rig_id, label) VALUES ('pod', ?, 'Latest')").run(rig.id);
  const names = opts.seats ?? ["dev.a", "dev.b", "dev.c"];
  const seats = Object.fromEntries(names.map((logicalId) => {
    const node = h.rigRepo.addNode(rig.id, logicalId, { runtime: "claude-code", ...(opts.podless?.includes(logicalId) ? {} : { podId: "pod" }), cwd: "/tmp" });
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')").run(node.id);
    return [logicalId, { node, name: `${logicalId.replace(".", "-")}@latest` }];
  }));
  const run = (logicalId: string, conversation: string | null, kind?: "fresh") => {
    const { node, name } = seats[logicalId]!;
    const row = h.sessionRegistry.registerSession(node.id, name, kind);
    h.sessionRegistry.updateStatus(row.id, "running");
    h.sessionRegistry.updateStartupStatus(row.id, "ready");
    h.sessionRegistry.updateBinding(node.id, { tmuxSession: name, tmuxPane: "%fixture" });
    if (conversation) h.sessionRegistry.updateResumeToken(row.id, "claude_id", conversation, "hook");
    if (kind === "fresh") {
      const newGeneration = h.sessionRegistry.currentOccupantTenure(node.id)!.generationUuid;
      db.prepare("INSERT INTO events(rig_id,node_id,type,payload) VALUES (?,?,'seat.fresh_launched',?)")
        .run(rig.id, node.id, JSON.stringify({ nodeId: node.id, sessionId: row.id, newGeneration }));
    }
    live.add(name);
    return row;
  };
  const rows = Object.fromEntries(names.map((id, i) => [id,
    run(id, opts.tokenless?.includes(id) ? null : conversationOf(i), opts.fresh?.includes(id) ? "fresh" : undefined)]));
  const post = async (path: string, body: unknown = {}) => {
    const response = await h.app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Body };
  };
  const down = async () => { expect((await post("/api/down", { rigId: rig.id, force: true })).status).toBe(200); sent.length = 0; };
  const up = (entry = "cli", plan = false) => post(entry === "cli" ? "/api/up" : `/api/rigs/${rig.id}/up`, { sourceRef: rig.name, ...(plan ? { plan } : {}) });
  const stop = async (logicalId: string) => {
    const response = await post(`/api/seat/stop/${encodeURIComponent(seats[logicalId]!.name)}`, { reason: "keep it stopped" });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
  };
  /** The computer stops: every terminal is gone and the next start finds the rows lost. */
  const lose = (...ids: string[]) => {
    for (const id of ids) {
      live.delete(seats[id]!.name);
      const row = h.sessionRegistry.getSessionsForRig(rig.id).filter(s => s.nodeId === seats[id]!.node.id && s.status === "running").at(-1);
      if (row) h.sessionRegistry.markDetached(row.id);
    }
  };
  const launch = (logicalId: string) => post(`/api/rigs/${rig.id}/nodes/launch-subset`, { seats: [logicalId] });
  const resumed = () => sent.flatMap(text => /--resume '?([0-9a-f-]{36})/.exec(text)?.[1] ?? []).sort();
  const started = () => sent.filter(text => /\bclaude\b/.test(text)).length;
  const seatOf = (result: { body: Body }, logicalId: string) => result.body.nodes.find(n => n.logicalId === logicalId)!;
  return { ...h, db, rig, seats, rows, run, live, sent, post, down, up, stop, lose, launch, resumed, started, seatOf };
}
const conversationOf = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const NEWER = "00000000-0000-4000-8000-0000000000ff";
const CORRECTED = "00000000-0000-4000-8000-0000000000ee";
const RESUME_B = "rig launch 'latest' 'dev.b'";

describe("rig up --existing after more than one stop", () => {
  it.each(["cli", "explorer"])("%s resumes every seat after down, one launch, down", async (entry) => {
    const f = fixture();
    await f.down();
    await f.launch("dev.a");
    await f.down();
    const plan = await f.up(entry, true);
    const result = await f.up(entry);
    expect(f.resumed(), JSON.stringify(result.body)).toEqual([0, 1, 2].map(conversationOf));
    for (const id of ["dev.b", "dev.c"]) expect(f.seatOf(plan, id).intendedAction).toBe("resume-original");
  });

  it("resumes fallen seats after a partial recovery and the down that up asks for", async () => {
    const f = fixture();
    f.lose("dev.a", "dev.b", "dev.c");
    f.run("dev.a", conversationOf(0));
    await f.down();
    await f.up();
    expect(f.resumed()).toEqual([0, 1, 2].map(conversationOf));
  });

  it("resumes the seats an interrupted up hadn't reached", async () => {
    const f = fixture();
    await f.down();
    f.run("dev.a", conversationOf(0));
    f.lose("dev.a");
    const plan = await f.up("cli", true);
    const result = await f.up();
    expect(result.body.snapshotKind).toBe("auto-rehydrate");
    expect(f.resumed()).toEqual([0, 1, 2].map(conversationOf));
    expect(plan.body.nodes.map(n => n.intendedAction)).toEqual(Array(3).fill("resume-original"));
  });

  it("holds a seat a person stopped before the down, and names the way back to its conversation", async () => {
    const f = fixture();
    await f.stop("dev.b");
    await f.down();
    const plan = f.seatOf(await f.up("cli", true), "dev.b");
    const held = f.seatOf(await f.up(), "dev.b");
    expect(f.resumed()).toEqual([0, 2].map(conversationOf));
    expect(held).toMatchObject({ status: "awaiting-decision", resumeCommand: RESUME_B, error: plan.reason });
    expect(held.error).toContain("deliberately stopped");
    expect(held.error).toContain(RESUME_B);
  });

  it("starts nothing for a seat whose latest conversation was never recorded", async () => {
    const f = fixture({ tokenless: ["dev.b"] });
    await f.down();
    await f.launch("dev.a");
    await f.down();
    const seat = f.seatOf(await f.up(), "dev.b");
    expect(seat.status).toBe("awaiting-decision");
    expect(seat.resumeCommand).toBeUndefined();
    expect(f.resumed()).toEqual([0, 2].map(conversationOf));
  });

  it("offers no fresh start, in the plan as in the run, for such a seat without saved startup context", async () => {
    const f = fixture({ tokenless: ["dev.b"] });
    f.db.prepare("DELETE FROM node_startup_context WHERE node_id = ?").run(f.seats["dev.b"]!.node.id);
    await f.down();
    await f.launch("dev.a");
    await f.down();
    const plan = f.seatOf(await f.up("cli", true), "dev.b");
    const held = f.seatOf(await f.up(), "dev.b");
    expect(held.error).toContain("no saved startup context, so it can't be started fresh");
    expect(plan.reason).toBe(held.error);
  });

  it("starts a relaunch_fresh seat fresh, since nobody stopped that seat itself", async () => {
    const f = fixture();
    f.db.prepare("UPDATE nodes SET restore_policy = 'relaunch_fresh' WHERE id = ?").run(f.seats["dev.b"]!.node.id);
    await f.down();
    await f.launch("dev.a");
    await f.down();
    expect(f.seatOf(await f.up(), "dev.b").status).toBe("fresh-primed");
    expect(f.resumed()).toEqual([0, 2].map(conversationOf));
  });
});

describe("rig up --existing with a fallen seat that was last started fresh", () => {
  it.each(["cli", "explorer"])("%s brings the whole rig back", async (entry) => {
    const f = fixture({ fresh: ["dev.b"] });
    f.lose("dev.b");
    await f.down();
    const plan = await f.up(entry, true);
    const result = await f.up(entry);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(f.resumed()).toEqual([0, 1, 2].map(conversationOf));
    expect(f.seatOf(plan, "dev.b").intendedAction).toBe("resume-original");
  });

  it("names each seat's way back when no restore source fits", async () => {
    const f = fixture({ fresh: ["dev.b"] });
    await f.down();
    f.db.prepare("DELETE FROM snapshots WHERE rig_id = ?").run(f.rig.id);
    for (const entry of ["cli", "explorer"]) {
      const result = await f.up(entry);
      expect(result.status).toBe(404);
      expect(result.body.error).toContain(RESUME_B);
      expect(result.body.error).not.toContain("Start fresh");
    }
  });
});

describe("a stop while a seat is being started", () => {
  /** dev.b's older conversation ended with a down; its latest one is lost, and the daemon stops during its relaunch. */
  async function cutOff(kind?: "fresh", opts: { keepAlive?: boolean } = {}) {
    const f = fixture();
    if (opts.keepAlive) f.db.prepare("UPDATE nodes SET keep_alive = 1 WHERE id = ?").run(f.seats["dev.b"]!.node.id);
    await f.down();
    f.run("dev.a", conversationOf(0));
    f.run("dev.b", NEWER, kind);
    f.lose("dev.a", "dev.b");
    let reached!: () => void;
    const starting = new Promise<void>(done => { reached = done; });
    const create = vi.mocked(f.tmuxAdapter.createSession).getMockImplementation()!;
    vi.mocked(f.tmuxAdapter.createSession).mockImplementation(async (name, ...rest) => {
      if (name !== f.seats["dev.b"]!.name) return create(name, ...rest);
      reached();
      return new Promise(() => {}); // the process ends here
    });
    void f.up();
    await starting;
    vi.mocked(f.tmuxAdapter.createSession).mockImplementation(create);
    // The next daemon: new objects on the same database, none of the old one's leases.
    const next = daemonOn(f.db, f.tmuxAdapter);
    const post = async (path: string, body: unknown) => {
      const response = await next.app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as Body };
    };
    f.sent.length = 0;
    return { ...f, post };
  }

  it.each([undefined, "fresh"] as const)("rig up resumes the latest conversation after the down it asks for (%s)", async (kind) => {
    const f = await cutOff(kind);
    expect((await f.post("/api/down", { rigId: f.rig.id, force: true })).status).toBe(200);
    const result = await f.post("/api/up", { sourceRef: f.rig.name });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(f.resumed()).toEqual([conversationOf(0), conversationOf(2), NEWER].sort());
  });

  it.each([undefined, "fresh"] as const)("rig launch resumes the latest conversation, not an older one (%s)", async (kind) => {
    const f = await cutOff(kind);
    expect((await f.post("/api/down", { rigId: f.rig.id, force: true })).status).toBe(200);
    await f.post(`/api/rigs/${f.rig.id}/nodes/launch-subset`, { seats: ["dev.b"] });
    expect(f.resumed()).toEqual([NEWER]);
  });

  /** The computer stops while dev.b's agent is starting: its new session is registered, but has no conversation id. */
  async function cutOffRegistered(failedAt?: StartupFailureStage | "unrecorded", status: "failed" | "attention_required" | "pending" = "failed", noAgentStarted = false) {
    const f = fixture();
    await f.down();
    f.run("dev.a", conversationOf(0));
    f.run("dev.b", NEWER);
    f.lose("dev.a", "dev.b");
    let reached!: () => void;
    const starting = new Promise<void>(done => { reached = done; });
    const send = vi.mocked(f.tmuxAdapter.sendText).getMockImplementation()!;
    vi.mocked(f.tmuxAdapter.sendText).mockImplementation(async (target, text, ...rest) => {
      if (!text.includes(NEWER)) return send(target, text, ...rest);
      reached();
      return new Promise(() => {}); // the process ends here
    });
    void f.up();
    await starting;
    vi.mocked(f.tmuxAdapter.sendText).mockImplementation(send);
    const nodeId = f.seats["dev.b"]!.node.id;
    const empty = f.sessionRegistry.getSessionsForRig(f.rig.id).filter(s => s.nodeId === nodeId).sort((a, b) => a.id < b.id ? -1 : 1).at(-1)!;
    expect(empty).toMatchObject({ status: "running", resumeToken: null });
    // What a failed startup step leaves behind.
    if (failedAt) {
      f.sessionRegistry.updateStartupStatus(empty.id, status);
      f.eventBus.emit({ type: "node.startup_failed", rigId: f.rig.id, nodeId, sessionId: empty.id, error: "no",
        ...(failedAt === "unrecorded" ? {} : { stage: failedAt }), ...(noAgentStarted ? { noAgentStarted: true as const } : {}) });
      // `rig seat continue` starts again beside the agent, and is cut off too.
      if (status === "pending") f.eventBus.emit({ type: "node.startup_pending", rigId: f.rig.id, nodeId });
    }
    f.lose("dev.a", "dev.b");
    f.sent.length = 0;
    const next = daemonOn(f.db, f.tmuxAdapter);
    const post = async (path: string, body: unknown) => {
      const response = await next.app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as Body };
    };
    return { ...f, post, nodeId };
  }

  it.each([[undefined, "failed", false], [undefined, "failed", true], ["projection", "failed", false], ["harness_not_started", "attention_required", false]] as const)(
    "rig up resumes the latest conversation when no agent had started in the new session (%s, %s, rig down first: %s)", async (failedAt, status, down) => {
      const f = await cutOffRegistered(failedAt, status, true);
      if (down) expect((await f.post("/api/down", { rigId: f.rig.id, force: true })).status).toBe(200);
      const plan = await f.post("/api/up", { sourceRef: f.rig.name, plan: true });
      const result = await f.post("/api/up", { sourceRef: f.rig.name });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(f.resumed()).toEqual([conversationOf(0), conversationOf(2), NEWER].sort());
      expect(f.seatOf(plan, "dev.b").intendedAction).toBe("resume-original");
      const resumedRow = f.sessionRegistry.getSessionsForRig(f.rig.id).find(s => s.nodeId === f.nodeId && s.resumeToken === NEWER)!;
      const said = result.body.warnings?.filter(text => text.startsWith("dev.b: this seat's last start didn't finish"));
      expect(said).toHaveLength(1);
      expect(said![0]).toContain(`(session ${resumedRow.id}, from ${resumedRow.createdAt})`);
      expect(said![0]).toContain("Nothing was deleted: the newer one can still be opened by hand.");
      expect(result.body.warnings?.join(" ")).not.toContain("dev.b: the selected snapshot predates");
    });

  // An agent may have been in the pane, whatever its state reads: it can have moved to a conversation nobody recorded.
  it.each([["harness_launch", "failed"], ["harness_launch", "attention_required"], ["readiness_check", "failed"], ["identity_verification", "attention_required"], ["unrecorded", "attention_required"], ["projection", "failed"], ["readiness_check", "pending"]] as const)(
    "waits for a decision when an agent may have started in the new session (%s, %s)", async (failedAt, status) => {
      const f = await cutOffRegistered(failedAt, status);
      const plan = f.seatOf(await f.post("/api/up", { sourceRef: f.rig.name, plan: true }), "dev.b");
      const held = f.seatOf(await f.post("/api/up", { sourceRef: f.rig.name }), "dev.b");
      expect(plan.intendedAction).toBe("awaiting-decision");
      expect(held.status).toBe("awaiting-decision");
      expect(f.resumed()).toEqual([conversationOf(0), conversationOf(2)]);
      f.sent.length = 0;
      await f.post(`/api/rigs/${f.rig.id}/nodes/launch-subset`, { seats: ["dev.b"] });
      expect(f.resumed()).toEqual([]);
    });

  it.each(["failed", "cut off"])("waits for a decision when a seat without a pod had its agent up before its startup %s", async (ended) => {
    const f = fixture({ podless: ["dev.b"] });
    await f.down();
    f.run("dev.b", NEWER);
    f.lose("dev.b");
    const launchOn = async (daemon: ReturnType<typeof daemonOn>) => {
      f.sent.length = 0;
      const response = await daemon.app.request(`/api/rigs/${f.rig.id}/nodes/launch-subset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seats: ["dev.b"] }) });
      return { body: await response.json() as { launched?: Body["nodes"] }, resumed: f.resumed() };
    };
    // Such a seat's resume is typed before its startup runs, so the startup ends beside a running agent nobody confirmed.
    let delivering!: () => void;
    const reached = new Promise<void>(done => { delivering = done; });
    const first = launchOn(daemonOn(f.db, f.tmuxAdapter, async () => {
      delivering();
      if (ended === "failed") throw new Error("no space left");
      return new Promise(() => {}); // the process ends here
    }));
    await (ended === "failed" ? first : reached);
    expect(f.resumed()).toEqual([NEWER]);
    const row = f.sessionRegistry.getSessionsForRig(f.rig.id).filter(s => s.nodeId === f.seats["dev.b"]!.node.id).sort((a, b) => a.id < b.id ? -1 : 1).at(-1)!;
    expect(row).toMatchObject({ resumeToken: null, startupStatus: ended === "failed" ? "failed" : "pending" });
    f.lose("dev.b");
    const second = await launchOn(daemonOn(f.db, f.tmuxAdapter));
    expect(second.resumed).toEqual([]);
    expect(JSON.stringify(second.body)).toContain("awaiting-decision");
  });

  it("waits for a decision when a new daemon found the seat's terminal still there after its start was cut off", async () => {
    const f = await cutOffRegistered();
    // The daemon stopped alone: the terminal lived on, with whatever ran in it, until the computer stopped later.
    const row = f.sessionRegistry.getSessionsForRig(f.rig.id).filter(s => s.nodeId === f.nodeId).sort((a, b) => a.id < b.id ? -1 : 1).at(-1)!;
    f.sessionRegistry.updateStatus(row.id, "running");
    expect(f.startupOrchestrator.markInterruptedStartups()).toEqual([f.seats["dev.b"]!.name]);
    f.sessionRegistry.markDetached(row.id);
    expect(f.seatOf(await f.post("/api/up", { sourceRef: f.rig.name }), "dev.b").status).toBe("awaiting-decision");
    expect(f.resumed()).toEqual([conversationOf(0), conversationOf(2)]);
  });

  it.each([false, true])("rig launch resumes it too (after a periodic snapshot: %s)", async (periodic) => {
    const f = await cutOffRegistered();
    if (periodic) f.snapshotCapture.captureSnapshot(f.rig.id, "auto-periodic");
    await f.post(`/api/rigs/${f.rig.id}/nodes/launch-subset`, { seats: ["dev.b"] });
    expect(f.resumed()).toEqual([NEWER]);
  });

  it.each([["ambiguous", undefined], ["no relation", undefined], ["no relation", "relaunch_fresh"]] as const)(
    "rig launch starts it whole when the snapshot can't name its occupant (%s, policy %s)", async (saved, policy) => {
      const f = await cutOffRegistered();
      if (policy) f.db.prepare("UPDATE nodes SET restore_policy = ? WHERE id = ?").run(policy, f.nodeId);
      const { id } = f.snapshotCapture.captureSnapshot(f.rig.id, "auto-periodic");
      const { data } = f.db.prepare("SELECT data FROM snapshots WHERE id = ?").get(id) as { data: string };
      const { activeOccupantsByNode, ...older } = JSON.parse(data) as SnapshotData;
      const candidateIds = older.sessions.filter(s => s.nodeId === f.nodeId).map(s => s.id);
      f.db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(saved === "ambiguous"
        ? { ...older, activeOccupantsByNode: { ...activeOccupantsByNode, [f.nodeId]: { kind: "ambiguous", candidateIds } } }
        : { ...older, activeSessionIdByNode: { ...older.activeSessionIdByNode, [f.nodeId]: null } }), id);
      const result = await f.post(`/api/rigs/${f.rig.id}/nodes/launch-subset`, { seats: ["dev.b"] });
      expect(JSON.stringify(result.body)).not.toContain("Active-occupant ambiguity");
      expect(f.started(), JSON.stringify(result.body)).toBe(1);
      expect(f.resumed()).toEqual(policy ? [] : [NEWER]);
    });

  it.each([false, true])("queued work that wakes the seat stops for a decision and names the way back (after a periodic snapshot: %s)", async (periodic) => {
    const f = await cutOffRegistered();
    if (periodic) f.snapshotCapture.captureSnapshot(f.rig.id, "auto-periodic");
    const next = daemonOn(f.db, f.tmuxAdapter);
    // As cold start launches the seat.
    const result = await next.restoreOrchestrator.launchSingleNode(f.rig.id, "dev.b", { requireCurrentOccupant: true });
    expect(result.launched?.[0]).toMatchObject({ status: "awaiting-decision", resumeCommand: RESUME_B, error: expect.stringContaining(RESUME_B) });
    expect(f.resumed()).toEqual([]);
  });

  it.each([["cut off", false], ["undone", false], ["undone", true]] as const)("a second relaunch that is %s after a rig down keeps the latest conversation (id corrected since: %s)", async (second, corrected) => {
    const f = await cutOffRegistered();
    expect((await f.post("/api/down", { rigId: f.rig.id, force: true })).status).toBe(200);
    const create = vi.mocked(f.tmuxAdapter.createSession).getMockImplementation()!;
    let reached!: () => void;
    const starting = new Promise<void>(done => { reached = done; });
    vi.mocked(f.tmuxAdapter.createSession).mockImplementation(async (name, ...rest) => {
      if (name !== f.seats["dev.b"]!.name) return create(name, ...rest);
      reached();
      return second === "undone" ? { ok: false, code: "session_failed", message: "no" } as never : new Promise(() => {});
    });
    const relaunch = f.post("/api/up", { sourceRef: f.rig.name });
    await (second === "undone" ? relaunch : starting);
    vi.mocked(f.tmuxAdapter.createSession).mockImplementation(create);
    f.sent.length = 0;
    const next = daemonOn(f.db, f.tmuxAdapter);
    const launch = () => next.app.request(`/api/rigs/${f.rig.id}/nodes/launch-subset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seats: ["dev.b"] }) });
    if (corrected) {
      // `rig seat set-resume-token` writes on the seat's newest session, the empty one.
      const newest = f.sessionRegistry.findResumeContextByName(f.seats["dev.b"]!.name)!;
      f.sessionRegistry.updateResumeToken(newest.sessionId, "claude_id", CORRECTED, "operator");
    }
    await launch();
    expect(f.resumed()).toEqual([corrected ? CORRECTED : NEWER]);
  });

  it("an undone launch of an older conversation somebody chose leaves the latest one", async () => {
    const f = fixture();
    await f.down();
    const older = f.rows["dev.b"]!;
    const snapshot = f.snapshotRepo.findLatestRestoreUsable(f.rig.id)!;
    f.run("dev.b", NEWER);
    f.sessionRegistry.markSuperseded(older.id);
    f.lose("dev.b");
    vi.mocked(f.tmuxAdapter.createSession).mockResolvedValueOnce({ ok: false, code: "session_failed", message: "no" } as never);
    const chosen = await f.restoreOrchestrator.launchSingleNode(f.rig.id, "dev.b", { snapshotId: snapshot.id, selectedHistory: {
      nodeId: f.seats["dev.b"]!.node.id, historySessionId: older.id, beforeEffect: () => true, beforeRegistration: () => true, beforeNative: () => true } });
    expect(chosen.launched?.[0]?.status, JSON.stringify(chosen)).toBe("failed");
    f.sent.length = 0;
    await f.launch("dev.b");
    expect(f.resumed()).toEqual([NEWER]);
  });

  it.each(["rig up", "rig launch"])("%s returns to the latest conversation when the launch of an older one was cut off after a rig down", async (command) => {
    const f = fixture();
    const { node, name } = f.seats["dev.b"]!;
    const older = f.rows["dev.b"]!;
    f.lose("dev.b");
    f.sessionRegistry.markSuperseded(older.id);
    const latest = f.run("dev.b", NEWER);
    await f.down();
    // What launching the older conversation from history leaves when it's cut off after its session was registered.
    f.db.prepare("INSERT INTO events(rig_id,node_id,type,payload) VALUES (?,?,'restore.seat_cleared',?)").run(f.rig.id, node.id,
      JSON.stringify({ type: "restore.seat_cleared", rigId: f.rig.id, nodeId: node.id, sessionId: older.id, resuming: true, newestSessionId: latest.id }));
    const empty = f.sessionRegistry.registerSession(node.id, name);
    f.eventBus.emit({ type: "node.startup_pending", rigId: f.rig.id, nodeId: node.id, noAgentStarted: true });
    f.sessionRegistry.markDetached(empty.id);
    await (command === "rig up" ? f.up() : f.launch("dev.b"));
    expect(f.resumed()).toEqual(command === "rig up" ? [conversationOf(0), conversationOf(2), NEWER].sort() : [NEWER]);
  });

  it("a deliberate fresh launch after the cut-off one leaves the earlier conversation", async () => {
    const f = await cutOffRegistered();
    const fresh = f.sessionRegistry.registerSession(f.nodeId, f.seats["dev.b"]!.name, "fresh");
    f.sessionRegistry.updateStatus(fresh.id, "running");
    f.lose("dev.b");
    await f.post(`/api/rigs/${f.rig.id}/nodes/launch-subset`, { seats: ["dev.b"] });
    expect(f.resumed()).toEqual([]);
  });

  it("a rolled-back relaunch before the cut-off one doesn't hide the latest conversation", async () => {
    const f = fixture();
    await f.down();
    f.run("dev.a", conversationOf(0));
    const latest = f.run("dev.b", NEWER);
    f.lose("dev.a", "dev.b");
    const { node, name } = f.seats["dev.b"]!;
    // What a rollback leaves: its own row superseded and newest, the earlier row put back.
    const blank = f.sessionRegistry.registerSession(node.id, name);
    f.sessionRegistry.updateStatus(blank.id, "superseded");
    // What the next relaunch leaves when it's cut off before it registers.
    f.sessionRegistry.markSuperseded(latest.id);
    f.db.prepare("INSERT INTO events(rig_id,node_id,type,payload) VALUES (?,?,'restore.seat_cleared',?)").run(f.rig.id, node.id,
      JSON.stringify({ type: "restore.seat_cleared", rigId: f.rig.id, nodeId: node.id, sessionId: latest.id, resuming: true, newestSessionId: blank.id }));
    await f.launch("dev.b");
    expect(f.resumed()).toEqual([NEWER]);
  });

  it.each([
    ["after a rig down", undefined, true], ["after a rig down, last started fresh", "fresh", true], ["from an older snapshot", undefined, false],
  ] as const)("holds a seat a person stopped after the cut-off relaunch, %s", async (_case, kind, down) => {
    const f = await cutOff(kind, { keepAlive: true });
    // Stopping the last running seat too, instead of the rig, leaves the snapshot from before the relaunch the newest.
    for (const id of down ? ["dev.b"] : ["dev.b", "dev.a"]) {
      const stopped = await f.post(`/api/seat/stop/${encodeURIComponent(f.seats[id]!.name)}`, { reason: "keep it stopped" });
      expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
    }
    if (down) expect((await f.post("/api/down", { rigId: f.rig.id, force: true })).status).toBe(200);
    f.sent.length = 0;
    const plan = f.seatOf(await f.post("/api/up", { sourceRef: f.rig.name, plan: true }), "dev.b");
    const held = f.seatOf(await f.post("/api/up", { sourceRef: f.rig.name }), "dev.b");
    expect(held).toMatchObject({ status: "awaiting-decision", resumeCommand: RESUME_B, error: plan.reason });
    expect(f.resumed()).toEqual([conversationOf(0), conversationOf(2)]);
    f.sent.length = 0;
    await f.post(`/api/rigs/${f.rig.id}/nodes/launch-subset`, { seats: ["dev.b"] });
    expect(f.resumed()).toEqual([NEWER]);
  });

  it("a relaunch that failed and was undone leaves no trace of a cut-off start", async () => {
    const f = fixture();
    f.lose("dev.a", "dev.b", "dev.c");
    vi.mocked(f.tmuxAdapter.createSession).mockResolvedValueOnce({ ok: false, code: "session_failed", message: "no" } as never);
    await f.up();
    await f.down();
    await f.up();
    expect(f.resumed()).toEqual([0, 1, 2].map(conversationOf));
  });
});

describe("a conversation id that changed after the snapshot", () => {
  // The snapshot was taken while the seat ran, before its id was known. Reading it completes the id (completeOccupantResumeIds).
  it.each([["hook", undefined], ["operator", undefined], ["hook", "fresh"]] as const)("resumes an id first recorded after the snapshot (%s, %s)", async (source, kind) => {
    const f = fixture({ seats: ["dev.a"], tokenless: ["dev.a"], ...(kind ? { fresh: ["dev.a"] } : {}) });
    f.snapshotCapture.captureSnapshot(f.rig.id, "auto-periodic");
    f.sessionRegistry.updateResumeToken(f.rows["dev.a"]!.id, "claude_id", NEWER, source);
    await f.stop("dev.a");
    f.sent.length = 0;
    const plan = await f.up("cli", true);
    const result = await f.up();
    expect(f.seatOf(plan, "dev.a").intendedAction).toBe("resume-original");
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(f.resumed()).toEqual([NEWER]);
  });

  it("rig launch resumes an id first recorded after the snapshot too", async () => {
    const f = fixture({ seats: ["dev.a"], tokenless: ["dev.a"] });
    f.snapshotCapture.captureSnapshot(f.rig.id, "auto-periodic");
    f.sessionRegistry.updateResumeToken(f.rows["dev.a"]!.id, "claude_id", NEWER, "hook");
    await f.stop("dev.a");
    f.sent.length = 0;
    await f.launch("dev.a");
    expect(f.resumed()).toEqual([NEWER]);
  });

  it.each([undefined, "fresh"] as const)("resumes a corrected id set while the rig is down (%s)", async (kind) => {
    const f = fixture(kind ? { fresh: ["dev.b"] } : {});
    await f.down();
    f.sessionRegistry.updateResumeToken(f.rows["dev.b"]!.id, "claude_id", NEWER, "operator");
    const result = await f.up();
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(f.resumed()).toEqual([conversationOf(0), conversationOf(2), NEWER].sort());
  });

  it("resumes the conversation a /clear started just before the last running seat was stopped", async () => {
    const f = fixture({ seats: ["dev.a"] });
    f.snapshotCapture.captureSnapshot(f.rig.id, "auto-periodic");
    f.db.prepare("UPDATE sessions SET resume_token = ?, resume_provenance = 'hook', resume_rotated_from = ? WHERE id = ?")
      .run(NEWER, conversationOf(0), f.rows["dev.a"]!.id);
    await f.stop("dev.a");
    f.sent.length = 0;
    const plan = await f.up("cli", true);
    await f.up();
    expect(f.resumed()).toEqual([NEWER]);
    expect(f.seatOf(plan, "dev.a").intendedAction).toBe("resume-original");
  });

  it.each([undefined, "fresh"] as const)("keeps the snapshot's id when nothing accounts for the changed one, and says so (%s)", async (kind) => {
    const f = fixture({ seats: ["dev.a"], ...(kind ? { fresh: ["dev.a"] } : {}) });
    await f.down();
    f.db.prepare("UPDATE sessions SET resume_token = ?, resume_provenance = 'scrape', resume_rotated_from = NULL WHERE id = ?").run(NEWER, f.rows["dev.a"]!.id);
    const plan = await f.up("cli", true);
    const result = await f.up();
    expect(f.resumed()).toEqual([conversationOf(0)]);
    for (const { body } of [plan, result]) {
      const warning = body.warnings?.find(text => text.startsWith("dev.a: this seat's record"));
      expect(warning).toContain(f.rows["dev.a"]!.id);
      expect(warning).toContain("rig seat set-resume-token");
      expect(warning).toContain("rig launch 'latest' 'dev.a'");
      expect(warning).not.toContain(NEWER);
    }
  });

  it("warns of a fresh Codex seat's /clear that nothing recorded as a rotation", async () => {
    const f = fixture({ seats: ["dev.a"], fresh: ["dev.a"] });
    f.db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(f.seats["dev.a"]!.node.id);
    f.db.prepare("UPDATE node_startup_context SET runtime = 'codex'").run();
    f.db.prepare("UPDATE sessions SET resume_type = 'codex_id' WHERE id = ?").run(f.rows["dev.a"]!.id);
    f.snapshotCapture.captureSnapshot(f.rig.id, "auto-periodic");
    f.sessionRegistry.updateResumeToken(f.rows["dev.a"]!.id, "codex_id", NEWER, "hook");
    await f.stop("dev.a");
    const plan = await f.up("cli", true);
    expect(f.seatOf(plan, "dev.a").intendedAction).toBe("resume-original");
    expect(plan.body.warnings?.join(" ")).toContain("holds another conversation id than the snapshot");
  });
});
