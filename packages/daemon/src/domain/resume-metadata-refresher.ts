import os from "node:os";
import { shellQuote } from "../adapters/shell-quote.js";
import fs from "node:fs";
import nodePath from "node:path";
import type { SessionRegistry } from "./session-registry.js";
import type { TmuxAdapter } from "../adapters/tmux.js";
import {
  CodexThreadIdResolver,
  defaultResolveHomeDirByPid,
  readCodexThreadIdFromCandidateHomes,
  type ResolveHomeDirByPid,
  type CodexCaptureReporter,
} from "./codex-thread-id.js";
import {
  assessNativeResumeProbe,
  buildNativeResumeCommand,
  isProbeShellReady,
} from "./native-resume-probe.js";
import { runAsyncSite } from "./sync-site-wrap.js";
import { isClaudeSidecarFromEarlierProcess, type ResumeTokenCaptureDeps } from "./resume-token-capture.js";
import { claudeCommandSessionToken, mergeNativeProcessEvidence, nativeProcessEvidence, observeClaudePaneRuntime, observeClaudeResumeLaunch, listNativeProcessesOrThrow, listNativeProcesses, type ClaudeLaunchedProcess, type NativeProcessLister } from "./native-process-lineage.js";
import { validateResumeToken } from "./resume-token-validation.js";
import { readProcessTable, readProcessTableCensusNow } from "./process-table.js";
import type { HomeRuntime } from "./seat-runtime-home.js";
import { readSeatClaudeMcp, type ClaudeMcp } from "./claude-mcp.js";
import { ObservationPass } from "./process-observation-pass.js";
import { observeSolePane } from "./pane-binding-observation.js";
import { communityHarnessOf } from "./built-in-runtimes.js";
import { restartInFlight } from "./seat-restart-in-place.js";

export interface ResumeRefreshSession {
  /** The seat, when known, so its own runtime home is read. */
  nodeId?: string;
  sessionId: string;
  sessionName: string;
  runtime: string | null;
  resumeType: string | null;
  resumeToken: string | null;
  cwd?: string | null;
  /** The community harness this session was launched for, when one was. */
  communityHarness?: string | null;
}

interface ResumeMetadataRefresherDeps {
  sessionRegistry: SessionRegistry;
  /** A seat's own runtime home from its member or rig `env:`, when it declares one. */
  seatHome?: (nodeId: string, runtime: HomeRuntime) => string | undefined;
  tmuxAdapter: TmuxAdapter;
  listProcesses?: () => Array<{ pid: number; ppid: number; command: string }> | Promise<Array<{ pid: number; ppid: number; command: string }>>;
  readCodexThreadIdByPid?: (pid: number, identity?: string, report?: CodexCaptureReporter, home?: string) => Promise<string | undefined> | string | undefined;
  /** `configDir` is the seat's own Claude config dir, passed only when it declares one. */
  probeClaudeResume?: (sessionName: string, resumeToken: string, cwd?: string | null, configDir?: string, claudeMcp?: ClaudeMcp) => Promise<"resumable" | "not_resumable" | "inconclusive">;
  resolveHomeDirByPid?: ResolveHomeDirByPid;
  sleep?: (ms: number) => Promise<void>;
  homeDir?: string;
  codexHome?: string;
  log?: (line: string) => void;
  // OPR.0.4.3.20 FR-4 — the Claude status-line sidecar reader, for null-fill of a
  // Claude session's resume token from live state during snapshot refresh.
  // Optional + structurally typed (older wirings/tests omit it → Claude null-fill
  // is a silent no-op, Codex behavior unchanged).
  contextUsageStore?: {
    readSidecar(sessionName: string): { ok: true; data: { session_id?: string; sampled_at?: string } } | { ok: false; reason: string };
  };
  /** #421 — start time of the pane's current Claude process; a sidecar sampled earlier is not used. */
  claudeProcessStartedAt?: ResumeTokenCaptureDeps["claudeProcessStartedAt"];
  /** One fresh identity lister per seat, shared only within a snapshot refresh. */
  claudeStartedAtForPass?: (pass: ObservationPass) => NonNullable<ResumeTokenCaptureDeps["claudeProcessStartedAt"]>;
  /** Provider root used by the daemon's Claude launches; no scan of other homes. */
  claudeConfigDir?: string;
  listClaudeProcesses?: NativeProcessLister;
}

