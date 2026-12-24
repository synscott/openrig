import net from "node:net";
import { allowFetchTarget } from "../../../cli/test/fetch-guard.js";

// A test picks a port, closes it, and something else listens on it seconds later. In between nobody owns the port. One
// from the system's own range (32768 and up on Linux, 49152 and up on macOS) can go to any outgoing connection or
// `listen(0)` meanwhile, so these come from below it, and each Vitest worker has a stretch to itself.
const FIRST_PORT = 20_000, PORTS_PER_WORKER = 400, WORKERS = 30; // up to 31999
const taken = new Set<number>();
let next = Math.floor(Math.random() * PORTS_PER_WORKER); // two test runs side by side share the stretches

const isFree = (port: number) => new Promise<boolean>((resolve, reject) => {
  const probe = net.createServer();
  probe.once("error", (error: NodeJS.ErrnoException) => error.code === "EADDRINUSE" ? resolve(false) : reject(error));
  probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
});

/** A port on 127.0.0.1 that is free now and that this test file hasn't been given before. The fetch guard lets requests
 *  to it through, as it does for the system's own range. */
export async function findFreePort(): Promise<number> {
  const first = FIRST_PORT + (Number(process.env.VITEST_POOL_ID ?? 0) % WORKERS) * PORTS_PER_WORKER;
  for (let tries = 0; tries < PORTS_PER_WORKER; tries++) {
    const port = first + next++ % PORTS_PER_WORKER;
    if (taken.has(port)) continue;
    taken.add(port);
    if (!await isFree(port)) continue;
    allowFetchTarget(`http://127.0.0.1:${port}`);
    allowFetchTarget(`http://localhost:${port}`);
    return port;
  }
  throw new Error(`no free port left between ${first} and ${first + PORTS_PER_WORKER - 1}`);
}

/** A daemon start that failed because something else listens on its port: worth one more try on another port. */
export const portWasTaken = (output: string): boolean => output.includes("EADDRINUSE");
