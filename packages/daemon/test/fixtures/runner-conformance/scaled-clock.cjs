// Loaded only by the conformance-check tests that ask for it: node --require into the check, and through NODE_OPTIONS
// (passed on with the check's --pass-env) into the runner double and the fake agent it starts. With OPENRIG_TEST_CLOCK_SCALE
// (a factor above 1), OPENRIG_TEST_CLOCK_EPOCH (a shared start, in wall-clock ms) and OPENRIG_TEST_CLOCK_EPOCH_MONO (the
// same start on the monotonic clock, process.hrtime in ms) all set, the three processes read one clock that runs that many
// times faster: Date counts scaled time from the shared start, performance.now() runs that many times faster too, and every
// timer's delay shrinks by the same factor. Each window the check waits, each beat the double sends and each time the check
// compares then keeps its value in scaled time, so a bound is exactly as strict as in a real run. Only real I/O latency
// counts for more in scaled terms.
// Scaled time is read off the monotonic clock, which every process on the host shares, not off the wall clock: a host's
// wall clock can be stepped (WSL2 steps it about 2.3 s every 32 s), and a step read through this clock would count factor
// times over. File times read through statSync are mapped onto the same clock, so a check that compares a file's mtime
// with a time it logged still compares like with like. Without the variables, nothing changes.
const factor = Number(process.env.OPENRIG_TEST_CLOCK_SCALE);
const epoch = Number(process.env.OPENRIG_TEST_CLOCK_EPOCH);
const monoEpoch = Number(process.env.OPENRIG_TEST_CLOCK_EPOCH_MONO);
if (factor > 1 && Number.isFinite(epoch)) {
  if (!Number.isFinite(monoEpoch)) throw new Error("scaled-clock.cjs: OPENRIG_TEST_CLOCK_EPOCH_MONO is not set (pass it with --pass-env)");
  const RealDate = Date;
  const monoNow = () => Number(process.hrtime.bigint()) / 1e6;
  const scaledNow = () => Math.floor(epoch + (monoNow() - monoEpoch) * factor);
  globalThis.Date = class extends RealDate {
    constructor(...args) { if (args.length === 0) super(scaledNow()); else super(...args); }
    static now() { return scaledNow(); }
  };
  const realPerformanceNow = performance.now.bind(performance);
  performance.now = () => realPerformanceNow() * factor;
  // A file time is a wall-clock time: it's mapped through the wall clock's offset from the monotonic one. The offset is read
  // afresh each time but kept while it moves less than 2 ms, Date.now()'s whole-millisecond rounding, so a file time maps to
  // the same scaled time on every read until the wall clock is stepped.
  let offset = RealDate.now() - monoNow();
  const wallOffset = () => {
    const now = RealDate.now() - monoNow();
    if (Math.abs(now - offset) >= 2) offset = now;
    return offset;
  };
  const fs = require("node:fs");
  const realStatSync = fs.statSync;
  fs.statSync = function (...args) {
    const stats = realStatSync.apply(this, args);
    if (stats && typeof stats.mtimeMs === "number") {
      const shift = wallOffset();
      for (const key of ["atimeMs", "mtimeMs", "ctimeMs", "birthtimeMs"]) stats[key] = epoch + (stats[key] - shift - monoEpoch) * factor;
    }
    return stats;
  };
  const shrink = (ms) => (typeof ms === "number" && ms > 0 ? ms / factor : ms);
  const { setTimeout: realSetTimeout, setInterval: realSetInterval } = globalThis;
  globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, shrink(ms), ...rest);
  globalThis.setInterval = (fn, ms, ...rest) => realSetInterval(fn, shrink(ms), ...rest);
}