export class ResumeMetadataRefresher {
  private readonly stopped = new AbortController();
  private readonly captures = new Map<string, { sessionId: string; reasons: Set<string> }>();
  private readonly log: (line: string) => void;
  private sessionRegistry: SessionRegistry;
  private tmuxAdapter: TmuxAdapter;
  private listProcesses: () => Array<{ pid: number; ppid: number; command: string }> | Promise<Array<{ pid: number; ppid: number; command: string }>>;
  private readCodexThreadIdByPid: (pid: number, identity?: string, report?: CodexCaptureReporter, home?: string) => Promise<string | undefined> | string | undefined;
  private probeClaudeResume: (sessionName: string, resumeToken: string, cwd?: string | null, configDir?: string, claudeMcp?: ClaudeMcp) => Promise<"resumable" | "not_resumable" | "inconclusive">;
  private resolveHomeDirByPid: ResolveHomeDirByPid;
  private sleep: (ms: number) => Promise<void>;
  private homeDir: string;
  private contextUsageStore: ResumeMetadataRefresherDeps["contextUsageStore"] | null;
  private claudeProcessStartedAt: ResumeMetadataRefresherDeps["claudeProcessStartedAt"] | null;
  private claudeStartedAtForPass: ResumeMetadataRefresherDeps["claudeStartedAtForPass"];
  private claudeConfigDir: string;
  private seatHome?: (nodeId: string, runtime: HomeRuntime) => string | undefined;
  private listClaudeProcesses: NativeProcessLister | undefined;

  constructor(deps: ResumeMetadataRefresherDeps) {
    this.sessionRegistry = deps.sessionRegistry;
    this.log = deps.log ?? console.log;
    this.tmuxAdapter = deps.tmuxAdapter;
    this.listProcesses = deps.listProcesses ?? defaultListProcesses;
    this.resolveHomeDirByPid = deps.resolveHomeDirByPid ?? defaultResolveHomeDirByPid;
    // OPR.0.5.3.10 (addendum): the default thread-id read goes default-home-first
    // with bounded PID-home caching — zero `ps eww` for the common case (298
    // resolve_home spans, mean 8.24s, in one live slow-span sample). An injected
    // readCodexThreadIdByPid (tests, adoption paths) is untouched.
    // One resolver per Codex home: a seat with its own CODEX_HOME logs its threads there.
    const resolvers = new Map<string, CodexThreadIdResolver>();
    const resolverFor = (home: string | undefined) => {
      const selected = home ?? deps.codexHome;
      let resolver = resolvers.get(selected ?? "");
      if (!resolver) {
        resolver = new CodexThreadIdResolver({ defaultHome: deps.homeDir ?? os.homedir(), codexHome: selected,
          resolveHomeDirByPid: this.resolveHomeDirByPid });
        resolvers.set(selected ?? "", resolver);
      }
      return resolver;
    };
    // S10 follow-on: identity is REQUIRED on resolve(); an identity-less read routes EXPLICITLY
    // through the named ungated escape hatch — never a silent fallback (r1 owed item 3).
    this.readCodexThreadIdByPid = deps.readCodexThreadIdByPid
      ?? ((pid, identity, report, home) => identity === undefined ? resolverFor(home).resolveUngatedLegacy(pid, report) : resolverFor(home).resolve(pid, identity, report));
    this.probeClaudeResume = deps.probeClaudeResume ?? ((sessionName, resumeToken, cwd, configDir, claudeMcp) => this.defaultProbeClaudeResume(sessionName, resumeToken, cwd, configDir, claudeMcp));
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.homeDir = deps.homeDir ?? os.homedir();
    this.contextUsageStore = deps.contextUsageStore ?? null;
    this.claudeProcessStartedAt = deps.claudeProcessStartedAt ?? null;
    this.claudeStartedAtForPass = deps.claudeStartedAtForPass;
    this.claudeConfigDir = deps.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR ?? nodePath.join(this.homeDir, ".claude");
    this.seatHome = deps.seatHome;
    this.listClaudeProcesses = deps.listClaudeProcesses;
  }

