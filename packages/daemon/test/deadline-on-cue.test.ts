import { afterEach, describe, expect, it, vi } from "vitest";
import { deadlineOnCue } from "./helpers/deadline-on-cue.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("deadlineOnCue", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("holds the deadline past its length, then lets it run for its full time from the cue", async () => {
    const deadline = deadlineOnCue(100);
    const fired = vi.fn();
    setTimeout(fired, 100, "late");
    await sleep(250);
    expect(fired).not.toHaveBeenCalled();
    expect(deadline.held()).toBe(1);

    const cue = Date.now();
    deadline.start();
    expect(deadline.held()).toBe(0);
    await vi.waitFor(() => expect(fired).toHaveBeenCalledWith("late"), { timeout: 10_000, interval: 5 });
    expect(Date.now() - cue).toBeGreaterThanOrEqual(98);
  });

  it("stops performance.now() while held and carries on from there", async () => {
    const deadline = deadlineOnCue(100);
    const before = performance.now();
    await sleep(150);
    expect(performance.now()).toBe(before);
    deadline.start();
    await sleep(20);
    expect(performance.now()).toBeGreaterThan(before);
  });

  it("stops performance.now() again for a deadline armed after the cue, until that one is cleared", async () => {
    const deadline = deadlineOnCue(100);
    deadline.start();
    const second = setTimeout(() => {}, 100);
    const before = performance.now();
    await sleep(150);
    expect(performance.now()).toBe(before);
    clearTimeout(second);
    await sleep(20);
    expect(performance.now()).toBeGreaterThan(before);
  });

  it("holds what is left of the deadline too, and leaves other timers alone", async () => {
    const deadline = deadlineOnCue(100);
    const other = vi.fn();
    setTimeout(() => {}, 90);
    setTimeout(other, 80);
    expect(deadline.held()).toBe(1);
    await vi.waitFor(() => expect(other).toHaveBeenCalled(), { timeout: 10_000 });
  });

  it.each([
    ["while it is held", (_d: ReturnType<typeof deadlineOnCue>) => {}],
    ["after the cue", (d: ReturnType<typeof deadlineOnCue>) => d.start()],
    ["after release()", (d: ReturnType<typeof deadlineOnCue>) => d.release()],
    ["after the cue and restoreAllMocks()", (d: ReturnType<typeof deadlineOnCue>) => { d.start(); vi.restoreAllMocks(); }],
  ])("a deadline cleared %s never fires", async (_when, before) => {
    const deadline = deadlineOnCue(100);
    const fired = vi.fn();
    const handle = setTimeout(fired, 100);
    before(deadline);
    clearTimeout(handle);
    deadline.start();
    await sleep(250);
    expect(fired).not.toHaveBeenCalled();
  });
});
