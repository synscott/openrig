// A Herdr server restart restores a rig view's layout, ids and labels, but a tile that couldn't attach again comes back
// as an idle shell. The next open says which view that is and how to close it, and never closes it. A real
// TerminalService, HerdrAdapter and ownership ledger run over an in-memory Herdr whose replies have the shape of
// Herdr 0.9.5's. These prove what OpenRig reads and decides; they do not prove a live Herdr server's replies.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { beginPrivateTerminalTmux, endPrivateTerminalTmux, privateTerminalTmuxDeps } from "../../../test/terminal-tmux-isolation.js";
import { HerdrAdapter } from "../src/domain/terminal/herdr-adapter.js";
import type { HerdrResult, HerdrTransport } from "../src/domain/terminal/herdr-transport.js";
import { TerminalService } from "../src/domain/terminal/terminal-service.js";

const tmuxRoot = beginPrivateTerminalTmux(tmpdir());
afterAll(() => { endPrivateTerminalTmux(tmuxRoot); });
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const ledgerDir = () => { const dir = mkdtempSync(path.join(tmpdir(), "rig-viewers-")); dirs.push(dir); return dir; };

/** `shell` is the pane's own process; `foreground` is what runs in front of it, `background` a job behind it. */
interface Pane {
  workspace_id: string; tab_id: string; pane_id: string; label: string;
  shell: number; argv: string[]; session?: string; foreground?: string[]; background?: true;
}

