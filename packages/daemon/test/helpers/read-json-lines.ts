import { existsSync, readFileSync } from "node:fs";

/** The finished lines of a JSON-lines log another process may still be appending to; none when the file isn't there yet.
 *  A read can see part of a line being written, so what follows the last newline is left for the next read. */
export function readJsonLines<T = Record<string, unknown>>(path: string): T[] {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map((line) => JSON.parse(line) as T);
}