  /**
   * Refresh the live per-seat resume ledger.
   *
   * OPR.0.4.3.20 FR-4 (rev1 fix) — `opts.fillNullOnly` is the **snapshot-refresh**
   * mode used by the RECURRING snapshot paths (periodic scheduler every ~5min +
   * manual route). It does exactly two things, both LIGHTWEIGHT (file reads only,
   * like FR-3's capture — Claude sidecar `readSidecar` + Codex `captureCodexThreadId`
   * over pid-logs), and NOTHING heavy:
   *   1. FILL-NULL ONLY — populate a null token from live state; NEVER clear an
   *      already-present token (rev1-r2). A present-but-not-currently-resumable
   *      Claude token SURVIVES the routine snapshot (stays in the ledger for FR-6 to
   *      surface as `stale/unverified — re-verify`) instead of being nulled before
   *      FR-6 exists. Invariant: **a snapshot refresh never clears a present token.**
   *   2. NO heavyweight resumability PROBE — it never runs `probeClaudeResume`
   *      (which spawns a real `claude --resume` tmux session per present Claude seat).
   *      Spawning N probe processes every periodic tick, forever, against live seats
   *      is unacceptable recurring blast radius (rev1-r1). Resumability VERIFICATION
   *      is FR-6's on-demand job, not a recurring-snapshot op.
   *
   * Both modes follow a seat's own Claude to the conversation it is in now
   * (`followOwnClaude`), from its live PID-keyed session file: /clear changes its
   * sessionId without changing the launch argv, its hook can be lost, and the
   * old conversation can still be resumable. The snapshot mode does so only for the
   * process the launch recorded, and lists processes only when that file names
   * another conversation. If unavailable, retain the existing behavior. Never
   * clear a token or add a shutdown refusal.
   */
  async refresh(
    sessions: ResumeRefreshSession[],
    opts?: {
      fillNullOnly?: boolean;
      /** OPR.0.5.3.10 mini-req 2 — a CYCLE-SCOPED process lister (one census for
       *  the whole tick, all rigs and seats). Absent → the instance lister. */
      listProcesses?: () => Promise<Array<{ pid: number; ppid: number; command: string }>>;
    },
  ): Promise<void> {
    const fillNullOnly = opts?.fillNullOnly === true;
    const claudePass = fillNullOnly ? new ObservationPass() : undefined;
    const claudeStartedAt = claudePass && this.claudeStartedAtForPass
      ? this.claudeStartedAtForPass(claudePass) : this.claudeProcessStartedAt;
    // Snapshot-time discovery is SINGLE-ATTEMPT (mini-req 2): the 8-attempt
    // 250ms-sleep loop exists for the adoption boundary racing a booting codex;
    // on a recurring tick it multiplied `ps` spawns per seat, forever.
    const captureOpts = { attempts: fillNullOnly ? 1 : undefined, listProcesses: opts?.listProcesses };
    for (const session of sessions) {
      if (this.stopped.signal.aborted) return;
      const harness = communityHarnessOf(session.communityHarness, session.runtime);
      if (harness) {
        // #4551: a launcher that names its conversation only later wrote its record after the launch wait. Only this
        // session's own launch attempt is read, through the same checks, and only into an empty token.
        if (!session.resumeToken) this.sessionRegistry.fillLateLaunchRecord(session.sessionId, harness);
        continue;
      }
      if (session.runtime === "codex") {
        const sessionCaptureOpts = { ...captureOpts, sessionId: session.sessionId, nodeId: session.nodeId };
        if (session.resumeToken) {
          // OPR.0.4.3.20 FR-6.1 — lightweight equal-value freshness RE-STAMP on the
          // periodic (fill-null) path so a present-and-still-valid token does not age
          // to a FALSE `stale — re-verify` after the FR-6 threshold. Re-derive via the
          // SAME pure-read helper FR-3 uses (getPanePid → pid-keyed logs; NO probe/spawn,
          // NO `claude --resume`, NO launch) and refresh freshness ONLY on an EXACT match.
          if (fillNullOnly) {
            const derived = await this.captureCodexThreadId(session.sessionName, sessionCaptureOpts);
            if (derived && derived === session.resumeToken) {
              // Present + matching = genuine positive evidence; stamp freshness via the
              // FR-6 marker (never updateResumeToken → no token/provenance clobber).
              this.sessionRegistry.markResumeProbeResult(session.sessionId, "resumable");
            }
            // DIFFERENT / ABSENT (rolled or underivable) → no-op: no re-stamp, no clobber.
            // Left honest for FR-6 (stale — re-verify) + FR-7 restore-time rollback.
          }
          continue;
        }

        const threadId = await this.captureCodexThreadId(session.sessionName, sessionCaptureOpts);
        // A fork's pending id: only its own new conversation may fill it, never one an earlier
        // row (its parent or predecessor) holds; that stays honestly pending.
        if (threadId && !this.sessionRegistry.isForkClaimingHeldToken(session.sessionId, "codex_id", threadId)) {
          this.sessionRegistry.updateResumeToken(session.sessionId, "codex_id", threadId, "scrape");
        }
        continue;
      }

      if (session.runtime === "claude-code") {
        if (!fillNullOnly) {
          const { current, recorded } = await this.followOwnClaude(session);
          if (recorded || (current && this.sessionRegistry.updateResumeToken(session.sessionId, "claude_id", current, "scrape"))) {
            continue;
          }
        }
        if (!session.resumeToken) {
          // OPR.0.4.3.20 FR-4 — null-fill from the Claude status-line sidecar
          // (best-effort; missing/parse-error/empty leaves null, never throws).
          // `scrape` provenance (rank 0) fills a null slot and never clobbers a
          // higher-trust adoption/hook/operator token (the FR-3 rank guard).
          const sidecar = this.contextUsageStore?.readSidecar(session.sessionName);
          if (fillNullOnly && sidecar && !sidecar.ok && sidecar.reason === "missing_sidecar") {
            const token = await this.captureClaudeSessionId(session.sessionName, { ...session,
              listProcesses: claudePass?.lister(this.listClaudeProcesses ?? listNativeProcessesOrThrow, this.listClaudeProcesses ?? listNativeProcesses) });
            if (token) this.sessionRegistry.updateResumeToken(session.sessionId, "claude_id", token, "scrape");
          } else if (sidecar?.ok) {
            const token = sidecar.data.session_id;
            if (typeof token === "string" && token.trim().length > 0
              && !(await isClaudeSidecarFromEarlierProcess(sidecar.data.sampled_at, session.sessionName, claudeStartedAt))) {
              this.sessionRegistry.updateResumeToken(session.sessionId, "claude_id", token.trim(), "scrape");
            }
          }
          continue;
        }
        // Present token.
        // OPR.0.4.3.20 FR-4 (rev1 fix) — in snapshot-refresh (fill-null-only) mode,
        // return BEFORE the probe: never spawn the heavyweight `claude --resume`
        // probe on the recurring snapshot path (rev1-r1), and never clear a present
        // token (rev1-r2). A present-but-not-resumable token stays in the ledger for
        // FR-6 to surface as `stale/unverified — re-verify`. Only the legacy/teardown
        // default path probes and records freshness without clearing the token.
        if (fillNullOnly) {
          const lister = claudePass?.lister(this.listClaudeProcesses ?? listNativeProcessesOrThrow, this.listClaudeProcesses ?? listNativeProcesses);
          if ((await this.followOwnClaude(session, { onlyIfMoved: true, listProcesses: lister })).recorded) continue;
          // OPR.0.4.3.20 FR-6.1 — equal-value freshness RE-STAMP on the periodic path
          // (NO probe; never spawns `claude --resume`). Re-derive via the pure-read
          // status-line sidecar and refresh freshness ONLY on an EXACT match to the
          // stored token. Different / absent / parse-error / unreadable → no-op: no
          // re-stamp and no token clobber (left honest for FR-6 + FR-7). An equal token in a sample
          // taken before the pane's current Claude process started is not evidence for it (#421).
          const sidecar = this.contextUsageStore?.readSidecar(session.sessionName);
          if (sidecar?.ok) {
            const derived = sidecar.data.session_id;
            if (typeof derived === "string" && derived.trim().length > 0 && derived.trim() === session.resumeToken
              && !(await isClaudeSidecarFromEarlierProcess(sidecar.data.sampled_at, session.sessionName, claudeStartedAt))) {
              this.sessionRegistry.markResumeProbeResult(session.sessionId, "resumable");
            }
          }
          continue;
        }
        // A seat with its own Claude config dir keeps its conversations there, so the probe looks there.
        const seatHome = session.nodeId ? this.seatHome?.(session.nodeId, "claude-code") : undefined;
        let claudeMcp: ClaudeMcp | undefined;
        try {
          claudeMcp = session.nodeId ? readSeatClaudeMcp(this.sessionRegistry.db, session.nodeId) : undefined;
        } catch {
          // A probe must not restore normal MCP loading when the saved choice is unreadable.
          // Keep the token and let shutdown proceed, just as an inconclusive probe does.
          this.sessionRegistry.markResumeProbeResult(session.sessionId, "inconclusive");
          this.log(`[resume-metadata] skipped Claude probe for ${session.sessionName}: saved claude_mcp could not be read`);
          continue;
        }
        const probe = await (claudeMcp
          ? this.probeClaudeResume(session.sessionName, session.resumeToken, session.cwd ?? null, seatHome, claudeMcp)
          : seatHome
          ? this.probeClaudeResume(session.sessionName, session.resumeToken, session.cwd ?? null, seatHome)
          : this.probeClaudeResume(session.sessionName, session.resumeToken, session.cwd ?? null));
        // OPR.0.4.3.20 FR-6 §2.1b — record the probe result WITHOUT clearing:
        // `not_resumable`/`inconclusive` marks the present token stale (the plan
        // surfaces it as `stale — re-verify`), `resumable` stamps freshness. The
        // token stays put — a rolled-but-present token is no longer silently
        // nulled; FR-7's rollback catches an actually-unresumable token at restore.
        this.sessionRegistry.markResumeProbeResult(session.sessionId, probe);
      }
    }
  }

