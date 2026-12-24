import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueDeps } from "../src/commands/queue.js";
import { createProgram } from "../src/index.js";

vi.mock("../src/daemon-lifecycle.js", async () => ({
  ...await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js"),
  getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, pid: 1234, port: 7433 })),
  getDaemonUrl: vi.fn(() => "http://localhost:7433"),
}));

type Row = Record<string, unknown>;
const ME = "asker@r", WORK = "qitem-20261224010101-aaaaaaaaaaaaaaaa";
const row = (over: Row = {}): Row => ({ qitemId: WORK, state: "pending", sourceSession: ME, destinationSession: "worker@r", body: "b", tags: null, ...over });

let sent: Array<{ path: string; body: Row }>, logs: string[], errors: string[];

/** `answers`: one per POST, in order. */
async function run(argv: string[], answers: Array<{ status: number; data: unknown } | Error>): Promise<void> {
  const client = {
    senderIdentity: async () => ({ session: ME, originUnknown: false }),
    get: vi.fn(async (path: string) => ({ status: 200, data: path === "/healthz" ? { selfHostId: "h1" } : {} })),
    post: vi.fn(async (path: string, body: Row) => {
      sent.push({ path, body });
      const answer = answers[sent.length - 1];
      if (!answer) throw new Error(`unexpected request ${path}`);
      if (answer instanceof Error) throw answer;
      return answer;
    }),
  };
  const program = createProgram({ queueDeps: { lifecycleDeps: {}, clientFactory: () => client } as unknown as QueueDeps });
  program.exitOverride();
  await program.parseAsync(["node", "rig", "queue", ...argv]);
}

const create = (...more: string[]) => ["create", "--destination", "worker@r", "--body", "b", "--summary", "Review the fix", "--id", WORK, ...more];
const waiting = (body: Row): Row => row({ qitemId: body.qitemId, destinationSession: ME, state: "blocked", blockedOn: WORK });

describe("asking to be woken when handed-out work is finished", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("OPENRIG_SESSION_NAME", ME);
    sent = []; logs = []; errors = [];
    vi.spyOn(console, "log").mockImplementation((...a) => { logs.push(a.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...a) => { errors.push(a.join(" ")); });
    process.exitCode = undefined;
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); process.exitCode = undefined; });

  it("create --wake-me makes one waiting row of the asker's own, blocked on the new work", async () => {
    await run(create("--wake-me"), [{ status: 201, data: row() }, { status: 201, data: row({ state: "blocked" }) }]);
    expect(sent.map((s) => s.path)).toEqual(["/api/queue/create", "/api/queue/create"]);
    expect(sent[1]!.body).toMatchObject({ destinationSession: ME, blockedOn: WORK, nudge: false });
    expect(sent[1]!.body.qitemId).toMatch(new RegExp(`^${WORK}-wake-[0-9a-f]{8}$`));
    expect(String(sent[1]!.body.body)).toContain(`rig queue show ${WORK} --full --json`);
    expect(errors.join("\n")).toContain(`You'll be woken once when ${WORK} is finished`);
    expect(errors.join("\n")).not.toContain("You won't be woken");
    expect(process.exitCode).toBeUndefined();
  });

  it("without it, create says the asker won't be woken and how to arrange it, and sends nothing more", async () => {
    await run(create(), [{ status: 201, data: row() }]);
    expect(sent).toHaveLength(1);
    expect(errors.join("\n")).toContain(`You won't be woken when ${WORK} is finished`);
    expect(errors.join("\n")).toContain(`rig queue wake-me ${WORK}`);
  });

  it.each([["for itself", { destinationSession: ME }], ["to a person", { humanIntent: "decision" }], ["that carries a return route", { returnRoute: "conversation-aaaaaaaaaaaa@kernel" }]] as const)(
    "says nothing about waking on a row %s", async (_case, over) => {
      await run(create(), [{ status: 201, data: row(over) }]);
      expect(errors.join("\n")).not.toContain("won't be woken");
    });

  it("doesn't offer the command for work on another machine, where it can't wake anyone", async () => {
    await run(create("--host", "other"), [{ status: 201, data: row() }]);
    expect(errors.join("\n")).toContain("only work on this machine can wake you");
    expect(errors.join("\n")).not.toContain("rig queue wake-me");
  });

  it("keeps the created work and says so when the waiting row is refused or its answer is lost", async () => {
    for (const second of [{ status: 409, data: { error: "blocker_not_found", message: "no such qitem here" } }, new Error("socket hang up")]) {
      sent = []; errors = [];
      await run(create("--wake-me"), [{ status: 201, data: row() }, second]);
      expect(errors.join("\n")).toContain(`${WORK} is saved, but no wake is confirmed for it`);
      expect(errors.join("\n")).toContain(`rig queue wake-me ${WORK}`);
      expect(process.exitCode).toBeUndefined();
    }
  });

  it("refuses --wake-me before anything is sent when there's no seat to wake", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", ""); vi.stubEnv("TMUX_PANE", "");
    await run(create("--wake-me", "--source", ME), []);
    expect(sent).toEqual([]);
    expect(errors.join("\n")).toContain("--wake-me needs a seat to wake");
    expect(process.exitCode).toBe(1);
  });

  it("handoff --wake-me waits on the new row, not the closed one", async () => {
    const next = "qitem-20261224010202-bbbbbbbbbbbbbbbb";
    await run(["handoff", WORK, "--to", "next@r", "--summary", "s", "--wake-me"], [
      { status: 201, data: { closed: row({ state: "handed-off" }), created: row({ qitemId: next, destinationSession: "next@r" }) } },
      { status: 201, data: row({ state: "blocked" }) },
    ]);
    expect(sent[1]).toMatchObject({ path: "/api/queue/create", body: { destinationSession: ME, blockedOn: next } });
    expect(errors.join("\n")).toContain(`You'll be woken once when ${next} is finished`);
  });

  it("wake-me arranges it for a row that exists, with the same waiting row when it's repeated", async () => {
    await run(["wake-me", WORK], [{ status: 201, data: row({ state: "blocked" }) }]);
    const first = sent[0]!.body;
    sent = [];
    await run(["wake-me", WORK, "--json"], [{ status: 201, data: waiting(first) }]);
    expect(sent[0]!.body).toEqual(first);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({ qitemId: WORK, arranged: true, waitingRow: first.qitemId });
  });

  it("wake-me on finished work says so and how to read it", async () => {
    await run(["wake-me", WORK], [{ status: 409, data: { error: "blocker_not_live", message: "is 'done'" } }]);
    expect(logs.join("\n")).toContain(`${WORK} has already ended`);
    expect(logs.join("\n")).toContain(`rig queue show ${WORK} --full --json`);
    expect(process.exitCode).toBe(1);
  });
});
