import type Database from "better-sqlite3";
import { activeOccupantAmbiguityError, deriveRehydrateOccupantsByNode, freshSeatLaunchCommand, resolveActiveOccupantRow, resolveActiveSnapshotSession, resumeSeatCommand } from "./active-occupant.js";
import { readFreshOccupantRelations } from "./fresh-occupant-relation.js";
import { resumeTypeForRuntime } from "./resume-token-validation.js";
import { CLAUDE_RESUME_ROTATION_COLUMNS, claudeResumeRotation, SessionRegistry } from "./session-registry.js";
import { classifyColdStartStop } from "./seat-cold-start.js";
import { shellWord } from "../adapters/shell-quote.js";
import { effectiveRestorePolicy } from "./restore-policy.js";
import { seatEverStarted, stopBeforeStart } from "./seat-stop-before-start.js";
import type { RigEvent, RigWithRelations, Session, Snapshot, SnapshotData, StartupFailureStage } from "./types.js";

export interface CurrentStateRehydrateEligibility {
  ok: boolean;
  blockers: string[];
  /** Seats a current-state restore leaves unstarted, waiting for a decision (present only when there are any). */
  awaitingDecision?: string[];
  /** Every seat would wait, so restoring the rig starts none (present only then). */
  noSeatStarts?: true;
}

/** What the seat's last deliberate stop ended: the whole rig (`rig down`), or only this seat. A person's `rig seat stop`
 *  keeps its own record through a later `rig down`. Null without a deliberate stop. */
function lastStopOf(db: Database.Database, nodeId: string): "rig" | "seat" | null {
  const stop = classifyColdStartStop(db, nodeId);
  if (stop.kind !== "intentional") return null;
  return !stop.beforeFirstStart && stop.operator === "rig-teardown" && stop.reason === "rig_down" ? "rig" : "seat";
}
const stoppedWithRig = (db: Database.Database, nodeId: string): boolean => lastStopOf(db, nodeId) === "rig";

/** Startup steps that end before any agent is started. A failure at `harness_launch` or later isn't one: an agent may be
 *  in the pane, the seat's own or another. */
const BEFORE_AGENT_START: ReadonlySet<string> = new Set<StartupFailureStage>(
  ["harness_not_started", "permission_selection", "proof_selection", "projection", "pre_launch_files", "persistence"]);

/** Whether the records show that the session a relaunch registered never got a conversation of its own: its startup was cut
 *  off while pending, or failed before any agent was started. A missing id alone shows nothing: an agent OpenRig couldn't
 *  identify can work for hours, and may have moved to another conversation. A daemon that starts again beside a live
 *  terminal marks a pending startup as needing attention (markInterruptedStartups), so that agent counts as unknown too. */
function neverHadConversation(db: Database.Database, nodeId: string, sessionId: string, startup: string, clearedSeq: number): boolean {
  const event = db.prepare(`SELECT payload FROM events WHERE node_id = ? AND seq > ?
    AND type IN ('node.startup_pending', 'node.startup_ready', 'node.startup_failed') ORDER BY seq DESC LIMIT 1`).get(nodeId, clearedSeq) as { payload: string } | undefined;
  if (!event) return false;
  const last = JSON.parse(event.payload) as RigEvent;
  if (startup === "pending") return last.type === "node.startup_pending";
  return last.type === "node.startup_failed" && last.sessionId === sessionId && !!last.stage && BEFORE_AGENT_START.has(last.stage);
}

/** The session whose conversation the seat's last relaunch set out to resume, when the records show that this relaunch ended
 *  before its own session had a conversation (`neverHadConversation`, or no session registered): still the seat's latest
 *  conversation, although its row reads superseded or a newer, empty one exists.
 *  A newer session that still stands and holds an id goes first. Null whenever the relaunch's own session may have had a
 *  conversation, and after a deliberate fresh launch, handover or adoption: the seat then waits for a decision.
 *  An undone relaunch records again what this named before it. */
