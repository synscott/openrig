/** A host id as the host registry accepts one. */
const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Which daemon a 200 /healthz answer says it is: its host id, null when the answer names none (an older daemon), or
 *  undefined when it isn't a usable answer (not an object, or an id no host can have). Unusable is unknown: it shows neither
 *  this host's daemon nor another one. */
export function daemonSelfIdOf(body: unknown): string | null | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const id = (body as { selfHostId?: unknown }).selfHostId;
  if (id === undefined) return null;
  return typeof id === "string" && HOST_ID.test(id) ? id : undefined;
}
