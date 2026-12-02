// Generated text for the change page measurements (test/perf/measure.ts),
// which the /__test/seed-patches hook stores as a version's patches. It is
// here, apart from the tenant object, so the measurement and the tests can
// build the same text without the Workers runtime.

/** The most files one seeding call replaces. */
export const SEED_FILES = 50;

/**
 * The most lines one seeding call generates for each side, over all its
 * files: 50 files of 2,500 lines, as each call of the 10M-line measurement
 * held, so a call stays near the CPU and memory measured then.
 */
export const SEED_SIDE_LINES = 125_000;

/**
 * How many files one call seeds when each side holds `lines` lines and the
 * caller asks for `asked`: at most SEED_FILES, and at most as many as keep
 * the call within SEED_SIDE_LINES. Zero when `lines` alone is past it.
 */
export function seedFiles(lines: number, asked: number): number {
  return Math.min(asked, SEED_FILES, Math.floor(SEED_SIDE_LINES / lines));
}

/** The first line of a seeded file's new side, as the page shows it. */
export function seededFirstLine(path: string, lines: number): string {
  return `export const seed_0 = ${lines}; // ${path}`;
}

/**
 * The sides seeded for one changed file: `lines` lines before and after,
 * every one of them changed, each naming the file's path so a measurement
 * can find a file's first line on the page. Line `l` before is
 * `export const seed_<l> = <l>; // <path>`; after, the number is
 * `lines + l`. A side the file does not have stays null.
 */
export function seededSides(
  change: {
    readonly path: string;
    readonly before: string | null;
    readonly after: string | null;
  },
  lines: number
): { before: Uint8Array | null; after: Uint8Array | null } {
  const encoder = new TextEncoder();
  const side = (first: number): Uint8Array => {
    let text = '';
    for (let l = 0; l < lines; l++) {
      text += `export const seed_${l} = ${first + l}; // ${change.path}\n`;
    }
    return encoder.encode(text);
  };
  return {
    before: change.before === null ? null : side(0),
    after: change.after === null ? null : side(lines),
  };
}