export function interruptedStartSession(db: Database.Database, nodeId: string): string | null {
  const event = db.prepare(`SELECT seq, payload FROM events
    WHERE node_id = ? AND type = 'restore.seat_cleared' ORDER BY seq DESC LIMIT 1`).get(nodeId) as { seq: number; payload: string } | undefined;
  if (!event) return null;
  const cleared = JSON.parse(event.payload) as Extract<RigEvent, { type: "restore.seat_cleared" }>;
  if (!cleared.sessionId) return null;
  const setAside = db.prepare("SELECT status FROM sessions WHERE id = ? AND node_id = ?").get(cleared.sessionId, nodeId) as { status: string } | undefined;
  if (!setAside) return null;
  const later = db.prepare(`SELECT id, status, origin, resume_token AS token, startup_status AS startup, startup_completed_at AS completedAt
    FROM sessions WHERE node_id = ? AND id > ?`).all(nodeId, cleared.newestSessionId ?? "") as Array<{
      id: string; status: string; origin: string; token: string | null; startup: string; completedAt: string | null }>;
  if (later.length > 0) {
    // A restore registers its session as an initial occupant; a fresh launch or handover leaves the earlier conversation.
    const tenure = db.prepare("SELECT kind FROM occupant_tenures WHERE node_id = ? ORDER BY generation_ordinal DESC LIMIT 1").get(nodeId) as { kind: string } | undefined;
    const [row, ...more] = later;
    if (!cleared.resuming || tenure?.kind !== "initial" || !row || more.length > 0 || row.origin !== "launched" || row.token?.trim() || row.completedAt
      || !neverHadConversation(db, nodeId, row.id, row.startup, event.seq)) return null;
  }
  // A newer session that still stands and holds an id is the latest: one a rig down had ended before somebody launched an
  // older conversation, or the empty one after a person recorded its id.
  const newer = db.prepare("SELECT id FROM sessions WHERE node_id = ? AND id > ? AND status <> 'superseded' AND trim(coalesce(resume_token, '')) <> '' ORDER BY id DESC LIMIT 1")
    .get(nodeId, cleared.sessionId) as { id: string } | undefined;
  if (newer) return newer.id;
  return cleared.resuming || setAside.status === "superseded" ? cleared.sessionId : null;
}

/**
 * A crash snapshot remains trustworthy only while it names every occupant that
 * durable current state still identifies as active. Boot reconciliation turns
 * rows detached after abrupt substrate loss, so detached rows must participate:
 * a different session id or native resume identity is positive evidence that
 * the snapshot belongs to an older occupant. Ambiguous current state is also
 * not permission to revive a historical occupant; current-state capture
 * preserves the ambiguity and restore refuses it explicitly.
 *
 * `preserveStoppedInitial` marks an explicit whole-rig up. That one brings a seat back in its current conversation
 * (`explicitUpConversations`), so a snapshot also matches when it names that seat's session with another id, or misses a
 * seat the rig's own down or an interrupted relaunch ended. Only a seat somebody stopped itself is held.
 */
