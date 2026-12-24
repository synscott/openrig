// The daemon asks its compaction enforcer whether a seat still owes a restore before the hook bridge hands it a wake. The
// enforcer reads what an earlier daemon recorded only when something first asks about that seat.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createDaemon } from "../src/startup.js";

/** A running Claude seat in its own folder; with `owes`, its last daemon stopped with the restore request still owed. */
function seat(db: ReturnType<typeof createDb>, rigId: string, root: string, name: string, owes: boolean) {
  const cwd = join(root, name);
  const node = new RigRepository(db).addNode(rigId, `dev.${name}`, { runtime: "claude-code", cwd });
  const registry = new SessionRegistry(db), sessionName = `dev-${name}@team`;
  registry.updateStatus(registry.registerSession(node.id, sessionName).id, "running");
  registry.updateBinding(node.id, { tmuxSession: sessionName, tmuxPane: "%1" });
  const occupant = registry.currentOccupantTenure(node.id)!.generationUuid;
  const attempt = join(cwd, ".openrig", "compaction", "preparation", sessionName, "attempt-1");
  mkdirSync(attempt, { recursive: true });
  if (owes) writeFileSync(join(attempt, "COMPACTION-STATE.json"), JSON.stringify({ daemon: "the-previous-daemon", attemptId: "attempt-1",
    session: sessionName, occupantGeneration: occupant, mode: "automatic", phase: "restore_prompt", delivery: "delivered", deadlineAt: null, sends: 1,
    mapPath: join(attempt, "RESTORE-MAP.md"), marker: "marker", compactInstruction: "", preparationRoot: null, updatedAt: Date.now() }));
  return { nodeId: node.id, sessionName, occupant, cwd };
}

describe("the daemon's own wiring", () => {
  it.each(["before anything asked about the seat", "once its record was read"] as const)(
    "a restarted daemon's hook bridge keeps a wake from a seat that still owes its restore (%s)", async when => {
      const root = mkdtempSync(join(tmpdir(), "restore-owed-")), dbPath = join(root, "openrig.sqlite");
      vi.stubEnv("OPENRIG_NO_KERNEL", "1");
      const db = createDb(dbPath); migrate(db, ALL_MIGRATIONS);
      const rig = new RigRepository(db).createRig("team");
      const seats = [seat(db, rig.id, root, "owing", true), seat(db, rig.id, root, "ready", false)];
      db.close();
      let daemon: Awaited<ReturnType<typeof createDaemon>> | undefined;
      try {
        daemon = await createDaemon({ dbPath, tmuxExec: async () => "", cmuxFactory: async () => { throw Error("fixture: no cmux"); } });
        const { hookBridge, compactionEnforcer, queueRepo } = daemon.deps;
        const polled: string[] = [];
        for (const { nodeId, sessionName, occupant, cwd } of seats) {
          const { qitemId } = await queueRepo!.create({ sourceSession: "pm@team", destinationSession: sessionName, body: "the work", nudge: false });
          if (when === "once its record was read") compactionEnforcer!.recoverSeat({ sessionName, cwd, runtime: "claude-code" });
          hookBridge!.setPreference(nodeId, true, "human@team", "wake at turn boundaries");
          const { armId } = hookBridge!.arm({ nodeId, sessionName, generation: occupant, hookEvent: "SessionStart" });
          hookBridge!.deposit({ nodeId, session: sessionName, pane: "%1", occupant } as never, sessionName, "work is waiting", { actorSession: "pm@team", queueWake: true, auditPointer: qitemId }, [`wake-${nodeId}`]);
          polled.push(hookBridge!.poll(nodeId, armId).action);
        }
        expect(polled).toEqual(["wait", "deliver"]);
      } finally {
        daemon?.eventLoopMonitor.stop(); daemon?.contextMonitor.stop(); daemon?.deps.seatActivityService?.stop(); daemon?.db.close();
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
      }
    }, 60_000);
});
