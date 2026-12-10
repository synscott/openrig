// Stands in for a host whose wall clock is stepped while its monotonic clock runs smoothly, as on WSL2, whose guest clock
// runs slow and is caught up about 2.3 s every 32 s (measured 2026-12-10). From OPENRIG_TEST_WALL_STEP_START (process.hrtime
// in ms, shared by every process on the host), Date reads OPENRIG_TEST_WALL_STEP_MS later every OPENRIG_TEST_WALL_STEP_EVERY_MS
// of monotonic time. File times read through statSync step with it, by the steps taken when the file was written, because on
// such a host the kernel stamps files from the same wall clock. Timers and performance.now() are left alone, as on such a
// host. Load it before scaled-clock.cjs, so the scaled clock sees the stepped wall clock as a stepped host's processes do.
const start = Number(process.env.OPENRIG_TEST_WALL_STEP_START);
const step = Number(process.env.OPENRIG_TEST_WALL_STEP_MS);
const every = Number(process.env.OPENRIG_TEST_WALL_STEP_EVERY_MS);
if (Number.isFinite(start) && step > 0 && every > 0) {
  const RealDate = Date;
  const monoNow = () => Number(process.hrtime.bigint()) / 1e6;
  const stepsAt = (mono) => (mono > start ? Math.floor((mono - start) / every) * step : 0);
  const stepped = () => RealDate.now() + stepsAt(monoNow());
  const fs = require("node:fs");
  const realStatSync = fs.statSync;
  fs.statSync = function (...args) {
    const stats = realStatSync.apply(this, args);
    if (stats && typeof stats.mtimeMs === "number") {
      const mono = monoNow();
      const wall = RealDate.now();
      for (const key of ["atimeMs", "mtimeMs", "ctimeMs", "birthtimeMs"]) stats[key] += stepsAt(mono - (wall - stats[key]));
    }
    return stats;
  };
  globalThis.Date = class extends RealDate {
    constructor(...args) { if (args.length === 0) super(stepped()); else super(...args); }
    static now() { return stepped(); }
  };
}