export function assessSnapshotCurrentOccupants(
  db: Database.Database,
  rig: RigWithRelations,
  snapshot: { data: Pick<SnapshotData, "activeOccupantsByNode" | "activeSessionIdByNode"> & {
    sessions: Array<Pick<Session, "id" | "nodeId" | "resumeType" | "resumeToken"> & { status: string | null }>;
  } },
  preserveStoppedInitial = false,
): { matches: boolean; stoppedNodeIds: Set<string> } {
  const stoppedNodeIds = new Set<string>();
  const mismatch = () => ({ matches: false, stoppedNodeIds: new Set<string>() });
  if (rig.nodes.length === 0) return { matches: true, stoppedNodeIds };
  const rows = db.prepare(
    `SELECT s.*, s.node_id AS nodeId,
            s.resume_type AS resumeType, s.resume_token AS resumeToken
       FROM sessions s
       JOIN nodes n ON n.id = s.node_id
       WHERE n.rig_id = ? ORDER BY s.created_at DESC, s.id DESC`
  ).all(rig.rig.id) as Array<{
    id: string;
    nodeId: string;
    status: string;
    resumeType: string | null;
    resumeToken: string | null;
    intentionally_stopped?: number;
  }>;

  const recorded = readFreshOccupantRelations(db, rig.rig.id);
  // A clean down exits the fresh occupant without revoking its relation.
  // Keep that row for snapshot comparison, but exclude unrelated exited history.
  const candidates = rows.filter((row) => row.status !== "superseded" && (row.status !== "exited" || recorded[row.nodeId] === row.id));
  for (const node of rig.nodes) {
    if (preserveStoppedInitial && interruptedStartSession(db, node.id)) {
      if (lastStopOf(db, node.id) === "seat") stoppedNodeIds.add(node.id);
      continue;
    }
    const current = resolveActiveOccupantRow(candidates, Object.prototype.hasOwnProperty.call(recorded, node.id) ? recorded : undefined, node.id);
    if (current.kind === "none" && !preserveStoppedInitial) continue;
    if (current.kind === "ambiguous") return mismatch();
    const captured = resolveActiveSnapshotSession(snapshot.data, node.id);
    const stoppedHistoryMatches = (session: typeof rows[number]) => {
      const history = snapshot.data.sessions.filter(s => s.nodeId === node.id && s.id === session.id);
      return captured.kind === "none" && snapshot.data.activeOccupantsByNode?.[node.id]?.kind === "absent"
        && session.status === "exited" && session.intentionally_stopped === 1
        && history.length === 1 && history[0]!.status === "exited"
        && (history[0]!.resumeType ?? null) === session.resumeType
        && (history[0]!.resumeToken ?? null) === session.resumeToken;
    };
    if (current.kind === "none") {
      // Only explicit existing-rig up extends the stop rule to the original
      // occupant. The newest session and newest initial tenure own the stop,
      // including after restore. An older row's flag cannot hold its successor.
      const newest = rows.find(row => row.nodeId === node.id);
      const tenure = preserveStoppedInitial && node.runtime && node.runtime !== "terminal" && newest
        ? db.prepare("SELECT kind FROM occupant_tenures WHERE node_id=? ORDER BY generation_ordinal DESC LIMIT 1").get(node.id) as { kind: string } | undefined
        : undefined;
      if (tenure?.kind === "initial" && newest && stoppedHistoryMatches(newest) && !stoppedWithRig(db, node.id)) {
        stoppedNodeIds.add(node.id);
      }
      continue;
    }
    // An absent occupant is current only with the deliberate stop, the exact
    // exited/native history, and a fresh effect fenced to the current tenure.
    // Missing/ambiguous legacy relations never qualify as recorded absence.
    if (stoppedHistoryMatches(current.session) && recorded[node.id] === current.session.id
      && (db.prepare("SELECT kind FROM occupant_tenures WHERE node_id=? ORDER BY generation_ordinal DESC LIMIT 1").get(node.id) as { kind: string } | undefined)?.kind === "fresh") {
      if (!preserveStoppedInitial || !stoppedWithRig(db, node.id)) stoppedNodeIds.add(node.id);
      continue;
    }
    if (preserveStoppedInitial && current.session.status === "exited"
      && (captured.kind === "resolved" ? captured.session.id === current.session.id : captured.kind === "none" && stoppedWithRig(db, node.id))) continue;
    if (
      captured.kind !== "resolved"
      || captured.session.id !== current.session.id
      || (captured.session.resumeType ?? null) !== current.session.resumeType
      || (captured.session.resumeToken ?? null) !== current.session.resumeToken
    ) {
      return mismatch();
    }
  }
  return { matches: true, stoppedNodeIds };
}

