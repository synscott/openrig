import { randomUUID } from "node:crypto";
import path from "node:path";
import type { LifecycleDeps } from "./daemon-lifecycle.js";
import { OPENRIG_HOME } from "./openrig-compat.js";

/** The daemon was stopped for maintenance (an install, a restore) and must stay down until whoever did that starts it.
 *  Kept as a file in this home, because nothing else runs while the daemon is down. */
export interface DaemonHold {
  /** Absent when the hold's file is there but can't be read as one: the daemon is held all the same. */
  since?: string;
  /** The seat that stopped it, when a seat did. */
  by?: string;
  /** The stop for maintenance that placed or last confirmed it. */
  mark?: string;
}

const SCHEMA = "openrig.daemon-hold/v1";
type HoldFiles = Pick<LifecycleDeps, "readFile" | "writeFile" | "removeFile" | "exists" | "homeDir">;
const holdFile = (deps: HoldFiles): string => path.join(deps.homeDir ?? OPENRIG_HOME, "daemon-hold.json");

export function readHold(deps: HoldFiles): DaemonHold | undefined {
  const file = holdFile(deps);
  const raw = deps.readFile(file);
  if (raw === null && !deps.exists(file)) return undefined;
  try {
    const hold = JSON.parse(raw ?? "null") as { schema?: unknown; since?: unknown; by?: unknown; mark?: unknown } | null;
    if (hold?.schema !== SCHEMA || typeof hold.since !== "string") return {};
    return { since: hold.since, ...(typeof hold.by === "string" ? { by: hold.by } : {}), ...(typeof hold.mark === "string" ? { mark: hold.mark } : {}) };
  } catch {
    return {};
  }
}

export const sameHold = (a: DaemonHold | undefined, b: DaemonHold | undefined): boolean =>
  !!a === !!b && a?.since === b?.since && a?.by === b?.by && a?.mark === b?.mark;

/** A hold that is already there keeps since when and by whom, under a new mark: a command that read it before can't end it
 *  for this stop too. */
export function placeHold(deps: HoldFiles, by: string | undefined): void {
  const there = readHold(deps);
  const { since, by: holder } = there?.since === undefined ? { since: new Date().toISOString(), by } : there;
  deps.writeFile(holdFile(deps), JSON.stringify({ schema: SCHEMA, since, ...(holder ? { by: holder } : {}), mark: randomUUID() }) + "\n");
}

/** Ends `known`, the hold a start read before it acted. One placed since is another maintenance's and stays. Only a start ends
 *  a hold, as the launch lock's owner, so that no stop for maintenance places one between the comparison and the removal. Throws when its file can't be removed. */
export function clearHold(deps: HoldFiles, known: DaemonHold | undefined): void {
  if (!known || !sameHold(readHold(deps), known)) return;
  deps.removeFile(holdFile(deps));
  if (readHold(deps)) throw new Error(`${holdFile(deps)} couldn't be removed.`);
}

/** What every command says while the hold is there: the fact, and what to do instead of starting the daemon. */
export function holdMessage(hold: DaemonHold): { fact: string; action: string } {
  return {
    fact: hold.since === undefined ? "The daemon is held for maintenance, but its daemon-hold.json can't be read, so it isn't known since when."
      : `The daemon is stopped for maintenance since ${hold.since}${hold.by ? `, by ${hold.by}` : ""}.`,
    action: "Wait, then try again; don't start it yourself. Whoever does the maintenance ends it with 'rig daemon start' (from a seat: 'rig daemon start --end-maintenance').",
  };
}
