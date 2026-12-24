// #3269, maintainer review 7331158220, item 5: a lost create's read-back compares the create fields the receiving daemon
// stores, assuming it stores them unchanged. Here both daemons are the real queue routes on migrated databases: the CLI
// creates through the forwarding daemon with every compared field set, the receiving daemon commits the create and its
// answer is lost on the way back, and the CLI's own read-back (by-sender) must confirm the create, not call it other work.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DaemonClient } from "../src/client.js";
import { createMcpServer } from "../src/mcp-server.js";
import { queueCommand, readBackFieldsOf, type QueueDeps } from "../src/commands/queue.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { OutboxHandler } from "../../daemon/src/domain/outbox-handler.js";
import { QueueRepository } from "../../daemon/src/domain/queue-repository.js";
import { setSelfHostId } from "../../daemon/src/domain/hosts/fanout-contract.js";
import { queueRoutes } from "../../daemon/src/routes/queue.js";
import { recordPushReceipt } from "../../daemon/src/domain/queue-pull.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  // The selected daemon is the forwarding one; this instance's own host id, as the durable store would give it, is its.
  return { ...actual,
    getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, pid: 1234, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://forwarder.test"),
    resolveOriginSelfHostId: vi.fn(async () => "host-forwarder") };
});

const EDGE_URL = "http://edge.test";

/** A real queue daemon: the queue routes on a migrated database, with this host id while it answers. */
function daemon(hostId: string, registry: unknown, remoteFetchImpl?: typeof fetch, health: () => number | "no host id" = () => 200) {
  const db = new Database(":memory:");
  migrate(db, ALL_MIGRATIONS);
  const bus = new EventBus(db);
  const repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
  repo.attachOutbox(new OutboxHandler(db));
  const app = new Hono();
  app.get("/healthz", (c) => health() === "no host id" ? c.json({ status: "ok" }) : health() === 200 ? c.json({ status: "ok", selfHostId: hostId }) : c.json({ error: "busy" }, 503));
  app.use("*", async (c, next) => {
    const set = c.set.bind(c) as (k: string, v: unknown) => void;
    set("eventBus", bus);
    set("queueRepo", repo);
    set("db", db);
    set("hostRegistryLoader", () => ({ ok: true, registry }));
    set("hostBindingsLoader", () => ({ version: 1, bindings: {} }));
    if (remoteFetchImpl) set("remoteFetchImpl", remoteFetchImpl);
    await next();
  });
  app.route("/api/queue", queueRoutes());
  // Both daemons run in this process: each answers with its own host id, and the caller's comes back after.
  const request = async (input: Request): Promise<Response> => {
    const before = callerHostId;
    setSelfHostId(hostId);
    callerHostId = hostId;
    try { return await app.request(input); } finally { setSelfHostId(before); callerHostId = before; }
  };
  return { db, repo, request };
}
let callerHostId: string | null = null;

/** The answer a connection reset gives after the headers: the body breaks off. */
function brokenAnswer(status: number): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('{"qitemId":'));
      controller.error(new Error("socket hang up"));
    },
  }), { status, headers: { "content-type": "application/json" } });
}

