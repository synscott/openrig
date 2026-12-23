import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readJsonLines } from "./helpers/read-json-lines.js";

describe("readJsonLines", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "read-json-lines-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("leaves a half-written last line for the next read", () => {
    const log = join(dir, "log");
    expect(readJsonLines(log)).toEqual([]);
    writeFileSync(log, '{"n":1}\n{"type":"prompt","mess');
    expect(readJsonLines(log)).toEqual([{ n: 1 }]);
    appendFileSync(log, 'age":"hi"}\n');
    expect(readJsonLines(log)).toEqual([{ n: 1 }, { type: "prompt", message: "hi" }]);
  });

  it("still fails on a finished line that isn't JSON", () => {
    const log = join(dir, "log");
    writeFileSync(log, '{"n":\n');
    expect(() => readJsonLines(log)).toThrow(SyntaxError);
  });
});
