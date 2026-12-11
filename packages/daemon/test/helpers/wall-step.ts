import { resolve } from "node:path";
import { vi } from "vitest";

// A host whose wall clock is stepped while its monotonic clock runs smoothly, for tests of code that must not time its
// waits or durations on Date.now(). WSL2's guest clock runs slow and is caught up by about 2.3 s every 32 s (measured
// 2026-12-10), so such a wait ends early and such a duration reads long there.

/** The fixture that steps Date, and file times read through statSync, in a process that loads it (node --require). */
export const WALL_STEP = resolve(__dirname, "../fixtures/clock/wall-step.cjs");

export type ClockEnv = { args: string[]; env: NodeJS.ProcessEnv };

/** The monotonic clock every process on the host shares (process.hrtime), in ms. */
export const monoNowMs = (): number => Number(process.hrtime.bigint()) / 1e6;

/** --pass-env flags for each named variable, once each (the runner conformance check's way of passing a variable on). */
export const passEnv = (...names: string[]): string[] => [...new Set(names)].flatMap((name) => ["--pass-env", name]);

/** The environment that steps the wall clock `stepMs` forward every `everyMs` of monotonic time, from now, in every process
 *  started with it (NODE_OPTIONS loads WALL_STEP), with the conformance check's --pass-env flags that carry it on. */
export function wallStep(stepMs: number, everyMs: number): ClockEnv {
  return {
    args: passEnv("NODE_OPTIONS", "OPENRIG_TEST_WALL_STEP_START", "OPENRIG_TEST_WALL_STEP_MS", "OPENRIG_TEST_WALL_STEP_EVERY_MS"),
    env: { ...process.env, NODE_OPTIONS: `--require ${JSON.stringify(WALL_STEP)}`, OPENRIG_TEST_WALL_STEP_START: String(monoNowMs()),
      OPENRIG_TEST_WALL_STEP_MS: String(stepMs), OPENRIG_TEST_WALL_STEP_EVERY_MS: String(everyMs) },
  };
}

/** Steps Date (Date.now() and new Date()) in this process, as WALL_STEP steps it in child processes; timers and
 *  performance.now() run on. Each step() moves the wall clock `stepMs` further ahead. Undo with vi.unstubAllGlobals(). */
export function stepWallClockInProcess(stepMs = 2_300): { step: () => void } {
  const RealDate = Date;
  let offsetMs = 0;
  vi.stubGlobal("Date", class extends RealDate {
    constructor(...args: unknown[]) { if (args.length === 0) super(RealDate.now() + offsetMs); else super(...(args as [number])); }
    static override now() { return RealDate.now() + offsetMs; }
  });
  return { step: () => { offsetMs += stepMs; } };
}