  /** Bring a Claude session's stored conversation to the one its own Claude is in now, when a hook that should have told
   * was lost. What decides is the session file of the seat's own process; `recordOwnClaudeConversation` says which process
   * that is and what is never overwritten. `recorded`: the row stores that conversation now. `current`: what the pane's
   * Claude is in, whether or not it is the seat's own.
   *
   * `onlyIfMoved` is the recurring path's: it reads the recorded process's file first, and observes the pane only when that
   * names another conversation. */
  async followOwnClaude(session: { nodeId?: string; sessionId: string; sessionName: string; cwd?: string | null },
    opts: { onlyIfMoved?: boolean; listProcesses?: NativeProcessLister } = {}): Promise<{ current?: string; recorded: boolean }> {
    const { sessionId } = session;
    try {
      const interrupted = await this.interruptedLaunch(session, opts.listProcesses);
      if (interrupted) this.sessionRegistry.recordResumeLaunchProcess(sessionId, interrupted.token, interrupted.process);
      const stored = this.sessionRegistry.claudeConversationState(sessionId);
      if (opts.onlyIfMoved) {
        const named = stored.process ? readClaudePidSessionId({ configDir: this.configDirOf(session.nodeId, session.cwd), ...stored.process }) : undefined;
        if (!named || named === stored.token) return { recorded: false };
      }
      const live = await this.observeClaudeConversation(session.sessionName, { ...session, listProcesses: opts.listProcesses });
      if (!live) return { recorded: false };
      if (this.sessionRegistry.resumeTokenMatches(sessionId, "claude_id", live.token)) {
        this.sessionRegistry.markResumeProbeResult(sessionId, "resumable");
        return { current: live.token, recorded: true };
      }
      return { current: live.token, recorded: this.sessionRegistry.recordOwnClaudeConversation(sessionId, stored.token, live) };
    } catch { return { recorded: false }; }
  }

