import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { FileBackend, S3Backend } from '@thaddeus.run/persist';

// Opening a server's store from the command line: a data directory, or an
// S3-compatible bucket named as s3://bucket/prefix. docs/s3-backend.md is the
// operator's guide.

/** The --s3-* flags that say how to reach the bucket. */
export interface S3Flags {
  readonly endpoint?: string;
  readonly region?: string;
  readonly pathStyle?: boolean;
}

/** Splits s3://bucket/optional/prefix into its bucket and prefix. */
export function parseS3Url(url: string): { bucket: string; prefix: string } {
  const match = /^s3:\/\/([^/]+)(?:\/(.*))?$/.exec(url);
  if (match === null) {
    throw new TypeError(`expected s3://bucket/prefix, got ${url}`);
  }
  return { bucket: match[1], prefix: match[2] ?? '' };
}

/**
 * An S3Backend for s3://bucket/prefix. Credentials come from the standard
 * AWS chain (environment, shared config and SSO profiles, web identity, ECS
 * and EC2 roles), loaded on first use and again before temporary ones
 * expire. The region is --s3-region, else AWS_REGION or AWS_DEFAULT_REGION,
 * else us-east-1. The endpoint is --s3-endpoint, else AWS_ENDPOINT_URL_S3 or
 * AWS_ENDPOINT_URL, else AWS's own for the region.
 */
export function openS3Backend(
  url: string,
  flags: S3Flags,
  env: Readonly<Record<string, string | undefined>> = process.env
): S3Backend {
  const { bucket, prefix } = parseS3Url(url);
  const credentials = defaultProvider();
  const endpoint =
    flags.endpoint ?? env.AWS_ENDPOINT_URL_S3 ?? env.AWS_ENDPOINT_URL;
  return new S3Backend({
    bucket,
    prefix,
    region:
      flags.region ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? 'us-east-1',
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(flags.pathStyle === undefined ? {} : { pathStyle: flags.pathStyle }),
    credentials: async () => {
      // S3Backend asks again only on first use and shortly before expiry.
      // forceRefresh makes the provider await the new credentials, so a
      // failed refresh rejects here instead of in a detached promise that
      // nothing handles.
      const loaded = await credentials({ forceRefresh: true });
      return {
        accessKeyId: loaded.accessKeyId,
        secretAccessKey: loaded.secretAccessKey,
        ...(loaded.sessionToken === undefined
          ? {}
          : { sessionToken: loaded.sessionToken }),
        ...(loaded.expiration === undefined
          ? {}
          : { expiration: loaded.expiration }),
      };
    },
  });
}

/** A data directory, or a bucket when `location` starts with s3://. */
export function openStore(
  location: string,
  flags: S3Flags,
  env?: Readonly<Record<string, string | undefined>>
): FileBackend | S3Backend {
  return location.startsWith('s3://')
    ? openS3Backend(location, flags, env)
    : new FileBackend(location);
}

/**
 * Lists one key, so a wrong bucket, endpoint or credential fails at startup
 * instead of on the first request.
 */
export async function checkS3Store(backend: S3Backend): Promise<void> {
  const scan = await backend.openScan('');
  try {
    await scan.read(1);
  } finally {
    await scan.close();
  }
}
