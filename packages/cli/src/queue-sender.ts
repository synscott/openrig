import type { DaemonClient } from "./client.js";

/** How long the local daemon may take to say which host it is before a by-id request to another host. A stalled daemon can
 *  take seconds. */
const SENDER_HOST_WAIT_MS = 5_000;

/** The daemon's host id: null when it reports none, undefined when it can't be read. */
export async function daemonSelfHostId(client: DaemonClient, timeoutMs = 1_000): Promise<string | null | undefined> {
  try {
    const health = await client.get<{ selfHostId?: unknown }>("/healthz", { timeoutMs });
    if (health.status !== 200) return undefined;
    return typeof health.data?.selfHostId === "string" && health.data.selfHostId ? health.data.selfHostId : null;
  } catch {
    return undefined;
  }
}

/** Who a by-id request to another host says sent it (#3269): the local daemon's host id, the sender that daemon relays
 *  creates as, so the remote finds this sender's item when it keeps it under another id. `senderUnknown`: no sender can be
 *  named, so the remote uses the row under the id and names the other items that arrived under it. */
export interface QueueSender { sender?: string; senderUnknown?: true }

/** The `?sender=` a by-id request to a remote host carries, `?senderUnknown=1` without a host id, or nothing. */
export function senderQuery(target: QueueSender): string {
  return target.sender ? `?sender=${encodeURIComponent(target.sender)}` : target.senderUnknown ? "?senderUnknown=1" : "";
}

/** The sender of a by-id request from `local`'s daemon to the host named `remote`. "local" when that names this daemon
 *  itself, as create's does (the daemon's resolvesToLocalHost). A write whose sender can't be read is refused: the remote
 *  would write the row under the id, which can be another sender's item. */
export async function queueSenderFor(local: DaemonClient, remote: string, write: boolean): Promise<QueueSender | "local" | { error: string; message: string }> {
  const sender = await daemonSelfHostId(local, SENDER_HOST_WAIT_MS);
  if (sender === remote) return "local";
  if (write && sender === undefined) {
    return { error: "sender_host_unconfirmed", message: `Host ${remote}: the local daemon couldn't confirm which host it is. Without that, the other host could change another sender's item under this id. Nothing was sent. If trying again doesn't help, check 'rig daemon status'.` };
  }
  // A client that marks its origin unknown, or names no seat, sends creates whose sender the remote couldn't record, and
  // a daemon whose host id is missing (or, for a read only, can't be read) names none: these say the sender is unknown,
  // so the remote decides on the items it has and never takes one of its rows as proven.
  const identity = typeof local.senderIdentity === "function" ? await local.senderIdentity().catch(() => null) : null;
  const unprovenClient = !!identity && (identity.originUnknown || identity.session === undefined);
  return sender && !unprovenClient ? { sender } : { senderUnknown: true };
}
