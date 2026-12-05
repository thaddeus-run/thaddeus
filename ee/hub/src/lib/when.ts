// A moment in the reader's own place and language, as a short date and
// time such as "Dec 5, 2026, 2:32 PM", or only its time (`part`).
export function when(
  at: string | number | Date,
  part: 'both' | 'time' = 'both'
): string {
  const date = new Date(at);
  return part === 'time'
    ? date.toLocaleTimeString(undefined, { timeStyle: 'short' })
    : date.toLocaleString(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
      });
}

// The same moment in UTC, as "2026-12-05 14:32 UTC", or only its time or
// its day. It is put together by hand so that the server and every browser
// write the very same characters: the formatter each of them ships words a
// date its own way, and a page's first render must match what the server
// sent.
export function stamp(
  at: string | number | Date,
  part: 'both' | 'time' | 'day' = 'both'
): string {
  const date = new Date(at);
  const two = (n: number): string => String(n).padStart(2, '0');
  const day = `${date.getUTCFullYear()}-${two(date.getUTCMonth() + 1)}-${two(date.getUTCDate())}`;
  const time = `${two(date.getUTCHours())}:${two(date.getUTCMinutes())} UTC`;
  return part === 'day' ? day : part === 'time' ? time : `${day} ${time}`;
}

// The reader's own calendar day of a moment, as a key to group by, or the
// UTC one with `zone`.
export function dayOf(at: number, zone?: 'UTC'): string {
  const date = new Date(at);
  return zone === 'UTC'
    ? date.toISOString().slice(0, 10)
    : `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}
