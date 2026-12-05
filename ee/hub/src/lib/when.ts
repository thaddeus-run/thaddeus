// A moment as a short date and time, such as "Dec 5, 2026, 2:32 PM", or
// only its time or its day (`part`). With `zone` it reads the same wherever
// it is rendered; without, it follows the reader's own place and language.
export function when(
  at: string | number | Date,
  zone?: 'UTC',
  part: 'both' | 'time' | 'day' = 'both'
): string {
  const date = new Date(at);
  const locale = zone === undefined ? undefined : 'en-US';
  if (part === 'time') {
    return date.toLocaleTimeString(locale, {
      timeStyle: 'short',
      timeZone: zone,
    });
  }
  if (part === 'day') {
    return date.toLocaleDateString(locale, {
      dateStyle: 'medium',
      timeZone: zone,
    });
  }
  return date.toLocaleString(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: zone,
  });
}

// The reader's own calendar day of a moment, as a key to group by, or the
// UTC one with `zone`.
export function dayOf(at: number, zone?: 'UTC'): string {
  const date = new Date(at);
  return zone === 'UTC'
    ? date.toISOString().slice(0, 10)
    : `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}
