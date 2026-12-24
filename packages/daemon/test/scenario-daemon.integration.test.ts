import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { prepareHermeticEnv, type HermeticScaffold } from "./helpers/hermetic-env.js";
import {
  spawnScenarioDaemon,
  runRig,
  findFreePort,
  type ScenarioDaemon,
} from "./helpers/scenario-daemon.js";

// Slice 51-02 — the forced-local daemon SPAWN (the last hermetic-helper unit).
// Integration: the helper spawns a REAL scenario-local daemon (the built `rig`
// bin) under the scrubbed scratch env, the shipped `rig ps --json` read works
// against it, and stop() tears it down. This is the foundation of proof item 2
// (live round-trip) proven at a real process boundary — the whole point of the
// fail-closed helper (a direct method call would not be a transport proof).
//
// Contention note: spawns a real daemon (seconds); a free port avoids collisions.
// Under heavy fleet load the start/healthz wait can be slow — bounded by timeout.

const HERE = dirname(fileURLToPath(import.meta.url));
const RIG_BIN = resolve(HERE, "../../cli/dist/bin-wrapper.js");

function realBaseEnv() {
  return { HOME: process.env.HOME, PATH: process.env.PATH, TERM: "xterm" };
}

describe("scenario-daemon forced-local spawn (integration)", () => {
  let scaffold: HermeticScaffold | undefined;
  let daemon: ScenarioDaemon | undefined;

  afterEach(async () => {
    if (daemon) await daemon.stop().catch(() => {});
    else if (scaffold) scaffold.cleanup();
    daemon = undefined;
    scaffold = undefined;
  });

  it("findFreePort gives each call its own port, below the system's range and free", async () => {
    const first = await findFreePort();
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(first + 1, "127.0.0.1", resolve).once("error", () => resolve()));
    try {
      const ports = [first, await findFreePort(), await findFreePort()];
      expect(new Set(ports).size).toBe(3);
      expect(ports).not.toContain(first + 1); // in use: by the holder, or by whoever had it first
      for (const port of ports) expect(port).toSatisfy((p: number) => p >= 20_000 && p < 32_768);
    } finally {
      await new Promise((resolve) => holder.close(resolve));
    }
  });

  it.each([
    ["once: starts on another port", 1, undefined, 2],
    ["twice: gives up", 2, undefined, 2],
    ["once, on a port the test chose: gives up", 1, 25_000, 1],
  ] as const)("a start whose port someone else took %s", async (_what, failures, port, starts) => {
    scaffold = prepareHermeticEnv({ baseEnv: realBaseEnv() });
    const dir = mkdtempSync(join(tmpdir(), "rig-stub-"));
    try {
      const log = join(dir, "starts"), rigBin = join(dir, "rig.mjs");
      writeFileSync(log, "");
      writeFileSync(rigBin, `import fs from "node:fs";
        const [, verb, , port] = process.argv.slice(2);
        if (verb === "start") {
          fs.appendFileSync(${JSON.stringify(log)}, port + "\\n");
          if (fs.readFileSync(${JSON.stringify(log)}, "utf8").trim().split("\\n").length <= ${failures}) {
            console.error("OPENRIG_LISTEN_FAILED EADDRINUSE 127.0.0.1:" + port);
            process.exit(1);
          }
        }`);
      const result = await spawnScenarioDaemon(scaffold, { rigBin, ...(port ? { port } : {}) }).catch((error: Error) => error);
      const tried = readFileSync(log, "utf8").trim().split("\n");
      expect(tried).toHaveLength(starts);
      expect(new Set(tried).size).toBe(starts);
      if (failures < starts) expect(result).toMatchObject({ port: Number(tried[1]), baseUrl: `http://127.0.0.1:${tried[1]}` });
      else expect((result as Error).message).toContain("EADDRINUSE");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names the missing CLI build instead of a Node module error when the rig bin is absent", async () => {
    scaffold = prepareHermeticEnv({ baseEnv: realBaseEnv() });
    const missing = resolve(HERE, "../../cli/dist/no-such-bin-wrapper.js");
    await expect(spawnScenarioDaemon(scaffold, { rigBin: missing })).rejects.toThrow(
      /the rig CLI is not built at .*no-such-bin-wrapper\.js\. Run `npm run build`/,
    );
  });

  it("spawns a real forced-local daemon, serves the ps read, and tears it down", async () => {
    scaffold = prepareHermeticEnv({ baseEnv: realBaseEnv() });
    daemon = await spawnScenarioDaemon(scaffold, { rigBin: RIG_BIN });

    // /healthz is up on the helper's OWN daemon
    const health = await fetch(`${daemon.baseUrl}/healthz`);
    expect(health.ok).toBe(true);

    // the shipped read works against the scenario-local daemon (bare array = empty rig set)
    const ps = await runRig(["ps", "--json"], daemon.readEnv, RIG_BIN);
    expect(ps.code).toBe(0);
    const parsed = JSON.parse(ps.stdout);
    expect(Array.isArray(parsed)).toBe(true);

    // teardown: the daemon is gone (connection refused), scaffold removed
    const baseUrl = daemon.baseUrl;
    await daemon.stop();
    daemon = undefined;
    await expect(fetch(`${baseUrl}/healthz`)).rejects.toThrow();
  }, 60_000);

  it("readEnv points at the helper's own daemon, never a foreign target", async () => {
    scaffold = prepareHermeticEnv({ baseEnv: realBaseEnv() });
    daemon = await spawnScenarioDaemon(scaffold, { rigBin: RIG_BIN });
    expect(daemon.readEnv.OPENRIG_URL).toBe(daemon.baseUrl);
    expect(daemon.baseUrl).toContain("127.0.0.1");
  }, 60_000);

  // Proof item 8 (the daemon-lifecycle A1 verb): sigterm kills the scenario-local
  // daemon; restart re-spawns it through the SAME guarantees (same port/scratch).
  it("daemon sigterm kills the scenario-local daemon (healthz refused)", async () => {
    scaffold = prepareHermeticEnv({ baseEnv: realBaseEnv() });
    daemon = await spawnScenarioDaemon(scaffold, { rigBin: RIG_BIN });
    expect((await fetch(`${daemon.baseUrl}/healthz`)).ok).toBe(true);
    await daemon.sigterm();
    await expect(fetch(`${daemon.baseUrl}/healthz`)).rejects.toThrow();
  }, 60_000);

  it("daemon restart re-spawns the scenario-local daemon on the same port/scratch", async () => {
    scaffold = prepareHermeticEnv({ baseEnv: realBaseEnv() });
    daemon = await spawnScenarioDaemon(scaffold, { rigBin: RIG_BIN });
    const beforePort = daemon.port;
    await daemon.restart();
    // back up on the SAME port (re-spawn through the same env guarantees)
    expect(daemon.port).toBe(beforePort);
    const health = await fetch(`${daemon.baseUrl}/healthz`);
    expect(health.ok).toBe(true);
    // the shipped read still works against the re-spawned daemon
    const ps = await runRig(["ps", "--json"], daemon.readEnv, RIG_BIN);
    expect(ps.code).toBe(0);
    expect(Array.isArray(JSON.parse(ps.stdout))).toBe(true);
  }, 60_000);
});
