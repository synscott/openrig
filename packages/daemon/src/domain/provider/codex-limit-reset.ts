const STATED_RESET_RE = /^(?:([A-Z][a-z]{2}) (\d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}:\d{2} [AP]M)$/;

/** Codex states the reset to the minute, so the limit can last until that minute is over. */
export const STATED_MINUTE_MS = 60_000;

/**
 * The instant a Codex banner's reset text names, in the host's local time, or null when it isn't a form Codex prints.
 * Codex leaves out the date only when the reset is on the day it prints the banner, so an undated time is on `day`.
 */
export function codexResetAt(resetText: string | null, day: Date): string | null {
  const stated = STATED_RESET_RE.exec(resetText ?? "");
  if (!stated) return null;
  const [, month, date, year, time] = stated;
  const ms = Date.parse(`${month ? `${month} ${date}, ${year}` : day.toDateString()} ${time}`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
