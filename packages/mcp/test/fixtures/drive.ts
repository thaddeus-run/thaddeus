// A scripted MCP client, standing in for an agent where a run needs exact
// timing: it starts an MCP server command, speaks the protocol over its
// stdio, and runs the steps it reads as JSON on its own stdin, printing each
// answer on one line.
//
//   bun drive.ts <command> [args...] < steps.json
//
// A step is {"tool": name, "arguments": {...}} with an optional "save":
// "name" that keeps the answer's `id` (or the value at "path", dotted), so a
// later argument string "{{name}}" is replaced by it; {"sleep": ms}; or
// {"run": "shell command"}, which runs while the server keeps running, such
// as a member renewing the credential.

const [command, ...args] = process.argv.slice(2);
if (command === undefined) throw new Error('usage: drive.ts <command> [args]');
const steps = JSON.parse(await Bun.stdin.text()) as Record<string, unknown>[];

const child = Bun.spawn([command, ...args], {
  stdin: 'pipe',
  stdout: 'pipe',
  stderr: 'inherit',
});
const reader = child.stdout.getReader();
const decoder = new TextDecoder();
let buffered = '';
const pending = new Map<
  number,
  { resolve: (answer: unknown) => void; reject: (error: Error) => void }
>();
// When the server's stdout ends, every request still waiting fails, so the
// driver stops instead of waiting for an answer that cannot come.
// Set once the server's stdout has ended: a request sent after that fails
// at once.
let closed: Error | null = null;
const fail = (why: string): void => {
  closed = new Error(why);
  for (const { reject } of pending.values()) reject(closed);
  pending.clear();
};
void (async () => {
  for (;;) {
    let read: Awaited<ReturnType<typeof reader.read>>;
    try {
      read = await reader.read();
    } catch (error) {
      fail(`the server's stdout failed: ${String(error)}`);
      return;
    }
    const { value, done } = read;
    if (done) {
      fail('the server closed its stdout before answering');
      return;
    }
    buffered += decoder.decode(value, { stream: true });
    let newline = buffered.indexOf('\n');
    while (newline !== -1) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf('\n');
      const answer = JSON.parse(line) as { id: number };
      pending.get(answer.id)?.resolve(answer);
      pending.delete(answer.id);
    }
  }
})();
let next = 1;
const request = (method: string, params?: unknown): Promise<unknown> => {
  if (closed !== null) return Promise.reject(closed);
  const id = next++;
  const answered = new Promise((resolve, reject) =>
    pending.set(id, { resolve, reject })
  );
  void child.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`
  );
  return answered;
};

const saved = new Map<string, unknown>();
const fill = (value: unknown): unknown => {
  if (typeof value === 'string') {
    const whole = /^\{\{(\w+)\}\}$/.exec(value);
    if (whole !== null) return saved.get(whole[1] ?? '');
    return value.replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
      String(saved.get(k))
    );
  }
  if (Array.isArray(value)) return value.map(fill);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, fill(v)])
    );
  }
  return value;
};
const at = (value: unknown, path: string): unknown =>
  path
    .split('.')
    .reduce<unknown>(
      (v, key) => (v as Record<string, unknown> | undefined)?.[key],
      value
    );

const init = (await request('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'drive', version: '1' },
})) as { result: { protocolVersion: string; serverInfo: unknown } };
console.log(
  `initialize → ${JSON.stringify(init.result.serverInfo)} ${init.result.protocolVersion}`
);
void child.stdin.write(
  `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
);

for (const step of steps) {
  if (typeof step.sleep === 'number') {
    console.log(`sleep ${step.sleep} ms`);
    await Bun.sleep(step.sleep);
    continue;
  }
  if (typeof step.run === 'string') {
    const ran = Bun.spawnSync(['bash', '-c', step.run], { stderr: 'inherit' });
    const said = new TextDecoder().decode(ran.stdout).trim().split('\n').at(-1);
    console.log(
      `run ${step.run.split(' ').slice(0, 3).join(' ')}… → exit ${ran.exitCode} ${said ?? ''}`
    );
    continue;
  }
  const name = String(step.tool);
  const answer = (await request('tools/call', {
    name,
    arguments: fill(step.arguments ?? {}),
  })) as { result: { isError: boolean; structuredContent: unknown } };
  const body = answer.result.structuredContent;
  if (typeof step.save === 'string') {
    saved.set(
      step.save,
      at(body, typeof step.path === 'string' ? step.path : 'id')
    );
  }
  console.log(
    `${name}${answer.result.isError ? ' REFUSED' : ''} → ${JSON.stringify(body)}`
  );
}
await child.stdin.end();
process.exit((await child.exited) === 0 ? 0 : 1);

export {};
