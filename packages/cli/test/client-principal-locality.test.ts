// The MCP adapter's per-request client tells the daemon whose grant it checked (X-OpenRig-Principal), and only this host's
// own daemon: an endpoint that's forwarded (a loopback port reaching another instance) or remote never receives it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DaemonClient, DaemonConnectionError, requestMayHaveArrived } from "../src/client.js";

const PRINCIPAL = { source: "file" as const, id: "alice" };
const BASE = "http://127.0.0.1:7999";

describe("DaemonClient's principal header goes only to this host's own daemon", () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "client-principal-"));
    vi.stubEnv("OPENRIG_HOME", home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  /** The headers of the first daemon request, with the endpoint answering /healthz as `endpointId`. */
  async function headersSent(opts: { direct?: boolean; endpointId?: string; remote?: boolean; principal?: { source: "file" | "grant-service"; id: string } }): Promise<Record<string, string>> {
    vi.stubEnv("OPENRIG_URL", opts.direct ? BASE : "");
    const sent: Array<Record<string, string>> = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith("/healthz")) return Response.json({ status: "ok", ...(opts.endpointId ? { selfHostId: opts.endpointId } : {}) });
      sent.push({ ...(init?.headers as Record<string, string>) });
      return Response.json([]);
    }) as typeof fetch;
    const client = new DaemonClient(BASE, { sessionName: "alice@team", principal: opts.principal ?? PRINCIPAL, fetchImpl });
    client.originSelfHostId = "this-host";
    if (opts.remote) client.remoteTarget = true;
    await client.get("/api/queue/list");
    return sent[0]!;
  }

  it("sends it to an endpoint that answers with this host's own id, configured or not", async () => {
    for (const headers of [await headersSent({ endpointId: "this-host" }), await headersSent({ direct: true, endpointId: "this-host" })]) {
      expect(headers["X-OpenRig-Principal"]).toBe(JSON.stringify(PRINCIPAL));
      expect(headers["X-OpenRig-Session"]).toBe("alice@team");
    }
  });

  it("carries a name beyond Latin-1 as JSON escapes, which a real request's headers accept and the daemon parses back", async () => {
    const principal = { source: "file" as const, id: "测试-café" };
    const headers = await headersSent({ endpointId: "this-host", principal });
    const value = headers["X-OpenRig-Principal"]!;
    expect(value).toMatch(/^[\x20-\x7e]*$/);
    expect(() => new Headers(headers)).not.toThrow();
    expect(JSON.parse(value)).toEqual(principal);
  });

  it("never sends it to a forwarded endpoint (another instance's id, or none) or a remote target", async () => {
    for (const headers of [
      await headersSent({ direct: true, endpointId: "other-host" }),
      await headersSent({ direct: true }),
      // rig mcp serve --port <forwarded port>: no OPENRIG_URL, an explicit loopback URL that reaches another instance.
      await headersSent({ endpointId: "other-host" }),
      await headersSent({}),
      await headersSent({ remote: true }),
    ]) {
      expect(headers["X-OpenRig-Principal"]).toBeUndefined();
    }
  });

  describe("while the daemon is slow to say which one it is", () => {
    /** The daemon's /healthz answer, which a test may hold or change, and the headers of every other request. */
    let healthz: () => Response | Promise<Response>;
    let sent: Array<{ method: string; headers: Record<string, string> }>;
    let client: DaemonClient;
    const answer = (selfHostId?: string) => Response.json({ status: "ok", ...(selfHostId ? { selfHostId } : {}) });
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0.5); // the retry wait's jitter
      vi.stubEnv("OPENRIG_URL", "");
      sent = [];
      client = new DaemonClient(BASE, { sessionName: "alice@team", principal: PRINCIPAL, fetchImpl: (async (url: string | URL, init?: RequestInit) => {
        if (String(url).endsWith("/healthz")) return healthz();
        sent.push({ method: init?.method ?? "GET", headers: { ...(init?.headers as Record<string, string>) } });
        return Response.json({});
      }) as typeof fetch });
      client.originSelfHostId = "this-host";
    });
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

    it.each([["no direct endpoint", ""], ["a direct endpoint", BASE]])("a write waits for an answer that takes 1.6 s, and keeps its grant (%s)", async (_name, url) => {
      vi.stubEnv("OPENRIG_URL", url);
      healthz = () => new Promise((resolve) => setTimeout(() => resolve(answer("this-host")), 1_600));
      const write = client.post("/api/queue/create", {});
      await vi.advanceTimersByTimeAsync(1_600);
      await write;
      expect(sent.map((request) => request.headers["X-OpenRig-Principal"])).toEqual([JSON.stringify(PRINCIPAL)]);
    });

    it("a write the daemon never confirms is refused after 5 s, unsent, and the next one asks again", async () => {
      healthz = () => new Promise<Response>(() => {});
      const refused = client.post("/api/queue/create", {}).then(() => null, (err: unknown) => err);
      await vi.advanceTimersByTimeAsync(5_000);
      const err = await refused;
      expect(String(err)).toContain("Nothing was sent");
      expect(requestMayHaveArrived(err)).toBe(false);
      expect(sent).toEqual([]);

      healthz = () => answer("this-host");
      await client.post("/api/queue/create", {});
      expect(sent.map((request) => request.headers["X-OpenRig-Principal"])).toEqual([JSON.stringify(PRINCIPAL)]);
    });

    const refusedConnection = () => Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }));

    it("a write rides over a restart as any request does, and goes with its grant once the daemon is back", async () => {
      healthz = refusedConnection;
      const write = client.post("/api/queue/create", {});
      setTimeout(() => { healthz = () => answer("this-host"); }, 700);
      await vi.advanceTimersByTimeAsync(5_000);
      await write;
      expect(sent.map((request) => request.headers["X-OpenRig-Principal"])).toEqual([JSON.stringify(PRINCIPAL)]);
    });

    it("a write to a daemon that stays down fails as any request does: not connected, never unconfirmed", async () => {
      healthz = refusedConnection;
      const failed = client.post("/api/queue/create", {}).then(() => null, (err: unknown) => err);
      await vi.advanceTimersByTimeAsync(6_000);
      const err = await failed;
      expect(err).toBeInstanceOf(DaemonConnectionError);
      expect((err as DaemonConnectionError).causeCode).toBe("ECONNREFUSED");
      expect(sent).toEqual([]);
    });

    it("a refused write says what the daemon's /healthz answered", async () => {
      healthz = () => new Response(null, { status: 404 });
      await expect(client.post("/api/queue/create", {})).rejects.toThrow(/HTTP 404/);
    });

    it("a read waits 1 s, and a write that starts beside it still gets its own 5 s", async () => {
      healthz = () => new Promise((resolve) => setTimeout(() => resolve(answer("this-host")), 1_600));
      const read = client.get("/api/queue/list");
      const write = client.post("/api/queue/create", {});
      await vi.advanceTimersByTimeAsync(1_000);
      await read;
      expect(sent.map(({ method }) => method)).toEqual(["GET"]);
      await vi.advanceTimersByTimeAsync(600);
      await write;
      expect(sent.map(({ method, headers }) => [method, headers["X-OpenRig-Principal"]])).toEqual([["GET", undefined], ["POST", JSON.stringify(PRINCIPAL)]]);
    });

    it("a read goes ahead without the grant, and the write after it still asks", async () => {
      healthz = () => new Response(null, { status: 503 });
      await client.get("/api/queue/list");
      healthz = () => answer("this-host");
      await client.post("/api/queue/create", {});
      expect(sent.map(({ method, headers }) => [method, headers["X-OpenRig-Principal"]])).toEqual([["GET", undefined], ["POST", JSON.stringify(PRINCIPAL)]]);
    });

    it.each(["other-host", undefined])("a write to a daemon that answers as another one (%s) goes ahead without the grant, asked once", async (id) => {
      let asked = 0;
      healthz = () => { asked++; return answer(id); };
      await client.post("/api/queue/create", {});
      await client.post("/api/queue/create", {});
      expect(sent.map((request) => request.headers["X-OpenRig-Principal"])).toEqual([undefined, undefined]);
      expect(asked).toBe(1);
    });

    // JSON that is no health answer, or an id no host can have: it shows neither this host's daemon nor another one.
    const unusable = [null, 7, "this-host", [], { selfHostId: null }, { selfHostId: 7 }, { selfHostId: "" }, { selfHostId: "../other" }, {}, { error: "busy" }, { ok: true }];
    it.each(unusable.flatMap((body) => ["", BASE].map((url) => ({ body, url }))))("a write is refused, unsent, after an unusable answer, and the next one asks again ($body, $url)", async ({ body, url }) => {
      vi.stubEnv("OPENRIG_URL", url);
      healthz = () => Response.json(body);
      const err = await client.post("/api/queue/create", {}).then(() => null, (e: unknown) => e);
      expect(String(err)).toContain("Nothing was sent");
      expect(requestMayHaveArrived(err)).toBe(false);
      expect(sent).toEqual([]);
      healthz = () => answer("this-host");
      await client.post("/api/queue/create", {});
      expect(sent.map((request) => request.headers["X-OpenRig-Principal"])).toEqual([JSON.stringify(PRINCIPAL)]);
    });

    it.each([["no direct endpoint", ""], ["a direct endpoint", BASE]])("a write is refused while this host's own id can't be read, and a read goes ahead without the grant (%s)", async (_name, url) => {
      vi.stubEnv("OPENRIG_URL", url);
      vi.spyOn(console, "error").mockImplementation(() => {});
      healthz = () => answer("other-host");
      client.originSelfHostId = undefined;
      fs.writeFileSync(path.join(home, "openrig.sqlite"), "not a database");
      await expect(client.post("/api/queue/create", {})).rejects.toThrow(/own host id couldn't be read.*Nothing was sent/s);
      await client.get("/api/queue/list");
      await client.get("/api/queue/list");
      expect(sent.map(({ method, headers }) => [method, headers["X-OpenRig-Principal"]])).toEqual([["GET", undefined], ["GET", undefined]]);
      expect(vi.mocked(console.error).mock.calls.length).toBe(url ? 1 : 0);
    });

    it.each([["no direct endpoint", ""], ["a direct endpoint", BASE]])("a write from a home that never held a daemon goes ahead without the grant: the daemon it reaches is another's (%s)", async (_name, url) => {
      vi.stubEnv("OPENRIG_URL", url);
      vi.stubEnv("OPENRIG_DB", "");
      vi.spyOn(console, "error").mockImplementation(() => {});
      healthz = () => answer("other-host");
      client.originSelfHostId = undefined;
      await client.post("/api/queue/create", {});
      expect(sent.map((request) => request.headers["X-OpenRig-Principal"])).toEqual([undefined]);
      // A launch record means a daemon ran here, so its id is unread, not absent.
      fs.writeFileSync(path.join(home, "daemon.json"), "{}");
      const next = new DaemonClient(BASE, { sessionName: "alice@team", principal: PRINCIPAL, fetchImpl: (async () => { throw new Error("nothing is asked"); }) as typeof fetch });
      await expect(next.post("/api/queue/create", {})).rejects.toThrow(/Nothing was sent/);
    });

    it("a write to a remote target goes ahead without the grant although this host's own id can't be read", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      client.originSelfHostId = undefined;
      client.remoteTarget = true;
      await client.post("/api/queue/create", {});
      expect(sent.map((request) => request.headers["X-OpenRig-Principal"])).toEqual([undefined]);
    });

    it.each([["no direct endpoint", ""], ["a direct endpoint", BASE]])("a write goes ahead without the grant when an older daemon's health answer names no id (%s)", async (_name, url) => {
      vi.stubEnv("OPENRIG_URL", url);
      healthz = () => Response.json({ status: "ok" });
      await client.post("/api/queue/create", {});
      expect(sent.map((request) => request.headers["X-OpenRig-Principal"])).toEqual([undefined]);
    });

    it("a caller that gives up ends the wait", async () => {
      healthz = () => new Promise<Response>(() => {});
      const caller = new AbortController();
      const write = client.post("/api/queue/create", {}, { signal: caller.signal }).then(() => null, (err: unknown) => err);
      await vi.advanceTimersByTimeAsync(100);
      caller.abort();
      expect(await write).toBeInstanceOf(Error);
      expect(sent).toEqual([]);
    });
  });
});
