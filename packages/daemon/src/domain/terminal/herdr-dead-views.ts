// Names the earlier copies of a rig view that a Herdr restart brought back as idle shells, once a working view of that rig
// is open. It never closes one: a shell someone used and left at its prompt looks the same as one nobody touched.

import path from "node:path";
import type { HerdrAdapter } from "./herdr-adapter.js";
import { sameIdSet, type RigViewerLedger, type RigViewerRecord } from "./rig-viewer-records.js";
import type { ComposedView, OpenViewResult } from "./terminal-provider.js";
import { planTileLabels } from "./tile-layout.js";

const SHELLS = new Set(["sh", "bash", "dash", "zsh", "fish", "ksh", "mksh", "csh", "tcsh", "elvish", "xonsh", "nu"]);
const INTERACTIVE_FLAGS = new Set(["-l", "-i", "-il", "-li", "--login"]);

/** The pid of a pane's own interactive shell when that shell, and nothing else, is in the foreground. */
function idleShellPid(paneId: string, reply: unknown): number | null {
  const info = reply as { pane_id?: unknown; shell_pid?: unknown; foreground_process_group_id?: unknown; foreground_processes?: unknown } | undefined;
  const pid = info?.shell_pid;
  if (info?.pane_id !== paneId || typeof pid !== "number" || info.foreground_process_group_id !== pid
    || !Array.isArray(info.foreground_processes) || info.foreground_processes.length !== 1) return null;
  const { pid: front, argv } = info.foreground_processes[0] as { pid?: unknown; argv?: unknown };
  if (front !== pid || !Array.isArray(argv) || typeof argv[0] !== "string") return null;
  return SHELLS.has(path.basename(argv[0]).replace(/^-/, "")) && argv.slice(1).every(arg => INTERACTIVE_FLAGS.has(arg)) ? pid : null;
}

/** Whether a recorded view is still exactly what OpenRig opened, with an idle shell in every pane. */
async function onlyIdleShells(adapter: HerdrAdapter, record: RigViewerRecord, space: string): Promise<boolean> {
  const exec = adapter.deps.liveWorkspace?.exec;
  if (!exec || !record.tabLabels) return false;
  const id = { workspace_id: record.workspaceId };
  const workspaces = (await adapter.transport.request("workspace.list", {}))["workspaces"] as Array<{ workspace_id: string; label: string }>;
  if (workspaces.find(ws => ws.workspace_id === record.workspaceId)?.label.replace(/ \(\d+\)$/, "") !== space) return false;
  const tabs = (await adapter.transport.request("tab.list", id))["tabs"] as Array<{ tab_id: string; label: string }>;
  const panes = (await adapter.transport.request("pane.list", id))["panes"] as Array<{ pane_id: string }>;
  // The tab labels carry a random launch token, so a reused workspace id can't match another view's record.
  if (!sameIdSet(tabs.map(tab => tab.tab_id), record.tabIds)
    || !record.tabIds.every((id, index) => tabs.find(tab => tab.tab_id === id)?.label === record.tabLabels![index])
    || !sameIdSet(panes.map(pane => pane.pane_id), record.paneIds)) return false;

  const shells: number[] = [];
  for (const pane of panes) {
    const pid = idleShellPid(pane.pane_id, (await adapter.transport.request("pane.process_info", { pane_id: pane.pane_id }))["process_info"]);
    if (pid === null) return false;
    shells.push(pid);
  }
  // Herdr reports only the foreground; a background or stopped job is a child of the shell.
  const processes = (await exec("/bin/ps", ["-A", "-o", "pid=", "-o", "ppid="])).trim().split("\n").map(line => line.trim().split(/\s+/).map(Number));
  return shells.every(shell => processes.some(([pid]) => pid === shell) && !processes.some(([, parent]) => parent === shell));
}

/**
 * `current` is the workspace that now shows this view working. Says which earlier copies are dead and how to close them, in
 * place of the open's own note that they were kept. Whatever can't be read keeps that note, and the open never fails.
 */
export async function noteDeadRigViews(adapter: HerdrAdapter, ledger: RigViewerLedger, view: ComposedView, current: string, result: OpenViewResult): Promise<OpenViewResult> {
  const { space } = planTileLabels(view, "");
  let notes = result.notes ?? [];
  for (const { record } of await ledger.listForEndpoint(adapter.endpointKey()).catch(() => [])) {
    const id = record.workspaceId;
    if (record.view !== view.id || id === current || !await onlyIdleShells(adapter, record, space).catch(() => false)) continue;
    notes = [...notes.filter(note => !note.startsWith(`Workspace ${id} has `)),
      `Workspace ${id} is an earlier copy of this view: every tile in it is an idle shell with nothing attached. If nobody has used those shells, close it with: ${adapter.closeCommand(id)}`];
  }
  return notes.length ? { ...result, notes } : result;
}
