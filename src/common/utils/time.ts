/** Cafes are in Kazakhstan; a stored zone that does not exist falls back here. */
export const DEFAULT_TIME_ZONE = 'Asia/Almaty';

export function safeTimeZone(zone?: string | null): string {
  if (!zone) return DEFAULT_TIME_ZONE;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

/** Calendar day at this moment in a time zone, as YYYY-MM-DD. */
export function localDay(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
}

/** How far local time is ahead of UTC at this moment, in ms. */
function offsetMs(at: Date, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
      .formatToParts(at)
      .map((p) => [p.type, Number(p.value)]),
  );
  const local = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return local - Math.trunc(at.getTime() / 1000) * 1000;
}

/** The instant a calendar day begins in a time zone. */
export function startOfDay(day: string, timeZone: string): Date {
  const midnightUtc = new Date(`${day}T00:00:00.000Z`).getTime();
  const guess = new Date(
    midnightUtc - offsetMs(new Date(midnightUtc), timeZone),
  );
  // The offset at midnight itself, in case the clocks change around then.
  return new Date(midnightUtc - offsetMs(guess, timeZone));
}

export function nextDay(day: string): string {
  const next = new Date(`${day}T12:00:00.000Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}
