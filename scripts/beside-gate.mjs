#!/usr/bin/env node
// Fork only. Stops heavy work from starting beside a running gate: extra load has turned gates red (2026-12-23).
//   node scripts/beside-gate.mjs <who asks> [command...]
// Exit 0: go ahead. Exit 3: a gate holds the lane, don't start. A command that names one to three test files only gets a
// warning. OPENRIG_BESIDE_GATE=1 goes ahead without asking; gate-clean-env.sh sets it for what the gate itself runs.
import { connect } from "node:net";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GATE_LANE_PORT } from "./gate-lane-lock.mjs";

const STOP = 3;
const [who = "beside-gate", ...command] = process.argv.slice(2);

/** The lane's lock is a bound port, and its holder closes every local probe at once. */
const laneHeld = () => new Promise((resolve) => {
  const socket = connect({ host: "127.0.0.1", port: GATE_LANE_PORT });
  const done = (held) => { socket.destroy(); resolve(held); };
  socket.setTimeout(2_000, () => done(true));
  socket.once("connect", () => done(true));
  socket.once("error", (error) => done(error.code === "ECONNRESET"));
});

/** Where the gate runs, for the message only. A gate started by gate-clean-env.sh has its own temporary folder. */
function holder() {
  const root = process.env.OPENRIG_GATE_TMP_ROOT || "/dev/shm";
  let folders = [];
  try { folders = readdirSync(root).filter((name) => name.startsWith("openrig-gate.")).map((name) => join(root, name)); } catch { /* no such root */ }
  for (const folder of [...folders, tmpdir()]) {
    try {
      const { pid, startedAt } = JSON.parse(readFileSync(join(folder, "openrig-gate", "gate-lane.holder.json"), "utf8"));
      return ` in ${readlinkSync(`/proc/${pid}/cwd`)}, since ${startedAt}`;
    } catch { /* not this one, or its process is gone */ }
  }
  return "";
}

const words = command.join(" ").split(/[\s"']+/);
const testFiles = words.filter((word) => /\.test\.[cm]?[jt]sx?$/.test(word));
const narrow = testFiles.length >= 1 && testFiles.length <= 3 && !testFiles.some((file) => file.includes("*"));

if (process.env.OPENRIG_BESIDE_GATE !== "1" && await laneHeld()) {
  console.error(`${who}: a gate is running${holder()} (it holds port ${GATE_LANE_PORT}).`);
  if (narrow) {
    console.error(`${who}: running these test files beside it. Extra load can turn that gate red, so keep it short.`);
  } else {
    console.error(`${who}: NOT STARTED, because extra load can turn that gate red. Wait for it to end, or set OPENRIG_BESIDE_GATE=1 to start anyway.`);
    process.exitCode = STOP;
  }
}
