// Run with bun packages/workspace/test/fixtures/measure-indexed.ts after
// moon run workspace:build. Times the public host call on a local FileBackend,
// including authority rechecks. Setup, signing and writes are outside the timer.
import { TypeScriptAnalyzer } from '@thaddeus.run/graph/typescript';
import { FileBackend } from '@thaddeus.run/persist';

import { authorize, migrated, put, service, tempDir } from '../helpers';

const { dir, cleanup } = tempDir();
try {
  const count = 128;
  const path = (i: number) => `src/f${i}.ts`;
  const source = (i: number, n: number) =>
    `export function f${i}() { return ${n} }\n`;
  const base = Object.fromEntries(
    Array.from({ length: count }, (_, i) => [path(i), source(i, 0)])
  );
  const initial = await service({
    backend: new FileBackend(dir),
    analyzer: () => new TypeScriptAnalyzer(),
  });
  const { owner } = await migrated(initial, [], [base]);
  const asOwner = { kind: 'human' } as const;
  const { id } = await initial.workspaces.create(
    await authorize(initial, owner, 'edit', asOwner),
    { retry: 'measure' }
  );
  const symbol = { kind: 'symbols', name: 'f0' } as const;
  const history = { kind: 'history', path: path(0) } as const;
  for (const query of [history, symbol]) {
    const s = await initial.reopen();
    const read = await authorize(s, owner, 'read', asOwner);
    const edit = await authorize(s, owner, 'edit', asOwner);
    async function measure(repetitions: number, changed = 0) {
      const times: number[] = [];
      let work;
      for (let i = 1; i <= repetitions; i++) {
        if (changed > 0) {
          const batch = changed * 100 + i;
          await s.workspaces.write(edit, id, {
            retry: String(batch),
            edits: Array.from({ length: changed }, (_, j) =>
              put(path(j), source(j, batch))
            ),
          });
        }
        const start = performance.now();
        const result = await s.workspaces.indexed(read, id, query);
        times.push(performance.now() - start);
        if (result.answer.rows.length !== 1)
          throw new Error('expected one match');
        work = result.work;
      }
      times.sort((a, b) => a - b);
      console.log(
        JSON.stringify({
          query: query.kind,
          count,
          changed,
          repetitions,
          medianMs: times[Math.floor(repetitions / 2)],
          p95Ms: times[Math.ceil(repetitions * 0.95) - 1],
          lastWork: work,
        })
      );
    }
    await measure(1);
    await measure(51);
    if (query.kind === 'symbols')
      for (const changed of [1, 8, 32]) await measure(5, changed);
  }
} finally {
  cleanup();
}
