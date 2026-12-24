import { isOpenRigSender } from "../lib/pane-envelope.js";

/** Notes the daemon writes about its own queue bookkeeping, matched by prefix (an owner's note that
 * merely quotes one still counts). `auto-unparked:` and `blocker custody moved ` are recorded under
 * the seat that closed the blocker (queue-repository.ts), so the actor does not reveal them; park and
 * parked-owner wakes (queue-repository.ts, policies/parked-owner-consumer.ts) are excluded under any actor. */
const DAEMON_BOOKKEEPING_NOTE_PREFIXES = ["auto-unparked:", "blocker custody moved ", "park wake ", "parked-owner "] as const;

/** The daemon's own actors: `*@system` (watchdog, queue, stuck-sweep, wake-ladder, claim, ...), the
 * bare `system` that releases or transfers claims when a seat's occupant changes (queue-repository.ts),
 * and OpenRig's own sender (`isOpenRigSender`): the exact `daemon@kernel` (wake escalations, stream intake,
 * the Slack gateway, quiet-release, delivery-deferral, ...) and every `system:*` actor (queue fallback
 * routing, compaction restore notices, health, ...). Other kernel seats (`human@kernel`,
 * `advisor-lead@kernel`) are seats and still count. */
const isSystemActor = (actor: string) => actor === "system" || actor.endsWith("@system") || isOpenRigSender(actor);

/** #2762: a coordination transition is one a seat decided; system actors and daemon bookkeeping notes are not. */
export function isCoordinationTransition(t: { actorSession: string; transitionNote: string | null }): boolean {
  if (isSystemActor(t.actorSession)) return false;
  const note = t.transitionNote;
  return !note || !DAEMON_BOOKKEEPING_NOTE_PREFIXES.some((prefix) => note.startsWith(prefix));
}
