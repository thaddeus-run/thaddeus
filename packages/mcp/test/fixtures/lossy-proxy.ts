// An HTTP proxy that loses answers: it forwards every request to the
// service, and for the calls named in DROP it breaks the connection after
// the service has answered, so the request applied and the caller never
// learns it: it gets half of the answer. DROP="land:1,write:2" loses the first answer to `land` and the
// second to `write`.
//
//   DROP=... bun lossy-proxy.ts <listen host> <listen port> <service origin>

const [host = '127.0.0.1', port = '0', target = ''] = process.argv.slice(2);
const drops = new Map(
  (process.env.DROP ?? '')
    .split(',')
    .filter((d) => d !== '')
    .map((d) => {
      const [call = '', nth = '1'] = d.split(':');
      return [call, Number(nth)] as const;
    })
);
const seen = new Map<string, number>();
Bun.serve({
  hostname: host,
  port: Number(port),
  async fetch(request) {
    const url = new URL(request.url);
    const call = url.pathname.split('/').at(-1) ?? '';
    const forwarded = await fetch(`${target}${url.pathname}${url.search}`, {
      method: request.method,
      headers: request.headers,
      body: request.method === 'GET' ? undefined : await request.arrayBuffer(),
    });
    const count = (seen.get(call) ?? 0) + 1;
    seen.set(call, count);
    if (drops.get(call) === count) {
      const answer = new Uint8Array(await forwarded.arrayBuffer());
      console.log(
        `dropped the answer to ${call} #${count} (status ${forwarded.status}, ${answer.byteLength} bytes)`
      );
      // The service answered; the caller gets the first half of the answer
      // and then the end of the stream, as when a connection breaks.
      return new Response(answer.slice(0, Math.floor(answer.byteLength / 2)), {
        status: forwarded.status,
        headers: { 'content-type': 'application/json' },
      });
    }
    return forwarded;
  },
});
console.log('proxy listening');

export {};
