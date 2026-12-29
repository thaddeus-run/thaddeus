import { AuthorityError } from '@thaddeus.run/authority';
import { address, encodeRecord } from '@thaddeus.run/store';
import { WorkspaceError } from '@thaddeus.run/workspace';

import { channel, type Job, type Result } from './channel';
import type { Capture } from './output';
import type { RunQueue } from './queue';

type Attempt = NonNullable<Awaited<ReturnType<RunQueue['claim']>>>;

// A short poll carries only the deadline already committed by the queue.
// Losing authority, cancellation or a failed CAS stops further delivery.
export function remoteRunner(port: number, secret: string) {
  const wire = channel(secret);
  const url = 'http://127.0.0.1:' + port;
  return async (
    attempt: Attempt,
    capture: Capture,
    start: () => Promise<number>,
    stopped: () => boolean
  ): Promise<Result | 'busy'> => {
    const { definition, grant, deadline } = attempt;
    const { identity } = grant;
    const { id } = identity;
    const { workspace, seq, kind, args, paths, artifacts } = definition;
    if (
      kind === 'development' ||
      definition.environment.approval !== 'automatic' ||
      definition.environment.cache !== address(encodeRecord([])) ||
      definition.secrets.length > 0 ||
      Object.keys(definition.inputs).length > 0
    )
      throw new WorkspaceError(
        'scope_denied',
        'Only development checks are supported'
      );
    const send = (until: number, job?: Job, reserve?: string) =>
      fetch(url, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(4000),
        body: wire.seal({ id, until, job, reserve }),
      });
    const pause = () =>
      new Promise<void>((resolve) => setTimeout(resolve, 250));
    let loading: Promise<Uint8Array[]> | undefined;
    let abandoned = false;
    const loadFiles = async () => {
      const source = await attempt.source();
      const files: Uint8Array[] = [];
      for (const path of paths) {
        if (abandoned || stopped()) throw new Error('Lease ended');
        files.push(await source.file(path));
      }
      return files;
    };
    try {
      let response = await send(deadline(), undefined, identity.tenant);
      let files: Uint8Array[] | void;
      for (;;) {
        if (!response.ok) throw new Error('Worker unavailable');
        const reply = await wire.open(response);
        if (reply.id === id && 'busy' in reply) return 'busy';
        if (reply.id !== id || !('granted' in reply))
          throw new Error('Unexpected reservation');
        // Reading a checkpoint can span multiple leases. Keep forwarding
        // the committed deadline until the source is ready for delivery.
        if (reply.granted) {
          loading ??= loadFiles();
          files = await Promise.race([loading, pause()]);
          if (files !== undefined) break;
        } else await pause();
        if (stopped() || deadline() <= Date.now())
          throw new Error('Lease ended');
        response = await send(deadline());
      }
      response = await send(await start(), {
        identity,
        workspace,
        seq,
        kind,
        args,
        paths,
        artifacts,
        files,
        runtime: definition.environment.runtime,
      });
      for (;;) {
        if (!response.ok) throw new Error('Worker unavailable');
        const reply = await wire.open(response);
        if (reply.id !== id || !('log' in reply))
          throw new Error('Unexpected worker response');
        capture.restore(reply);
        if (reply.result !== undefined) return reply.result;
        await pause();
        if (stopped() || deadline() <= Date.now())
          return {
            exitCode: undefined,
            files: null,
            passed: false,
            interrupted: true,
          };
        response = await send(deadline());
      }
    } catch (error) {
      // A broken connection is a lost attempt. Never sign a build failure
      // or publish a partial response supplied by an unavailable runner.
      if (error instanceof AuthorityError || error instanceof WorkspaceError)
        throw error;
      return {
        exitCode: undefined,
        files: null,
        passed: false,
        interrupted: true,
      };
    } finally {
      // A checkpoint read cannot be aborted. On poll failure stop staging
      // more files and hold this dispatch until the current read settles.
      abandoned = true;
      await loading?.catch(() => undefined);
      await send(0).catch(() => undefined);
    }
  };
}
