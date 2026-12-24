import { afterEach, describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { restoredUsageLimitEvidence } from "../src/routes/activity.js";
import { CODEX_ACTIVITY_RUNG_INVENTORY } from "../src/domain/activity-taxonomy.js";
import { clearRecordedBanner, detectCodexLimitBanner, observeCodexLimitBanner } from "../src/domain/provider/codex-limit-banner.js";
import { codexResetAt } from "../src/domain/provider/codex-limit-reset.js";

// A Codex seat's usage limit ends at the reset its banner states, though an idle seat keeps the banner on screen.
// Times are built in the host's local time, as Codex prints them, so the tests hold in any time zone.

const SEAT = "dev-qa@limit-rig";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

const pane = (reset: string) => `■ You've hit your usage limit. Upgrade to Pro or try again at ${reset}.\n\n› Ask Codex\n`;
const local = (day: number, hour: number, minute = 0, second = 0) => new Date(2026, 11, day, hour, minute, second);

function fixture(start: Date) {
  let now = start;
  clearRecordedBanner(SEAT);
  const db = createFullTestDb();
  cleanups.push(() => db.close());
  const rigs = new RigRepository(db);
  const node = rigs.addNode(rigs.createRig("limit-rig").id, "dev.qa", { runtime: "codex" });
  const sessions = new SessionRegistry(db);
  sessions.updateStatus(sessions.registerSession(node.id, SEAT).id, "running");
  const generation = () => sessions.currentOccupantTenure(node.id)!.generationUuid;
  const store = new AgentActivityStore({ db, eventBus: new EventBus(db), now: () => now,
    resolveOccupantGeneration: () => generation(),
    isRegisteredOccupantGeneration: (id, gen) => sessions.isOccupantGenerationRegistered(id, gen) });
  const newOracle = () => {
    const service = new SeatActivityService({ tmux: { readPaneLastActivity: async () => null }, defaultWindowSeconds: 3,
      now: () => now, restoreUsageLimitEvidence: (seat, runtime) => restoredUsageLimitEvidence(store, seat, runtime) });
    service.declareRungInventory({ seatNodeId: node.id, sessionName: SEAT }, CODEX_ACTIVITY_RUNG_INVENTORY);
    return service;
  };
  let oracle = newOracle();
  return {
    sweep(at: Date, content: string) {
      now = at;
      observeCodexLimitBanner({ store, resolveGeneration: generation, oracle, sessionName: SEAT,
        banner: detectCodexLimitBanner(content), observedAt: at });
    },
    turnStarts(at: Date) {
      now = at;
      expect(store.recordHookEvent({ runtime: "codex", sessionName: SEAT, hookEvent: "UserPromptSubmit",
        generation: generation(), occurredAt: at.toISOString() }).ok).toBe(true);
    },
    async restart(at: Date) {
      now = at;
      clearRecordedBanner(SEAT);
      oracle = newOracle();
      await oracle.pollAllRunningTmuxSeats(db);
    },
    /** What Studio's roster reads: undefined when the seat isn't limited, else the reset (null when unknown). */
    roster: () => oracle.getSeatState(node.id)!.usageLimit?.resetsAt,
    /** What `rig ps` reads as the seat's latest activity reason. */
    reason: () => store.getLatestForNode({ nodeId: node.id, sessionName: SEAT })?.reason,
  };
}

describe("a Codex usage limit's stated reset", () => {
  it.each([
    ["5:04 AM", local(23, 5, 4)],
    ["12:10 PM", local(23, 12, 10)],
    ["Dec 24th, 2026 12:10 AM", local(24, 0, 10)],
    ["Jan 2nd, 2027 3:40 PM", new Date(2027, 0, 2, 15, 40)],
  ])("reads %s as the host's local time", (text, reset) => {
    const f = fixture(local(23, 2, 12));
    f.sweep(local(23, 2, 12), pane(text));
    expect(f.roster()).toBe(reset.toISOString());
    expect(f.reason()).toBe("usage_limit");
  });

  it("reads a time in the hour that the clock shows twice as the later one, and holds the limit until then", () => {
    const zone = process.env.TZ;
    cleanups.push(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
    process.env.TZ = "America/New_York";
    // The clock goes back from 2:00 to 1:00 on November 1st, 2026, at 06:00 UTC.
    const at = (utc: string) => new Date(`2026-11-01T${utc}:00.000Z`);
    expect([at("05:10").getHours(), at("06:10").getHours()]).toEqual([1, 1]);
    const f = fixture(at("06:10"));
    for (const utc of ["06:10", "06:12", "06:45"]) {
      f.sweep(at(utc), pane("1:45 AM"));
      expect(f.roster()).toBe(at("06:45").toISOString());
    }
    f.sweep(at("06:46"), pane("1:45 AM"));
    expect(f.roster()).toBeUndefined();

    for (const [text, utc] of [["12:59 AM", "04:59"], ["1:00 AM", "06:00"], ["1:59 AM", "06:59"], ["2:00 AM", "07:00"]]) {
      expect(codexResetAt(text!, at("04:00"))).toBe(at(utc!).toISOString());
    }
    expect(codexResetAt("2:30 AM", new Date("2026-03-08T12:00:00Z"))).toBe("2026-03-08T07:30:00.000Z");
  });

  it("ends the limit once the stated minute is over, and keeps it ended past midnight and a restart", async () => {
    const f = fixture(local(23, 2, 12));
    f.sweep(local(23, 2, 12), pane("5:04 AM"));
    f.sweep(local(23, 5, 4, 30), pane("5:04 AM"));
    expect(f.roster()).toBe(local(23, 5, 4).toISOString());

    f.sweep(local(23, 5, 5), pane("5:04 AM"));
    expect(f.roster()).toBeUndefined();
    expect(f.reason()).toBe("usage_limit_cleared");

    f.sweep(local(24, 0, 1), pane("5:04 AM"));
    expect(f.roster()).toBeUndefined();
    await f.restart(local(24, 0, 2));
    f.sweep(local(24, 0, 3), pane("5:04 AM"));
    expect(f.roster()).toBeUndefined();
    expect(f.reason()).not.toBe("usage_limit");
  });

  it("holds a new limit after a newer turn, even one that resets at the same time of day", () => {
    const f = fixture(local(23, 2, 12));
    f.sweep(local(23, 2, 12), pane("5:04 AM"));
    f.sweep(local(23, 5, 5), pane("5:04 AM"));
    f.turnStarts(local(24, 3));
    f.sweep(local(24, 3, 1), pane("5:04 AM"));
    expect(f.roster()).toBe(local(24, 5, 4).toISOString());
    expect(f.reason()).toBe("usage_limit");
  });

  it("follows a newer banner that states a later reset", () => {
    const f = fixture(local(23, 2, 12));
    f.sweep(local(23, 2, 12), pane("5:04 AM"));
    f.sweep(local(23, 2, 13), pane("Dec 25th, 2026 9:00 AM"));
    expect(f.roster()).toBe(local(25, 9).toISOString());
  });

  it("keeps the reset across a restart before it", async () => {
    const f = fixture(local(23, 2, 12));
    f.sweep(local(23, 2, 12), pane("5:04 AM"));
    await f.restart(local(23, 3));
    expect(f.roster()).toBe(local(23, 5, 4).toISOString());
  });

  it("ends a limit whose reset passed while the daemon was down, even overnight", async () => {
    const f = fixture(local(23, 2, 12));
    f.sweep(local(23, 2, 12), pane("5:04 AM"));
    await f.restart(local(24, 0, 30));
    f.sweep(local(24, 0, 31), pane("5:04 AM"));
    expect(f.roster()).toBeUndefined();
    expect(f.reason()).toBe("usage_limit_cleared");
  });

  it("doesn't start a limit from a banner first seen after its reset", () => {
    const f = fixture(local(23, 10));
    f.sweep(local(23, 10), pane("5:04 AM"));
    expect(f.roster()).toBeUndefined();
    expect(f.reason()).toBeUndefined();
  });

  it("holds a limit with no readable reset for as long as its banner shows", () => {
    const f = fixture(local(23, 2, 12));
    f.sweep(local(23, 2, 12), pane("5:04 AM UTC"));
    f.sweep(local(24, 12), pane("5:04 AM UTC"));
    expect(f.roster()).toBeNull();
    expect(f.reason()).toBe("usage_limit");
  });
});