  /** The seat's conversation record as `followOwnClaude` would leave it, with nothing written: what a plan reads. Undefined
   * when it couldn't be worked out; the record as it stands then applies, as it does for `followOwnClaude`. */
  async previewOwnClaude(session: { nodeId?: string; sessionId: string; sessionName: string; cwd?: string | null }): Promise<ReturnType<SessionRegistry["claudeConversationAfter"]>> {
    const { sessionId } = session;
    try {
      const interrupted = await this.interruptedLaunch(session);
      const stored = this.sessionRegistry.claudeConversationState(sessionId);
      const live = await this.observeClaudeConversation(session.sessionName, session);
      return this.sessionRegistry.claudeConversationAfter(sessionId, () => {
        if (interrupted) this.sessionRegistry.recordResumeLaunchProcess(sessionId, interrupted.token, interrupted.process);
        if (live && !this.sessionRegistry.resumeTokenMatches(sessionId, "claude_id", live.token)) {
          this.sessionRegistry.recordOwnClaudeConversation(sessionId, stored.token, live);
        }
      });
    } catch { return undefined; }
  }

  /** A restart in place that ended without publishing its process (the daemon stopped, say) leaves the seat's launch fence
   * pending, and every later identity report refused. This finds the process the launch path would have published: the
   * pane's one stable foreground Claude, started on the conversation that launch resumed. Anything else stays pending. */
  private async interruptedLaunch(session: { nodeId?: string; sessionId: string }, listProcesses?: NativeProcessLister): Promise<{ token: string; process: ClaudeLaunchedProcess } | undefined> {
    const { nodeId, sessionId } = session;
    if (!nodeId) return;
    const pending = () => restartInFlight(nodeId) ? null : this.sessionRegistry.pendingLaunchConversation(nodeId, sessionId);
    const token = pending();
    const target = token ? this.sessionRegistry.getBindingForNode(nodeId)?.tmuxPane : null;
    if (!token || !target) return;
    const process = await observeClaudeResumeLaunch({ target, tmux: this.tmuxAdapter, token, listProcesses: listProcesses ?? this.listClaudeProcesses });
    return process && pending() === token ? { token, process } : undefined;
  }

  private configDirOf(nodeId: string | undefined, cwd: string | null | undefined): string {
    const seatHome = nodeId ? this.seatHome?.(nodeId, "claude-code") : undefined;
    return nodePath.resolve(cwd ?? process.cwd(), seatHome ?? this.claudeConfigDir);
  }

