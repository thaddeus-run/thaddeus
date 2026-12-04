// Byte amounts as an operator types them and as pages print them. This file
// imports nothing, so a page can use it without pulling in server code.

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

/**
 * Reads a limit as `moonx hub:limits` takes it: a positive whole number of
 * bytes, or a whole number followed by `MiB` or `GiB`, such as `20GiB`.
 * `default` answers null, which clears the value so the default applies.
 * Anything else, including zero, a fraction or a value past what a number
 * holds exactly, answers undefined.
 */
export function parseBytes(text: string): number | null | undefined {
  if (text === 'default') return null;
  const match = /^([1-9][0-9]*)(MiB|GiB)?$/.exec(text);
  if (match === null) return undefined;
  const unit = match[2] === 'GiB' ? GIB : match[2] === 'MiB' ? MIB : 1;
  const bytes = Number(match[1]) * unit;
  return Number.isSafeInteger(bytes) ? bytes : undefined;
}

/**
 * Prints a byte amount in whole GiB or MiB where it divides evenly, such as
 * `5 GiB`, and otherwise in bytes.
 */
export function formatBytes(bytes: number): string {
  if (bytes !== 0 && bytes % GIB === 0) return `${bytes / GIB} GiB`;
  if (bytes !== 0 && bytes % MIB === 0) return `${bytes / MIB} MiB`;
  return bytes === 1 ? '1 byte' : `${bytes} bytes`;
}

/**
 * A wait in whole hours, rounded up, as pages print when a limit eases:
 * `9h`, or `3d 4h` from a day on.
 */
export function duration(seconds: number): string {
  const hours = Math.max(1, Math.ceil(seconds / 3600));
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return rest === 0 ? `${days}d` : `${days}d ${rest}h`;
}

const UNITS = ['KiB', 'MiB', 'GiB', 'TiB'];

/**
 * A byte amount rounded for a page, such as `11.8 MiB`, `340 MiB` or
 * `5 GiB`: one decimal below 100 of a unit, none from 100 on, and whole
 * bytes below 1 KiB. Pages put the exact count in a `title` beside it.
 */
export function shortBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  const text =
    value < 100
      ? value.toFixed(1).replace(/\.0$/, '')
      : String(Math.round(value));
  return `${text} ${UNITS[unit]}`;
}
