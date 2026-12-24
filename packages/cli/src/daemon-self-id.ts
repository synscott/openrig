/** A host id as the host registry accepts one. */
const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Which daemon a 200 /healthz answer says it is: its host id, null when the answer names none (an older daemon), or
 *  undefined when it isn't a usable answer: not an object, an id no host can have, or no id in an answer that isn't a daemon's
 *  health (each says status "ok"). Unusable is unknown: it shows neither this host's daemon nor another one. */
export function daemonSelfIdOf(body: unknown): string | null | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const { selfHostId: id, status } = body as { selfHostId?: unknown; status?: unknown };
  if (id === undefined) return status === "ok" ? null : undefined;
  return typeof id === "string" && HOST_ID.test(id) ? id : undefined;
}