  /** The conversation the pane's Claude is in now (`observeClaudeConversation`). */
  async captureClaudeSessionId(sessionName: string, opts?: { nodeId?: string; cwd?: string | null; listProcesses?: NativeProcessLister }): Promise<string | undefined> {
    return (await this.observeClaudeConversation(sessionName, opts))?.token;
  }

  /** Read the stable foreground Claude process's own PID file, in its selected config home.
   * A native title or launch argument cannot identify the current conversation. Missing/ambiguous evidence stays absent. */
  private async observeClaudeConversation(sessionName: string, opts?: { nodeId?: string; cwd?: string | null; listProcesses?: NativeProcessLister }):
    Promise<{ token: string; process: ClaudeLaunchedProcess; startedOn: string | null } | undefined> {
    try {
      const nodeId = opts?.nodeId ?? this.sessionRegistry.findResumeContextByName(sessionName)?.nodeId;
      let target = nodeId ? this.sessionRegistry.getBindingForNode(nodeId)?.tmuxPane : undefined;
      if (target && !(await this.tmuxAdapter.listPanes(sessionName, true)).some(pane => pane.id === target)) return undefined;
      if (!target) {
        const pane = await observeSolePane({ listPanes: name => this.tmuxAdapter.listPanes(name, true) }, sessionName);
        if (!pane.ok) return undefined;
        target = pane.pane;
      }
      const input = { target, tmux: this.tmuxAdapter, listProcesses: opts?.listProcesses ?? this.listClaudeProcesses };
      const first = await observeClaudePaneRuntime(input);
      if (!first?.process.startedAt) return undefined;
      const process = { pid: first.process.pid, startedAt: first.process.startedAt };
      const read = () => readClaudePidSessionId({ configDir: this.configDirOf(nodeId, opts?.cwd), ...process });
      const token = read();
      if (!token) return undefined;
      const final = await observeClaudePaneRuntime(input);
      if (!final || !mergeNativeProcessEvidence(nativeProcessEvidence(first), nativeProcessEvidence(final))) return undefined;
      // A pane moved to another session mid-capture shows that session's process, so membership is read again last.
      if (!(await this.tmuxAdapter.listPanes(sessionName, true)).some(pane => pane.id === target)) return undefined;
      // Claude may be changing conversation right now, its hook sent before its file is written: the file must say the same twice.
      return read() === token ? { token, process, startedOn: claudeCommandSessionToken(first.process) } : undefined;
    } catch { return undefined; }
  }

  /** Stop in-flight discovery before shutdown closes HTTP or the database. No wait on native probes. */
  stop(): void { this.stopped.abort(); }

  private captureState(sessionTarget: string, sessionId?: string) {
    const id = sessionId ?? this.sessionRegistry.findResumeContextByName?.(sessionTarget)?.sessionId ?? sessionTarget;
    let state = this.captures.get(sessionTarget);
    if (!state || state.sessionId !== id) {
      state = { sessionId: id, reasons: new Set<string>() };
      this.captures.set(sessionTarget, state);
    }
    return state;
  }