function herdr() {
  let workspaces: Array<{ workspace_id: string; label: string }> = [];
  let tabs: Array<{ workspace_id: string; tab_id: string; label: string }> = [];
  let panes: Pane[] = [];
  let focused = "";
  let created = 0;
  let pids = 1000;
  const state = { psFails: false, unreadablePane: "" };
  const child = (pane: Pane) => pane.shell + 1;
  const apply = (node: any, workspace_id: string, tab_id: string): unknown => {
    if (node.type !== "pane") return { ...node, first: apply(node.first, workspace_id, tab_id), second: apply(node.second, workspace_id, tab_id) };
    const session = /'openrig-tile' '([^']+)'/.exec(node.command.join(" "))?.[1];
    const pane_id = `${workspace_id}:p${panes.length + 1}`;
    panes.push({ workspace_id, tab_id, pane_id, label: node.label, shell: pids += 10, argv: node.command, ...(session ? { session, foreground: ["tmux", "attach"] } : {}) });
    return { ...node, pane_id };
  };
  const request = async (method: string, raw: unknown): Promise<HerdrResult> => {
    const params = (raw ?? {}) as Record<string, any>;
    const id = params["workspace_id"];
    switch (method) {
      case "workspace.list": return { type: "workspace_list", workspaces: workspaces.map(ws => ({ ...ws, focused: ws.workspace_id === focused })) };
      case "tab.list": return { type: "tab_list", tabs: tabs.filter(tab => tab.workspace_id === id) };
      case "pane.list": return { type: "pane_list", panes: panes.filter(pane => pane.workspace_id === id).map(({ workspace_id, tab_id, pane_id, label }) => ({ workspace_id, tab_id, pane_id, label })) };
      case "workspace.create": {
        const workspace_id = `w${++created}`;
        workspaces.push({ workspace_id, label: params["label"] });
        tabs.push({ workspace_id, tab_id: `${workspace_id}:t1`, label: "1" });
        return { type: "workspace_created", workspace: { workspace_id }, tab: { tab_id: `${workspace_id}:t1` } };
      }
      case "layout.apply": {
        const tab_id = `${id}:t${tabs.filter(tab => tab.workspace_id === id).length + 1}`;
        tabs.push({ workspace_id: id, tab_id, label: params["tab_label"] });
        return { type: "layout_apply", layout: { workspace_id: id, tab_id, root: apply(params["root"], id, tab_id) } };
      }
      case "tab.focus": {
        const tab = tabs.find(item => item.tab_id === params["tab_id"])!;
        focused = tab.workspace_id;
        return { type: "tab_info", tab: { tab_id: tab.tab_id, workspace_id: tab.workspace_id } };
      }
      case "tab.close": tabs = tabs.filter(tab => tab.tab_id !== params["tab_id"]); return { type: "ok" };
      case "pane.process_info": {
        const pane = panes.find(item => item.pane_id === params["pane_id"]);
        if (!pane || pane.pane_id === state.unreadablePane) throw new Error("herdr error: pane_not_found");
        const front = pane.foreground ? [{ pid: child(pane), name: pane.foreground[0], argv: pane.foreground }] : [{ pid: pane.shell, name: "shell", argv: pane.argv }];
        return { type: "pane_process_info", process_info: { pane_id: pane.pane_id, shell_pid: pane.shell, foreground_process_group_id: front[0]!.pid, foreground_processes: front } };
      }
      default: throw new Error(`unexpected ${method}`);
    }
  };
  const transport: HerdrTransport = { probe: async () => ({ alive: true, version: "0.9.5", protocol: 22 }), request };
  const adapter = new HerdrAdapter({
    transportFactory: () => transport,
    launch: { socketPath: "/tmp/herdr-test.sock" },
    liveWorkspace: {
      herdr: async ([noun, verb, , id]) => JSON.stringify({ result: await request(`${noun}.${verb!.replace("-", "_")}`, noun === "pane" && verb === "process-info" ? { pane_id: id } : { workspace_id: id }) }),
      exec: async (file, args) => {
        if (file === "/bin/sh") return "/usr/bin/tmux\n";
        if (file === "/bin/ps") {
          if (state.psFails) throw new Error("ps failed");
          return ["    1     0", ...panes.flatMap(pane => [`${pane.shell} 1`, ...(pane.foreground || pane.background ? [`${child(pane)} ${pane.shell}`] : [])])].join("\n");
        }
        if (args.includes("list-clients")) return panes.filter(pane => pane.session && pane.foreground).map(pane => `${child(pane)}\t${pane.session}\t0`).join("\n");
        throw new Error(`unexpected exec ${file}`);
      },
    },
  });
  return {
    adapter, state,
    labels: () => Object.fromEntries(workspaces.map(ws => [ws.workspace_id, ws.label])),
    panes: (workspace: string) => panes.filter(pane => pane.workspace_id === workspace),
    rename: (workspace: string, label: string) => { workspaces.find(ws => ws.workspace_id === workspace)!.label = label; },
    addPane: (workspace: string) => { const at = panes.find(pane => pane.workspace_id === workspace)!; panes.push({ ...at, pane_id: `${workspace}:p99`, label: "", shell: pids += 10 }); },
    /** Herdr keeps the layout, ids and labels; each pane is a new shell with nothing in it. */
    restart: () => { panes = panes.map(({ workspace_id, tab_id, pane_id, label }) => ({ workspace_id, tab_id, pane_id, label, shell: pids += 10, argv: ["-bash"] })); },
  };
}

function setup(rigViewersDir = ledgerDir()) {
  const h = herdr();
  const seats = ["lead", "impl", "qa"]; // a 2x2 grid, so one pane is OpenRig's own filler shell
  const service = (dir: string) => new TerminalService({
    ...privateTerminalTmuxDeps(),
    resolveProvider: () => h.adapter,
    viewsStore: { get: () => null, list: () => [] },
    listRigNames: () => ["demo"],
    listRigSeats: () => seats.map(seat => ({ canonicalSessionName: `${seat}@demo`, attachmentType: "tmux" as const, tmuxSession: `${seat}@demo`, rigName: "demo", logicalId: `pod.${seat}` })),
    listPodSeats: () => null, resolveHost: () => null, hasSession: () => true,
    rigViewersDir: dir,
  });
  const svc = service(rigViewersDir);
  const open = (reuseLive = true, from = svc) => from.openView({ view: "rig:demo", provider: "herdr", ...(reuseLive ? { reuseLive } : {}) });
  return { h, seats, svc, open, openWithoutRecords: () => open(true, service(ledgerDir())) };
}