describe("a lost create's read-back against a real receiving daemon (#3269)", () => {
  let home: string;
  let edge: ReturnType<typeof daemon>;
  let forwarderHealth: number | "no host id" = 200;
  let forwarder: ReturnType<typeof daemon>;
  let sentToEdge: Array<Record<string, unknown>>;
  let cliCreates: Array<Record<string, unknown>>;
  let out: string[];
  let err: string[];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "readback-real-"));
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_URL", "");
    vi.stubEnv("OPENRIG_SESSION_NAME", "dev@fabrica");
    vi.stubEnv("EDGE_BEARER", "s3cret");
    const hosts = [{ id: "edge", transport: "http", url: EDGE_URL, bearer_env: "EDGE_BEARER" }];
    writeFileSync(join(home, "hosts.yaml"), `hosts:\n  - id: edge\n    transport: http\n    url: ${EDGE_URL}\n    bearer_env: EDGE_BEARER\n`);
    edge = daemon("host-edge", { hosts: [] });
    sentToEdge = [];
    cliCreates = [];
    // The forward reaches the receiving daemon, which commits it; its answer is lost on the way back.
    forwarderHealth = 200;
    forwarder = daemon("host-forwarder", { hosts }, (async (url: string | URL | Request, init?: RequestInit) => {
      const request = new Request(url as string, init);
      sentToEdge.push(await request.clone().json() as Record<string, unknown>);
      const answer = await edge.request(request);
      return brokenAnswer(answer.status);
    }) as typeof fetch, () => forwarderHealth);
    callerHostId = null;
    out = [];
    err = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { err.push(a.join(" ")); });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = undefined;
    edge.db.close();
    forwarder.db.close();
    rmSync(home, { recursive: true, force: true });
  });

  const deps = (): QueueDeps => ({
    lifecycleDeps: {} as QueueDeps["lifecycleDeps"],
    clientFactory: (url: string) => new DaemonClient(url, {
      fetchImpl: ((input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input as string, init);
        if (new URL(request.url).origin === EDGE_URL) return edge.request(request);
        // The create request as this CLI sent it: what its read-back compares.
        if (request.method === "POST" && new URL(request.url).pathname === "/api/queue/create") {
          return request.clone().json().then((body) => { cliCreates.push(body as Record<string, unknown>); return forwarder.request(request); });
        }
        return forwarder.request(request);
      }) as typeof fetch,
    }),
  });
  const create = async (...args: string[]) => {
    const program = new Command();
    program.addCommand(queueCommand(deps()));
    await program.parseAsync(["node", "rig", "queue", "create", "--host", "edge", "--no-nudge", "--json", ...args]);
  };

  // Values as a person may type them (spaces, an offset, mixed case): a field either daemon changed would fail this.
  it.each([
    ["canonical", ["--summary", "Read-back proof", "--tier", "deep", "--expires-at", "2026-12-31T23:00:00Z", "--evidence-ref", "proof/PROOF.md", "--target-repo", "openrig"]],
    ["as typed", ["--summary", "  Read-back proof\nsecond line ", "--tier", " Deep ", "--expires-at", "2026-12-31T23:00:00+01:00", "--evidence-ref", " ./proof/PROOF.md ", "--target-repo", " OpenRig "]],
  ])("every compared field set on a seat's create (%s): the committed create is read back as this create", async (_name, fields) => {
    await create("--destination", "worker@rig", "--body", "the work", "--priority", "urgent", ...fields);
    expect(sentToEdge).toHaveLength(1);
    const stored = edge.db.prepare("SELECT qitem_id AS id FROM queue_items").all() as Array<{ id: string }>;
    expect(stored).toHaveLength(1);
    expect(cliCreates).toHaveLength(1);
    const compared = Object.keys(readBackFieldsOf(cliCreates[0]!).fields).sort();
    expect(compared).toEqual(["evidenceRef", "expiresAt", "priority", "summary", "targetRepo", "tier"]);
    const text = [...out, ...err].join("\n");
    expect(text).not.toMatch(/isn't this create/);
    expect(text).toContain("An equal create from this sender is there");
  });

  it("a person's update with human intent and detail: the committed create is read back as this create", async () => {
    const detail = join(home, "detail.md");
    writeFileSync(detail, "More detail for the person.\n");
    await create("--destination", "human@kernel", "--body", "the update", "--summary", "For the person", "--human-intent", "update",
      "--human-detail-file", detail, "--evidence-ref", "proof/PROOF.md");
    expect(sentToEdge).toHaveLength(1);
    expect(cliCreates).toHaveLength(1);
    const compared = Object.keys(readBackFieldsOf(cliCreates[0]!).fields).sort();
    expect(compared).toEqual(["evidenceRef", "humanDetail", "humanIntent", "priority", "summary"]);
    const text = [...out, ...err].join("\n");
    expect(text).not.toMatch(/isn't this create/);
    expect(text).toContain("An equal create from this sender is there");
  });
  // The receiver keeps this sender's item under another id, because the id sent is already another sender's item there.
  // While this CLI's daemon can't say which host it is, an update by that id must change neither.
  it("update --host while the local daemon can't give its host id changes no other sender's item on a real receiver", async () => {
    await edge.repo.create({ qitemId: "qitem-taken-1", sourceSession: "x@y@host-other", destinationSession: "worker@rig", body: "another sender's", nudge: false });
    await edge.repo.create({ qitemId: "qitem-own-1", sourceSession: "dev@fabrica@host-forwarder", destinationSession: "worker@rig", body: "this sender's", nudge: false });
    recordPushReceipt(edge.db, "qitem-own-1", "qitem-taken-1", "host-forwarder", "sha256:test");
    const close = async () => {
      out.length = 0;
      process.exitCode = undefined;
      const program = new Command();
      program.addCommand(queueCommand(deps()));
      await program.parseAsync(["node", "rig", "queue", "update", "qitem-taken-1", "--state", "done", "--closure-reason", "no-follow-on", "--host", "edge", "--json"]);
    };
    const states = () => ["qitem-taken-1", "qitem-own-1"].map((id) => edge.repo.getById(id)?.state);

    forwarderHealth = 503;
    await close();
    expect(states()).toEqual(["pending", "pending"]);
    expect(process.exitCode).toBe(1);
    expect(out.join("\n")).toContain("sender_host_unconfirmed");

    // The daemon answers again: the same command reaches this sender's own item.
    forwarderHealth = 200;
    await close();
    expect(states()).toEqual(["pending", "done"]);
  });

  describe("MCP tools with host, by an id another sender's item has on a real receiver", () => {
    const callTool = async (tool: string, args: Record<string, unknown>) => {
      const { clientFactory } = deps();
      const server = createMcpServer(clientFactory("http://forwarder.test"), { seat: "dev@fabrica", clientFactory,
        hostRegistryLoader: () => ({ ok: true, registry: { hosts: [{ id: "edge", transport: "http", url: EDGE_URL, bearer_env: "EDGE_BEARER" }] } }),
        hostBindingsLoader: () => ({ version: 1, bindings: {} }) });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcp = new Client({ name: "test-client", version: "1.0.0" });
      await server.connect(serverTransport);
      await mcp.connect(clientTransport);
      try {
        const result = await mcp.callTool({ name: tool, arguments: { host: "edge", ...args } });
        return { failed: result.isError === true, data: result.structuredContent as Record<string, unknown> };
      } finally {
        await mcp.close();
        await server.close();
      }
    };
    const states = () => ["qitem-taken-1", "qitem-own-1"].map((id) => edge.repo.getById(id)?.state);
    beforeEach(async () => {
      await edge.repo.create({ qitemId: "qitem-taken-1", sourceSession: "x@y@host-other", destinationSession: "worker@rig", body: "another sender's", nudge: false });
      await edge.repo.create({ qitemId: "qitem-own-1", sourceSession: "dev@fabrica@host-forwarder", destinationSession: "worker@rig", body: "this sender's", nudge: false });
      recordPushReceipt(edge.db, "qitem-own-1", "qitem-taken-1", "host-forwarder", "sha256:test");
    });

    describe.each([
      ["rig_queue_update", { state: "done", closureReason: "no-follow-on" }, "done"],
      ["rig_queue_handoff", { to: "next@rig" }, "handed-off"],
    ])("%s", (tool, args, closed) => {
      const call = (qitemId = "qitem-taken-1") => callTool(tool, { qitemId, ...args });

      it("reaches this sender's own item, and says which id that is", async () => {
        const { failed, data } = await call();
        expect(failed).toBe(false);
        expect(states()).toEqual(["pending", closed]);
        expect(data).toMatchObject({ senderQitemId: "qitem-taken-1",
          advisories: expect.arrayContaining([expect.objectContaining({ code: "qitem_id_reassigned", localQitemId: "qitem-own-1" })]) });
      });

      it("changes nothing while the local daemon can't say which host it is", async () => {
        forwarderHealth = 503;
        const { failed, data } = await call();
        expect(failed).toBe(true);
        expect(data).toMatchObject({ code: "sender_host_unconfirmed" });
        expect(states()).toEqual(["pending", "pending"]);
      });

      it("reaches the row under the id when this sender has no other item there", async () => {
        await edge.repo.create({ qitemId: "qitem-plain-1", sourceSession: "x@y@host-other", destinationSession: "worker@rig", body: "plain", nudge: false });
        expect((await call("qitem-plain-1")).failed).toBe(false);
        expect(edge.repo.getById("qitem-plain-1")?.state).toBe(closed);
      });
    });

    it("rig_queue_handoff passes on this sender's item, though that item arrives only after the look-up", async () => {
      edge.db.prepare("DELETE FROM queue_pull_receipts").run();
      const { request } = edge;
      edge.request = async (input) => {
        const answer = await request(input);
        if (input.method === "GET" && new URL(input.url).pathname === "/api/queue/qitem-taken-1") {
          recordPushReceipt(edge.db, "qitem-own-1", "qitem-taken-1", "host-forwarder", "sha256:test");
        }
        return answer;
      };
      const { failed, data } = await callTool("rig_queue_handoff", { qitemId: "qitem-taken-1", to: "next@rig" });
      expect(states()).toEqual(["pending", "handed-off"]);
      expect(failed).toBe(false);
      expect(data).toMatchObject({ senderQitemId: "qitem-taken-1",
        advisories: expect.arrayContaining([expect.objectContaining({ code: "qitem_id_reassigned", localQitemId: "qitem-own-1" })]) });
    });

    // This sender's qitem-taken-1 is kept as qitem-own-1, and its other work, sent as qitem-own-1, is kept as qitem-second-1.
    it.each([["a receiver that finds the sender's item itself", false], ["an older receiver", true]])(
      "rig_queue_handoff resolves the id once, though the item's id there is one this sender also sent: %s", async (_case, older) => {
        await edge.repo.create({ qitemId: "qitem-second-1", sourceSession: "dev@fabrica@host-forwarder", destinationSession: "worker@rig", body: "this sender's other work", nudge: false });
        recordPushReceipt(edge.db, "qitem-second-1", "qitem-own-1", "host-forwarder", "sha256:other");
        const { request } = edge;
        if (older) edge.request = async (input) => {
          const url = new URL(input.url);
          if (input.method === "POST") { url.search = ""; return request(new Request(url, input)); }
          const answer = await request(input);
          const headers = new Headers(answer.headers);
          headers.delete("X-OpenRig-Handoff-By-Sender");
          return new Response(answer.body, { status: answer.status, headers });
        };
        const { failed, data } = await callTool("rig_queue_handoff", { qitemId: "qitem-taken-1", to: "next@rig" });
        expect(failed).toBe(false);
        expect(states()).toEqual(["pending", "handed-off"]);
        expect(edge.repo.getById("qitem-second-1")?.state).toBe("pending");
        expect(data).toMatchObject({ senderQitemId: "qitem-taken-1",
          advisories: expect.arrayContaining([expect.objectContaining({ code: "qitem_id_reassigned", localQitemId: "qitem-own-1" })]) });
      });

    it.each([["null", null], ["a scalar", "ok"]])("rig_queue_handoff changes nothing when the look-up answers %s", async (_case, body) => {
      const { request } = edge;
      edge.request = async (input) => input.method === "GET" ? Response.json(body) : request(input);
      const { failed, data } = await callTool("rig_queue_handoff", { qitemId: "qitem-taken-1", to: "next@rig" });
      expect(failed).toBe(true);
      expect(data).toMatchObject({ code: "sender_item_unconfirmed" });
      expect(states()).toEqual(["pending", "pending"]);
    });

    const revise = () => callTool("rig_queue_create", { qitemId: "qitem-revision-1", destination: "worker@rig", body: "Also cover the README.", revises: "qitem-taken-1" });

    it("rig_queue_create records a revision of this sender's own item", async () => {
      expect((await revise()).failed).toBe(false);
      const revision = edge.repo.getById("qitem-revision-1");
      expect(revision?.chainOfRecord).toEqual(["qitem-own-1"]);
      expect(revision?.body).toContain("Revision of qitem-own-1.");
    });

    it("rig_queue_create with revises creates nothing while the local daemon can't say which host it is", async () => {
      forwarderHealth = 503;
      const { failed, data } = await revise();
      expect(failed).toBe(true);
      expect(data).toMatchObject({ code: "sender_host_unconfirmed" });
      expect(edge.repo.getById("qitem-revision-1")).toBeNull();
    });

    it("rig_queue_show says the item shown is other work, and which one is this sender's", async () => {
      const { data } = await callTool("rig_queue_show", { qitemId: "qitem-taken-1" });
      expect(data.item).toMatchObject({ qitemId: "qitem-taken-1", senderLocalQitemId: "qitem-own-1",
        advisories: [expect.objectContaining({ code: "qitem_id_reassigned" })] });
    });

    it("rig_queue_show still shows the item while the local daemon can't say which host it is", async () => {
      forwarderHealth = 503;
      const { failed, data } = await callTool("rig_queue_show", { qitemId: "qitem-taken-1" });
      expect(failed).toBe(false);
      expect(data.item).toMatchObject({ qitemId: "qitem-taken-1" });
    });
  });

  // Maintainer review 7331158220, items 2 and 4, through both ends: this CLI's daemon reports no host id, and the
  // receiving daemon is real. An ordinary row is written; then an id another item also arrived under
  // is written on the row under it, and the answer names the other item.
  it("update --host from a daemon with no host id writes on a real receiver, naming other items under the id", async () => {
    forwarderHealth = "no host id";
    await edge.repo.create({ qitemId: "qitem-plain-1", sourceSession: "dev@fabrica@host-forwarder", destinationSession: "worker@rig", body: "plain", nudge: false });
    await edge.repo.create({ qitemId: "qitem-shared-1", sourceSession: "dev@fabrica@host-forwarder", destinationSession: "worker@rig", body: "under the id", nudge: false });
    // Another item sent with qitem-shared-1, from a sender that wasn't known, kept under its own id on the receiver.
    await edge.repo.create({ qitemId: "qitem-moved-1", sourceSession: "x@y", destinationSession: "worker@rig", body: "arrived beside it", nudge: false });
    recordPushReceipt(edge.db, "qitem-moved-1", "qitem-shared-1", null, "sha256:test");
    const update = async (...args: string[]) => {
      out.length = 0;
      err.length = 0;
      process.exitCode = undefined;
      const program = new Command();
      program.addCommand(queueCommand(deps()));
      await program.parseAsync(["node", "rig", "queue", "update", ...args, "--host", "edge", "--json"]);
    };
    const notes = (id: string) => edge.repo.listTransitions(id).map((t) => t.transitionNote);

    await update("qitem-plain-1", "--state", "done", "--closure-reason", "no-follow-on");
    expect(process.exitCode).toBeUndefined();
    expect(edge.repo.getById("qitem-plain-1")?.state).toBe("done");
    expect(err.join("\n")).not.toContain("Note:");

    await update("qitem-shared-1", "--note", "seen from vm");
    expect(process.exitCode).toBeUndefined();
    expect(notes("qitem-shared-1")).toContain("seen from vm");
    expect(notes("qitem-moved-1")).not.toContain("seen from vm");
    expect(err.join("\n")).toContain("Note: Other items sent with qitem-shared-1 are here as qitem-moved-1");
    // Sent as senderUnknown: a named sender would be in the note.
    expect(err.join("\n")).not.toContain("host-forwarder's");
  });
});