  /** Best-effort derive a Codex thread id from live pane state (getPanePid →
   *  codex descendant pids → pid-keyed logs sqlite). Async, returns undefined
   *  on timeout/absence. Public for reuse by adoption-boundary capture
   *  (OPR.0.4.3.20 FR-3) — no behavior change to the teardown-path scrape. */
  async captureCodexThreadId(
    sessionTarget: string,
    opts?: {
      attempts?: number;
      sessionId?: string;
      /** The seat, so its own CODEX_HOME is searched when it declares one. */
      nodeId?: string;
      listProcesses?: () => Promise<Array<{ pid: number; ppid: number; command: string }>>;
    },
  ): Promise<string | undefined> {
    const seatHome = opts?.nodeId ? this.seatHome?.(opts.nodeId, "codex") : undefined;
    if (this.stopped.signal.aborted) return undefined;
    const state = this.captureState(sessionTarget, opts?.sessionId);
    const report = (reason: string, count?: number) => {
      if (state.reasons.has(reason)) return;
      state.reasons.add(reason);
      // Native tokens and exception text are credential-class; never log either.
      try { this.log(`[resume-capture] ${sessionTarget}: ${reason}${count === undefined ? "" : ` count=${count}`}`); } catch { /* Diagnostic sinks must not affect capture. */ }
    };
    const ctrl = new AbortController();
    const cancel = () => ctrl.abort();
    this.stopped.signal.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, 2000); timer.unref();
    let reason = "no_log_row";
    let count: number | undefined;
    const discover = async (): Promise<string | undefined> => {
      if (!this.tmuxAdapter.getPanePid) { reason = "no_pane_pid"; return undefined; }
      const attempts = Math.max(1, opts?.attempts ?? 8);
      for (let attempt = 0; attempt < attempts && !ctrl.signal.aborted; attempt++) {
        const shellPid = await this.tmuxAdapter.getPanePid(sessionTarget);
        if (ctrl.signal.aborted) return undefined;
        reason = "no_pane_pid"; count = undefined;
        if (shellPid) {
          const rows = await (opts?.listProcesses ?? this.listProcesses)();
          if (ctrl.signal.aborted) return undefined;
          const codexPids = findCodexDescendantPids(rows, shellPid);
          reason = "no_codex_descendant";
          for (const codexPid of codexPids) {
            const identity = (rows.find((r) => r.pid === codexPid) as { startedAt?: string } | undefined)?.startedAt;
            reason = "no_log_row"; count = undefined;
            const threadId = await this.readCodexThreadIdByPid(codexPid, identity, diagnostic => {
              reason = diagnostic.reason; count = diagnostic.count;
            }, seatHome);
            if (ctrl.signal.aborted) return undefined;
            if (threadId) return threadId;
          }
        }
        report(reason, count);
        if (attempt < attempts - 1) await this.sleep(250);
      }
      return undefined;
    };
    let onAbort!: () => void;
    const cancelled = new Promise<undefined>(resolve => {
      onAbort = () => resolve(undefined);
      ctrl.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const token = await Promise.race([discover(), cancelled]);
      if (this.stopped.signal.aborted) { report("shutdown"); return undefined; }
      if (token) { report("captured"); return token; }
      report(ctrl.signal.aborted ? "probe_timeout" : reason, ctrl.signal.aborted ? undefined : count);
      return undefined;
    } catch (error) {
      if (this.stopped.signal.aborted) return undefined;
      // Report the redacted reason once, then let the failure reach the caller as it always did
      // (teardown records "Resume metadata refresh failed"; adoption swallows it).
      report("process_unreadable");
      throw error;
    } finally {
      clearTimeout(timer);
      ctrl.signal.removeEventListener("abort", onAbort);
      this.stopped.signal.removeEventListener("abort", cancel);
    }
  }

  private async defaultProbeClaudeResume(
    sessionName: string,
    resumeToken: string,
    cwd?: string | null,
    configDir?: string,
    claudeMcp?: ClaudeMcp,
  ): Promise<"resumable" | "not_resumable" | "inconclusive"> {
    const resume = buildNativeResumeCommand("claude-code", resumeToken, sessionName, undefined, undefined, claudeMcp);
    if (!resume) {
      return "not_resumable";
    }
    // A leading assignment, as the classic launch uses, so an rc alias or function for `claude` still resolves.
    const command = configDir ? `CLAUDE_CONFIG_DIR=${shellQuote(configDir)} ${resume}` : resume;

    const probeSession = `rigged-refresh-${sanitizeTmuxName(sessionName)}-${Date.now().toString(36)}`;
    const create = this.tmuxAdapter.deliveryGuard
      ? await this.tmuxAdapter.createProbeSession(probeSession, resolveProbeCwd(cwd, this.homeDir))
      : await this.tmuxAdapter.createSession(probeSession, resolveProbeCwd(cwd, this.homeDir));
    if (!create.ok) {
      return "inconclusive";
    }

    try {
      const shellReady = await this.waitForProbeShellReady(probeSession);
      if (!shellReady) {
        return "inconclusive";
      }

      const send = await this.tmuxAdapter.sendText(probeSession, command);
      if (!send.ok) {
        return "inconclusive";
      }
      const enter = await this.tmuxAdapter.sendKeys(probeSession, ["Enter"]);
      if (!enter.ok) {
        return "inconclusive";
      }

      const attempts = 24;
      for (let attempt = 0; attempt < attempts; attempt++) {
        const paneCommand = await this.tmuxAdapter.getPaneCommand(probeSession);
        const paneContent = (await this.tmuxAdapter.capturePaneContent(probeSession, 80)) ?? "";
        const result = assessNativeResumeProbe({
          runtime: "claude-code",
          paneCommand,
          paneContent,
        });

        if (result.status === "resumed") {
          return "resumable";
        }
        if (result.status === "failed") {
          return "not_resumable";
        }

        if (attempt < attempts - 1) {
          await this.sleep(250);
        }
      }

      return "inconclusive";
    } finally {
      await this.tmuxAdapter.killSession(probeSession);
    }
  }

