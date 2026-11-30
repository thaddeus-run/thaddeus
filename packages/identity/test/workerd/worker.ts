// Fixture Worker for workerd.test.ts. It loads @thaddeus.run/identity the way
// a Cloudflare Worker must: the workerd subpath first, then the package.
import '@thaddeus.run/identity/workerd';
import { cryptoBackend, Identity, ready } from '@thaddeus.run/identity';
import sodium from 'libsodium-wrappers-sumo';

const encoder = new TextEncoder();

// Runs one benchmark loop. workerd stops its clocks while code runs, so the
// test times the whole request from outside and subtracts an empty request.
function bench(op: string | null, count: number): void {
  if (op === 'sign') {
    const id = Identity.create();
    const message = encoder.encode('thaddeus.bench.v1');
    for (let i = 0; i < count; i++) {
      if (!id.toPublic().verify(message, id.sign(message))) {
        throw new Error('signature did not verify');
      }
    }
  } else if (op === 'seal') {
    const key = sodium.crypto_aead_xchacha20poly1305_ietf_keygen();
    const nonce = new Uint8Array(24);
    const plain = new Uint8Array(5 * 1024 * 1024).map((_, i) => i & 0xff);
    for (let i = 0; i < count; i++) {
      const sealed = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
        plain,
        null,
        null,
        nonce,
        key
      );
      sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
        null,
        sealed,
        null,
        nonce,
        key
      );
    }
  }
}

export default {
  async fetch(request: Request): Promise<Response> {
    await ready();
    const url = new URL(request.url);
    if (url.pathname === '/check') {
      const id = Identity.create();
      const message = encoder.encode('hello');
      const signature = id.sign(message);
      return Response.json({
        verifies: id.toPublic().verify(message, signature),
        tamperedVerifies: id
          .toPublic()
          .verify(encoder.encode('hellp'), signature),
        backend: cryptoBackend(),
      });
    }
    if (url.pathname === '/bench') {
      bench(
        url.searchParams.get('op'),
        Number(url.searchParams.get('n') ?? '0')
      );
      return new Response('ok');
    }
    return new Response('not found', { status: 404 });
  },
};
