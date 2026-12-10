import { FileBackend } from '@thaddeus.run/persist';

import { guardNode, NodeRefusedError } from '../../src/node-guard';

// One server's node guard in its own process, over the directory in argv[2],
// with the heartbeat in argv[3]. It prints `serving <id>` once it may serve,
// then writes `probe/<id>/<n>` through the guarded backend every 20 ms, as a
// busy server would. It prints `refused`, `lost` or `write refused` with the
// reason and exits 3, 4 or 5 when the guard stops it.

const [dir, heartbeat] = process.argv.slice(2);
if (dir === undefined || heartbeat === undefined) {
  throw new Error('usage: node-guard-child.ts <dir> <heartbeat-ms>');
}

let guard;
try {
  guard = await guardNode(new FileBackend(dir), {
    heartbeatMs: Number(heartbeat),
    log: (line) => console.log(`log ${line}`),
  });
} catch (error) {
  if (!(error instanceof NodeRefusedError)) throw error;
  console.log(`refused ${error.message}`);
  process.exit(3);
}
console.log(`serving ${guard.id}`);

void guard.lost.then((reason) => {
  console.log(`lost ${reason}`);
  process.exit(4);
});

const probe = new TextEncoder().encode('probe');
for (let n = 0; ; n++) {
  try {
    await guard.backend.put(`probe/${guard.id}/${n}`, probe);
  } catch (error) {
    console.log(
      `write refused ${error instanceof Error ? error.message : String(error)}`
    );
    // Let the lost handler report the reason first when it is about to.
    await Bun.sleep(50);
    process.exit(5);
  }
  await Bun.sleep(20);
}