  private async waitForProbeShellReady(sessionName: string): Promise<boolean> {
    const attempts = 16;

    for (let attempt = 0; attempt < attempts; attempt++) {
      const paneCommand = await this.tmuxAdapter.getPaneCommand(sessionName);
      const paneContent = (await this.tmuxAdapter.capturePaneContent(sessionName, 20)) ?? "";
      if (isProbeShellReady({ paneCommand, paneContent })) {
        return true;
      }
      if (attempt < attempts - 1) {
        await this.sleep(250);
      }
    }

    return false;
  }
}

// Exported for unit test (B12-T): the REAL async sampling path — the anti-vacuity test drives
// this default directly (every other suite injects sync stubs) and asserts the non-blocking
// property that the pre-B12 sync implementation violated.
export async function defaultListProcesses(): Promise<Array<{ pid: number; ppid: number; command: string }>> {
  try {
    return await defaultListProcessesStrict();
  } catch {
    return [];
  }
}

/** OPR.0.5.3.10 r2-B2 — the STRICT production lister: a failed `ps` spawn
 *  REJECTS instead of degrading to []. This is the census's default —
 *  through the lenient variant above, an enumeration failure became a CACHED
 *  empty SUCCESS for the whole freshness window (r2's discriminator: 0 rows
 *  cached while 520 were live). The lenient variant keeps its contract for
 *  the direct per-call consumers that want best-effort. */
export async function defaultListProcessesStrict(opts?: { fresh?: boolean }): Promise<Array<{ pid: number; ppid: number; command: string; startedAt: string }>> {
  // startedAt = the process START TIME — the identity half of pid+start-time
  // (r1's pid-reuse remedy): a reused pid changes it, so a consumer
  // holding last cycle's identity can invalidate without any extra spawn.
  const rows = await runAsyncSite("resume_metadata.list_processes",
    opts?.fresh ? () => readProcessTableCensusNow().then((census) => census.rows) : readProcessTable);
  return rows.map(({ pid, ppid, startedAt, command }) => ({ pid, ppid, startedAt, command }));
}

function findCodexDescendantPids(
  processes: Array<{ pid: number; ppid: number; command: string }>,
  parentPid: number
): number[] {
  const childrenByParent = new Map<number, Array<{ pid: number; command: string }>>();
  for (const proc of processes) {
    const siblings = childrenByParent.get(proc.ppid) ?? [];
    siblings.push({ pid: proc.pid, command: proc.command });
    childrenByParent.set(proc.ppid, siblings);
  }

  const matches: number[] = [];
  const visit = (pid: number): void => {
    for (const child of childrenByParent.get(pid) ?? []) {
      visit(child.pid);
      if (commandLooksLikeCodex(child.command)) {
        matches.push(child.pid);
      }
    }
  };

  visit(parentPid);
  return matches;
}

function readCodexThreadIdFromLogs(
  pid: number,
  resolvedHome: string | undefined,
  homeDir: string
): string | undefined {
  return readCodexThreadIdFromCandidateHomes(pid, [resolvedHome, homeDir, os.homedir()]);
}

function commandLooksLikeCodex(command: string): boolean {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  return tokens.some((token) => {
    const unquoted = token.replace(/^['"]|['"]$/g, "");
    const base = nodePath.basename(unquoted);
    return base === "codex";
  });
}

function sanitizeTmuxName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
}

function resolveProbeCwd(cwd: string | null | undefined, homeDir: string): string {
  if (!cwd || cwd === ".") {
    return process.cwd();
  }
  return cwd;
}

/** The conversation a Claude process holds now, from Claude's own `<configDir>/sessions/<pid>.json` (read only): its
 *  session id when the file is a regular file of at most 64 KiB written after the process started (a leftover for a
 *  reused PID is not evidence); else undefined. The name is a conversation title, not a seat identity. /clear rotates
 *  the id without replacing the process, so the launch argv can't tell it. Callers bracket it with equal process observations. */
export function readClaudePidSessionId(input: { configDir: string; pid: number; startedAt: string | null | undefined }): string | undefined {
  try {
    const started = Date.parse(input.startedAt ?? "");
    if (!Number.isFinite(started)) return undefined;
    const file = nodePath.join(input.configDir, "sessions", `${input.pid}.json`);
    const fd = fs.openSync(file, "r");
    let record: { sessionId?: unknown };
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 64 * 1024 || stat.mtimeMs < started) return undefined;
      record = JSON.parse(fs.readFileSync(fd, "utf8"));
    } finally { fs.closeSync(fd); }
    const valid = validateResumeToken("claude-code", record?.sessionId);
    return valid.ok ? valid.token : undefined;
  } catch { return undefined; }
}