/** What an explicit relaunch of one seat (`rig launch <rig> <seat>`, automatic snapshot selection) resumes when the
 *  snapshot's choice is no longer the seat's current session: the snapshot stands, the seat's current session is resumed
 *  instead, or the seat stops for a decision. */
export type CurrentSeatSessionFollow =
  /** `unexplained`: the seat's own record of that same session holds another conversation id, and nothing says which is later. */
  | { kind: "snapshot"; unexplained?: Session }
  | { kind: "resume"; session: Session }
  /** `freshCommand` null: the seat has no saved startup context, which a fresh start needs. */
  | { kind: "decide"; error: (logicalId: string, freshCommand: string | null) => string };

/**
 * The seat's current session, as its recorded replacements leave it: a fresh launch, handover, runtime switch and restore
 * each supersede the rows they replace, a current-generation fresh launch names its successor (`readFreshOccupantRelations`,
 * contradictory effects stay ambiguous), and otherwise the latest registered row is the current occupant generation (each
 * registration mints one tenure). Unlike `deriveRehydrateOccupantsByNode`, which captures who is running, a deliberately
 * stopped or lost row stays current here: an explicit relaunch asks for that seat's own conversation.
 *
 * The snapshot's choice stands when it is that session, names a later one, or the seat has no current session. When the
 * snapshot's choice is an earlier session (its fresh-launch or handover snapshot wasn't taken, or a periodic one copied
 * an older source), the current session is resumed from its own record when that holds an id of the seat's runtime;
 * without one the seat stops for a decision, and the older conversation is never resumed as if it were the current one.
 * When the snapshot names no occupant, the same holds: the current session is resumed when it holds such an id, stopped,
 * lost or exited, and without one the seat stops for a decision. A runtime that resumes nothing keeps the existing path,
 * and so does a seat that never reached a ready start and has no recorded conversation id on any session: it has had no
 * conversation to return to, so an explicit launch starts it as before (after a stop before its first start, or a first
 * start that failed).
 * The same session is resumed at an id recorded after the snapshot when that id's source accounts for it: a rotation from
 * the saved id, the seat's own Claude moving on since (`claudeResumeRotation`), or an operator's correction. Any other
 * changed id is distrusted: the snapshot stands, and `unexplained` names the session for `unexplainedConversationWarning`.
 * A session set aside for a relaunch that was cut off stays the seat's current one (`interruptedStartSession`), ahead of
 * the empty session that relaunch may have registered.
 */
