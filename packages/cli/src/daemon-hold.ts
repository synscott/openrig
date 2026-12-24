import path from "node:path";
import type { LifecycleDeps } from "./daemon-lifecycle.js";
import { OPENRIG_HOME } from "./openrig-compat.js";

/** The daemon was stopped for maintenance (an install, a restore) and must stay down until whoever did that starts it.
 *  Kept as a file in this home, because nothing else runs while the daemon is down. */
export interface DaemonHold {
  since: string;
  /** The seat that stopped it, when a seat did. */
  by?: string;
}

const SCHEMA = "openrig.daemon-hold/v1";
type HoldFiles = Pick<LifecycleDeps, "readFile" | "writeFile" | "removeFile" | "homeDir">;
const holdFile = (deps: HoldFiles): string => path.join(deps.homeDir ?? OPENRIG_HOME, "daemon-hold.json");

export function readHold(deps: HoldFiles): DaemonHold | undefined {
  try {
    const hold = JSON.parse(deps.readFile(holdFile(deps)) ?? "null") as { schema?: unknown; since?: unknown; by?: unknown } | null;
    if (hold?.schema !== SCHEMA || typeof hold.since !== "string") return undefined;
    return { since: hold.since, ...(typeof hold.by === "string" ? { by: hold.by } : {}) };
  } catch {
    return undefined;
  }
}

/** Keeps a hold that is already there: it says since when. Returns whether this call placed one. */
export function placeHold(deps: HoldFiles, by: string | undefined): boolean {
  if (readHold(deps)) return false;
  deps.writeFile(holdFile(deps), JSON.stringify({ schema: SCHEMA, since: new Date().toISOString(), ...(by ? { by } : {}) }) + "\n");
  return true;
}

export function clearHold(deps: HoldFiles): void {
  if (readHold(deps)) deps.removeFile(holdFile(deps));
}

/** What every command says while the hold is there: the fact, and what to do instead of starting the daemon. */
export function holdMessage(hold: DaemonHold): { fact: string; action: string } {
  return {
    fact: `The daemon is stopped for maintenance since ${hold.since}${hold.by ? `, by ${hold.by}` : ""}.`,
    action: "Wait, then try again; don't start it yourself. Whoever does the maintenance ends it with 'rig daemon start' (from a seat: 'rig daemon start --end-maintenance').",
  };
}
