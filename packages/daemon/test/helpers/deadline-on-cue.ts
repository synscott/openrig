import { vi } from "vitest";

/** Holds a short deadline until the test gives the cue, so a slow machine can't spend it on the setup before the thing
 *  the deadline is meant to cut off. A timer counts as this deadline when it asks for `ms` or a little less (code that
 *  arms what is left of a budget). `performance.now()` stands still until the first cue, and whenever one is held after it.
 *  start(): each held timer now runs for its own full time. Timers armed later are held again, until the next start().
 *  Undone by vi.restoreAllMocks(); release() undoes it earlier. */
export function deadlineOnCue(ms: number): { start(): void; release(): void; held(): number } {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const realNow = performance.now.bind(performance);
  const waiting = new Map<NodeJS.Timeout, () => void>();
  let stoodStill = 0;
  let since: number | null = realNow();
  let cued = false;
  const resume = () => { if (since !== null) { stoodStill += realNow() - since; since = null; } };

  const now = vi.spyOn(performance, "now").mockImplementation(() => (since ?? realNow()) - stoodStill);
  const set = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (delay === undefined || delay > ms || delay <= ms * 0.8) return realSet(fn, delay, ...args);
    // While held, the timer does nothing when it fires. refresh() then runs the same timer for its full time, so the
    // code under test can still clear it, also after release().
    since ??= realNow();
    let started = false;
    const handle = realSet(() => { if (started) fn(...args); }, delay);
    waiting.set(handle, () => { started = true; handle.refresh(); });
    return handle;
  }) as typeof setTimeout);
  const clear = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((handle?: NodeJS.Timeout) => {
    if (handle && waiting.delete(handle) && cued && waiting.size === 0) resume();
    realClear(handle);
  }) as typeof clearTimeout);

  const start = () => {
    cued = true;
    resume();
    for (const [handle, run] of [...waiting]) { waiting.delete(handle); run(); }
  };
  return { start, held: () => waiting.size, release: () => { start(); now.mockRestore(); set.mockRestore(); clear.mockRestore(); } };
}