const dead = (id: string) => `Workspace ${id} is an earlier copy of this view: every tile in it is an idle shell with nothing attached. `
  + `If nobody has used those shells, close it with: env -u HERDR_SESSION HERDR_SOCKET_PATH='/tmp/herdr-test.sock' herdr workspace close '${id}'`;
const about = (notes: string[] | undefined, id: string) => notes?.filter(note => note.startsWith(`Workspace ${id} `));

describe("a rig view restored as idle shells", () => {
  it("is named by the next open, with the command that closes it, and stays", async () => {
    const { h, open } = setup();
    await open();
    h.restart();

    const second = await open();
    expect(second).toMatchObject({ ok: true, opened: ["lead@demo", "impl@demo", "qa@demo"] });
    expect(h.labels()).toEqual({ w1: "demo", w2: "demo (2)" });
    expect(about(second.notes, "w1")).toEqual([dead("w1")]);

    // The live copy is reused, and the open still names the dead one.
    const third = await open();
    expect(third.reusedWorkspace?.id).toBe("w2");
    expect(about(third.notes, "w1")).toEqual([dead("w1")]);
    expect(h.labels()).toEqual({ w1: "demo", w2: "demo (2)" });
  });

  it("is named by open --all", async () => {
    const { h, svc } = setup();
    await svc.openAll({ provider: "herdr" });
    h.restart();
    const rig = (await svc.openAll({ provider: "herdr" })).rigs[0];
    expect(rig).toMatchObject({ outcome: "opened", workspaceId: "w2" });
    expect(JSON.stringify(rig)).toContain("every tile in it is an idle shell");
  });

  it("is named when the rig's seats changed since it was opened", async () => {
    const { h, seats, open } = setup();
    await open();
    h.restart();
    seats.pop();
    expect(about((await open()).notes, "w1")).toEqual([dead("w1")]);
  });
});

describe("an earlier view isn't called dead when", () => {
  type Fixture = ReturnType<typeof setup>["h"];
  it.each<[string, (h: Fixture) => void]>([
    ["one tile is attached", h => { Object.assign(h.panes("w1")[0]!, { session: "lead@demo", foreground: ["tmux", "attach"] }); }],
    ["a program runs in one tile", h => { h.panes("w1")[1]!.foreground = ["vim", "notes.md"]; }],
    ["a program runs in the filler pane", h => { h.panes("w1")[3]!.foreground = ["top"]; }],
    ["a tile's shell has a background job", h => { h.panes("w1")[1]!.background = true; }],
    ["a tile is a shell running a command", h => { h.panes("w1")[1]!.argv = ["bash", "-c", "read line"]; }],
    ["a tile is a program, not a shell", h => { h.panes("w1")[1]!.argv = ["python3"]; }],
    ["a tile can't be read", h => { h.state.unreadablePane = h.panes("w1")[1]!.pane_id; }],
    ["the process list can't be read", h => { h.state.psFails = true; }],
    ["the person added a pane", h => { h.addPane("w1"); }],
    ["the person renamed it", h => { h.rename("w1", "my shells"); }],
  ])("%s", async (_when, change) => {
    const { h, open } = setup();
    await open();
    h.restart();
    change(h);
    const second = await open();
    expect(second).toMatchObject({ ok: true, opened: ["lead@demo", "impl@demo", "qa@demo"] });
    expect(second.notes ?? []).not.toContain(dead("w1"));
  });

  it("OpenRig has no record of opening it", async () => {
    const { h, open, openWithoutRecords } = setup();
    await open();
    h.restart();
    expect((await openWithoutRecords()).notes ?? []).not.toContain(dead("w1"));
  });
});
