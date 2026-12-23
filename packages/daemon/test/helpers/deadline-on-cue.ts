import { vi } from "vitest";

/** Holds a short deadline until the test gives the cue, so a slow machine can't spend it on the setup before the thing
 *  the deadline is meant to cut off. A timer counts as this deadline when it asks for `ms` or a little less (code that
 *  arms what is left of a budget). `performance.now()` stands still while the deadline is held.
 *  start(): each held timer now runs for its own full time. Timers armed later are held again, until the next start().
 *  Undone by vi.restoreAllMocks(); release() undoes it earlier. */
export function deadlineOnCue(ms: number): { start(): void; release(): void; held(): number } {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const realNow = performance.now.bind(performance);
  const waiting = new Map<NodeJS.Timeout, () => void>();
  const running = new Map<NodeJS.Timeout, NodeJS.Timeout>();
  let stoodStill = 0;
  let since: number | null = realNow();

  const now = vi.spyOn(performance, "now").mockImplementation(() => (since ?? realNow()) - stoodStill);
  const set = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (delay === undefined || delay > ms || delay <= ms * 0.8) return realSet(fn, delay, ...args);
    // The handle the code under test clears or unrefs. It never fires by itself.
    const handle = realSet(() => {}, 2 ** 31 - 1);
    waiting.set(handle, () => {
      running.set(handle, realSet(() => { running.delete(handle); realClear(handle); fn(...args); }, delay));
    });
    return handle;
  }) as typeof setTimeout);
  const clear = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((handle?: NodeJS.Timeout) => {
    if (handle) { waiting.delete(handle); realClear(running.get(handle)); running.delete(handle); }
    realClear(handle);
  }) as typeof clearTimeout);

  const start = () => {
    if (since !== null) { stoodStill += realNow() - since; since = null; }
    for (const [handle, run] of [...waiting]) { waiting.delete(handle); run(); }
  };
  return { start, held: () => waiting.size, release: () => { start(); now.mockRestore(); set.mockRestore(); clear.mockRestore(); } };
}