export function followCurrentSeatSession(
  db: Database.Database,
  rigSessions: readonly Session[],
  rigId: string,
  nodeId: string,
  snapshotSourceId: string | null,
  runtime: string | null | undefined,
  snapshotSourceToken?: string | null,
): CurrentSeatSessionFollow {
  const interrupted = interruptedStartSession(db, nodeId);
  const rows = rigSessions.filter(row => row.nodeId === nodeId && (row.status !== "superseded" || row.id === interrupted));
  const recorded = readFreshOccupantRelations(db, rigId);
  let current: Session | null = interrupted ? rows.find(row => row.id === interrupted) ?? null : null;
  if (current) {
    // A snapshot can name the empty session the relaunch left: that has no conversation to choose.
    if (snapshotSourceId !== current.id) snapshotSourceId = snapshotSourceToken = null;
  } else if (Object.prototype.hasOwnProperty.call(recorded, nodeId)) {
    const named = recorded[nodeId] ? rows.find(row => row.id === recorded[nodeId]) : undefined;
    if (!named) {
      const candidateIds = rows.map(row => row.id);
      return { kind: "decide", error: (logicalId, freshCommand) => `${activeOccupantAmbiguityError(candidateIds,
        `${logicalId}'s current fresh launch is contradictory or names no live session row`)} No session was started. ${freshCommand ? `To deliberately start only this seat fresh, run: ${freshCommand}` : NO_FRESH_START}.` };
    }
    current = named;
  } else {
    current = rows.reduce<Session | null>((latest, row) => !latest || row.id > latest.id ? row : latest, null);
  }
  if (!current) return { kind: "snapshot" };
  if (current.id === snapshotSourceId) {
    const saved = snapshotSourceToken?.trim();
    const live = current.resumeToken?.trim();
    // The seat's newest row isn't this one after a cut-off relaunch, so the choice is named rather than left to the snapshot.
    if (!saved || !live || live === saved) return interrupted && live ? { kind: "resume", session: current } : { kind: "snapshot" };
    let row: Parameters<typeof claudeResumeRotation>[0];
    try { row = db.prepare(`SELECT ${CLAUDE_RESUME_ROTATION_COLUMNS} FROM sessions WHERE id = ?`).get(current.id) as typeof row; }
    catch { return { kind: "snapshot" }; } // a database without the rotation record
    // A rotation names the id its process was launched on, which an earlier /clear can have moved past the saved one.
    const accounted = row?.resume_provenance === "operator" || row?.resume_rotated_from?.trim() === saved || !!claudeResumeRotation(row);
    return accounted ? { kind: "resume", session: current } : { kind: "snapshot", unexplained: current };
  }
  if (snapshotSourceId !== null && current.id < snapshotSourceId) return { kind: "snapshot" };
  const kind = resumeTypeForRuntime(runtime ?? null);
  // A runtime that resumes nothing has no conversation to follow: the existing path decides.
  if (!kind) return { kind: "snapshot" };
  // The seat's current session is followed whenever it holds an id of the seat's runtime: stopped, lost or exited, and
  // whether the snapshot names an earlier occupant or none. Without that id the seat stops for a decision:
  // its current conversation is known but can't be resumed, so neither an older one nor a fresh start replaces it.
  if (current.resumeType === kind && current.resumeToken?.trim()) return { kind: "resume", session: current };
  // A seat that never reached a ready start, and neither its sessions nor the chosen snapshot recorded a conversation id, has had no
  // conversation, so there is none to keep it on: the existing path.
  if (!seatEverStarted(db, nodeId) && !snapshotSourceToken?.trim() && !rigSessions.some(row => row.nodeId === nodeId && row.resumeToken?.trim())) return { kind: "snapshot" };
  const id = current.id;
  const notInstead = snapshotSourceId === null ? "nor is a fresh conversation started in its place" : "the snapshot's older conversation is not resumed in its place";
  // Only a running session can still record its id (its hooks and the process scan both need the process), so a session
  // that isn't running is advised only the fresh start. A write already on its way may still land (it's keyed by the
  // session alone), so the advice doesn't promise it won't, and says what that changes.
  const next = current.status === "running"
    ? (freshCommand: string | null) => `Launch it again once the id is recorded${freshCommand ? `, or deliberately start only this seat fresh: ${freshCommand}` : `. ${NO_FRESH_START}`}.`
    : (freshCommand: string | null) => `That session isn't running, so its id isn't expected to be recorded (if one already on its way is, launching again resumes that conversation)${freshCommand
      ? `; to start only this seat, start it fresh deliberately: ${freshCommand}` : `. ${NO_FRESH_START}. If you know the id, pipe it to: rig seat set-resume-token ${shellWord(current.sessionName)} --token-stdin --reason "<why>"`}.`;
  return { kind: "decide", error: (logicalId, freshCommand) => `${logicalId}'s current session (${id}) isn't the one this snapshot would resume, and its conversation id isn't recorded. No session was started: ${notInstead}. ${next(freshCommand)}` };
}

/** Said by a restore and its plan when a seat comes back in the snapshot's conversation although its record holds another. */
export function unexplainedConversationWarning(logicalId: string, rigName: string, session: Pick<Session, "id" | "sessionName">): string {
  return `${logicalId}: this seat's record (session ${session.id}) holds another conversation id than the snapshot, and nothing shows which one is later. The snapshot's conversation is the one resumed. If the other is the right one, stop the seat, pipe its id to: rig seat set-resume-token ${shellWord(session.sessionName)} --token-stdin --reason "<why>", then run: ${resumeSeatCommand(logicalId, rigName)}.`;
}

const NO_FRESH_START = "The seat has no saved startup context, so it can't be started fresh";

type ConversationSeat = { id: string; logicalId: string; runtime: string | null; restorePolicy?: string | null };

/** Which conversation each seat's latest is, for an explicit up of the whole rig: apply and its plan both decide by this. */
export interface ExplicitUpConversations {
  /** What the seat comes back in, given the snapshot's own choice for it. `snapshot` leaves the decision to the snapshot. */
  follow(seat: ConversationSeat, source: Pick<Session, "id" | "resumeToken"> | null): CurrentSeatSessionFollow;
  /** Whether a relaunch of the seat was cut off, so that its record, not a capture, names its conversation. */
  interrupted(nodeId: string): boolean;
  /** The command that resumes the seat's latest conversation, when that conversation is known. */
  resumeCommand(seat: ConversationSeat): string | undefined;
}

/**
 * Whole-rig up follows a seat's current session as `rig launch <rig> <seat>` does, with one difference: it names no seat, so
 * a seat the snapshot has no occupant for comes back only when the rig's own down or an interrupted relaunch ended it. A seat
 * somebody stopped itself stays down, and so does one whose end nothing explains; both are told the command that resumes them.
 * Reads only.
 */
export function explicitUpConversations(db: Database.Database, rig: RigWithRelations["rig"]): ExplicitUpConversations {
  const sessions = new SessionRegistry(db).getSessionsForRig(rig.id);
  const current = (seat: ConversationSeat, source: Pick<Session, "id" | "resumeToken"> | null): CurrentSeatSessionFollow => {
    if ((seat.restorePolicy ?? "resume_if_possible") !== "resume_if_possible") return { kind: "snapshot" };
    const follow = followCurrentSeatSession(db, sessions, rig.id, seat.id, source?.id ?? null, seat.runtime, source?.resumeToken);
    // The snapshot's own session has no id either, so no older conversation could come back: its stop says what to do.
    return follow.kind === "decide" && source && !source.resumeToken?.trim() ? { kind: "snapshot" } : follow;
  };
  return {
    follow: (seat, source) => source || stoppedWithRig(db, seat.id) || (interruptedStartSession(db, seat.id) && lastStopOf(db, seat.id) !== "seat")
      ? current(seat, source) : { kind: "snapshot" },
    interrupted: (nodeId) => interruptedStartSession(db, nodeId) !== null,
    resumeCommand: (seat) => current(seat, null).kind === "resume" ? resumeSeatCommand(seat.logicalId, rig.name) : undefined,
  };
}

/** `explicitUp`: the caller restores with `preserveStoppedInitial` (assessSnapshotCurrentOccupants). */
export function snapshotMatchesCurrentOccupants(db: Database.Database, rig: RigWithRelations, snapshot: Snapshot, explicitUp = false): boolean {
  return assessSnapshotCurrentOccupants(db, rig, snapshot, explicitUp).matches;
}

/** What to do when neither a snapshot nor current state can restore the whole rig: resume each seat whose latest conversation
 *  is known, and only without one start fresh. A launch reads a snapshot, so a rig with none takes one first. */
export function noRestoreSourceAdvice(db: Database.Database, rig: RigWithRelations, hasSnapshot: boolean): string {
  const conversations = explicitUpConversations(db, rig.rig);
  const commands = rig.nodes.flatMap(node => conversations.resumeCommand(node) ?? []);
  if (commands.length === 0) return "Start fresh with: rig up <spec-path>";
  return `${hasSnapshot ? "Resume" : `Take a snapshot with: rig snapshot ${rig.rig.id}, then resume`} each seat's latest conversation with: ${commands.join("; ")}`;
}

export function stoppedSnapshotReason(logicalId: string, rigName: string, resumeCommand?: string): string {
  return `Seat '${logicalId}' was deliberately stopped in the current generation and this snapshot. It remains stopped.${resumeCommand ? ` To resume its latest conversation, run: ${resumeCommand}.` : ""} To explicitly start this seat in a new conversation, run: ${freshSeatLaunchCommand(logicalId, rigName)}.`;
}

/**
 * Determines whether current persisted DB state is sufficient to synthesize a
 * restore snapshot after volatile runtime state (tmux) disappeared.
 *
 * This is intentionally conservative. It does not claim provider continuity by
 * itself; it only says the existing restore orchestrator has enough persisted
 * input to attempt a normal restore from an on-demand snapshot.
 *
 * Both selection paths that fall back to an auto-rehydrate capture (`rig start`'s
 * POST /api/rigs/:id/up and chooseRestoreSnapshot for `rig up --existing` and
 * daemon start) decide here, and restore-check reports the same answer.
 */
export function assessCurrentStateRehydrateEligibility(
  db: Database.Database,
  rig: RigWithRelations,
): CurrentStateRehydrateEligibility {
  const blockers: string[] = [];

  if (rig.nodes.length === 0) {
    blockers.push("rig has no nodes to rehydrate");
  }

  const sessions = db.prepare(
    `SELECT node_id, resume_token
       FROM sessions
       WHERE node_id IN (${rig.nodes.map(() => "?").join(",") || "NULL"})
         AND status NOT IN ('superseded', 'exited')
       ORDER BY id DESC`
  ).all(...rig.nodes.map((node) => node.id)) as Array<{ node_id: string; resume_token: string | null }>;

  if (rig.nodes.length > 0 && sessions.length === 0) {
    blockers.push("rig has no persisted sessions to rehydrate");
  }

  const sessionByNode = new Map<string, Array<{ resume_token: string | null }>>();
  for (const session of sessions) {
    const rows = sessionByNode.get(session.node_id) ?? [];
    rows.push(session);
    sessionByNode.set(session.node_id, rows);
  }

  // A seat with neither saved startup context nor a resume token would start blank, so it blocks, with one exception.
  // Under the default restore policy (resume_if_possible), when its current occupant resolves unambiguously, as the
  // auto-rehydrate capture resolves it, restore starts nothing for it: the capture keeps that row and its null token, and
  // restore stops the seat as awaiting-decision before any launch while the other seats resume from their own current
  // rows. No token comes from an older row, and the occupant match is unchanged. The exception needs another seat that
  // doesn't block. That seat isn't promised to start: an agent seat whose current occupant has no token stops the same
  // way even with startup context. So when the exception applies, every agent seat that will wait is named, and the
  // result says when none starts.
  // A seat a person stopped before its first start doesn't block either: restore keeps it down rather than starting it
  // blank. It doesn't start, so it isn't the other seat the exception needs.
  const seats: Array<{ node: RigWithRelations["nodes"][number]; blocker: string | null; isAgentRuntime: boolean; keptDown?: true }> = [];
  for (const node of rig.nodes) {
    const runtime = node.runtime ?? "";
    const isAgentRuntime = runtime.length > 0 && runtime !== "terminal";
    if (stopBeforeStart(db, node.id)) {
      seats.push({ node, blocker: null, isAgentRuntime, keptDown: true });
      continue;
    }
    const hasStartupContext = !!db.prepare(
      "SELECT 1 FROM node_startup_context WHERE node_id = ? LIMIT 1"
    ).get(node.id);
    const hasResumeToken = (sessionByNode.get(node.id) ?? []).some((session) =>
      typeof session.resume_token === "string" && session.resume_token.length > 0
    );

    // A resume token is enough for a pod-aware seat too: restore resumes it with an empty plan and names the gap.
    const blocker = node.podId && !hasStartupContext && !hasResumeToken
      ? `node ${node.logicalId} is pod-aware but has no persisted startup context or resume token`
      : isAgentRuntime && !hasStartupContext && !hasResumeToken
        ? `node ${node.logicalId} has runtime ${runtime} but no startup context or resume token`
        : null;
    seats.push({ node, blocker, isAgentRuntime });
  }
  // Read once, and only for a rig with a seat that would otherwise block: a rig with none is assessed as before.
  const awaitsDecision = seats.some((seat) => seat.blocker) ? tokenlessResumeOccupants(db, rig) : undefined;
  const eligibleSeats = seats.filter((seat) => !seat.blocker && !seat.keptDown).length;
  const waiting = awaitsDecision && eligibleSeats > 0 ? seats.filter((seat) => seat.blocker && awaitsDecision(seat.node)) : [];
  blockers.push(...seats.filter((seat) => seat.blocker && !waiting.includes(seat)).map((seat) => seat.blocker!));
  const waitingWithContext = awaitsDecision && waiting.length > 0
    ? seats.filter((seat) => !seat.blocker && !seat.keptDown && seat.isAgentRuntime && awaitsDecision(seat.node))
    : [];
  const awaitingDecision = [
    ...waiting.map((seat) => `node ${seat.node.logicalId} has no persisted startup context or resume token: restore keeps its current session and leaves it unstarted, waiting for a decision; without startup context it can't be started fresh`),
    ...waitingWithContext.map((seat) => `node ${seat.node.logicalId} has saved startup context but no resume token: restore leaves it unstarted, waiting for a decision`),
  ];
  const ok = blockers.length === 0;

  return {
    ok,
    blockers,
    ...(awaitingDecision.length > 0 ? { awaitingDecision } : {}),
    ...(ok && awaitingDecision.length + seats.filter((seat) => seat.keptDown).length === rig.nodes.length && rig.nodes.length > 0
      ? { noSeatStarts: true as const } : {}),
  };
}

/** Whether a seat's current occupant, resolved exactly as the auto-rehydrate capture resolves it, is unambiguous, has
 *  no resume token, and restores under resume_if_possible: restore then stops the seat as awaiting-decision before any
 *  launch (the orchestrator's pre-launch stop, which restore-plan-preview forecasts). Read once per rig, and only for a
 *  rig with a seat that would otherwise block. */
function tokenlessResumeOccupants(db: Database.Database, rig: RigWithRelations): (node: RigWithRelations["nodes"][number]) => boolean {
  const nodeIds = rig.nodes.map((node) => node.id);
  // Every row of the rig's seats, as capture records them: the occupant ladder skips superseded and exited rows
  // itself, and the restore policy reads the seat's whole recorded history.
  const rows = db.prepare(
    `SELECT id, node_id AS nodeId, status, restore_policy AS restorePolicy, resume_token AS resumeToken
       FROM sessions WHERE node_id IN (${nodeIds.map(() => "?").join(",") || "NULL"})`
  ).all(...nodeIds) as Array<{ id: string; nodeId: string; status: string | null; restorePolicy: string | null; resumeToken: string | null }>;
  const occupants = deriveRehydrateOccupantsByNode(rows, nodeIds, readFreshOccupantRelations(db, rig.rig.id));
  return (node) => {
    const state = occupants[node.id];
    const occupant = state?.kind === "resolved" ? rows.find((row) => row.id === state.sessionId) : undefined;
    if (!occupant || occupant.resumeToken) return false;
    const recordedSessions = rows.filter((row) => row.nodeId === node.id);
    return effectiveRestorePolicy({ declaredRestorePolicy: node.restorePolicy, savedRuntime: node.runtime, currentRuntime: node.runtime, recordedSessions }, occupant.restorePolicy)
      === "resume_if_possible";
  };
}
