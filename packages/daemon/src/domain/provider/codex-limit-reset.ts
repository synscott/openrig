const STATED_RESET_RE = /^(?:([A-Z][a-z]{2}) (\d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}:\d{2} [AP]M)$/;

/** Codex states the reset to the minute, so the limit can last until that minute is over. */
export const STATED_MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * 60_000;

/**
 * The instant a Codex banner's reset text names, in the host's local time, or null when it isn't a form Codex prints.
 * Codex leaves out the date only when the reset is on the day it prints the banner, so an undated time is on `day`.
 * A time the clock shows twice, in the hour it goes back, is the later one: the limit may last until then.
 */
export function codexResetAt(resetText: string | null, day: Date): string | null {
  const stated = STATED_RESET_RE.exec(resetText ?? "");
  if (!stated) return null;
  const [, month, date, year, time] = stated;
  const ms = Date.parse(`${month ? `${month} ${date}, ${year}` : day.toDateString()} ${time}`);
  if (!Number.isFinite(ms)) return null;
  // Date.parse takes the first of two instants the clock shows alike, when it goes back in autumn.
  const first = new Date(ms), turnedBack = (new Date(ms + DAY_MS).getTimezoneOffset() - first.getTimezoneOffset()) * 60_000;
  const second = new Date(ms + Math.max(0, turnedBack));
  return (second.getTimezoneOffset() === first.getTimezoneOffset() ? first : second).toISOString();
}
