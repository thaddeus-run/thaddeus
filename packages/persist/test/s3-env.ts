import { AwsClient } from 'aws4fetch';

import { S3Backend, type S3BackendOptions } from '../src/s3';

// Where the S3 tests find a bucket. They run against any S3-compatible store
// named by these variables, normally a local MinIO (docs/s3-backend.md says
// how to start one), and are skipped when THADDEUS_TEST_S3_ENDPOINT is unset.
// CI sets THADDEUS_TEST_S3_REQUIRED=1 so a missing store fails the run
// instead of skipping it.
//
//   THADDEUS_TEST_S3_ENDPOINT           http://127.0.0.1:9000
//   THADDEUS_TEST_S3_ACCESS_KEY_ID
//   THADDEUS_TEST_S3_SECRET_ACCESS_KEY
//   THADDEUS_TEST_S3_BUCKET             default thaddeus-test
//   THADDEUS_TEST_S3_REGION             default us-east-1

export interface S3TestConfig {
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly credentials: {
    readonly accessKeyId: string;
    readonly secretAccessKey: string;
  };
}

/** The test store from the environment, or undefined to skip S3 tests. */
export function s3TestConfig(): S3TestConfig | undefined {
  const env = process.env;
  const endpoint = env.THADDEUS_TEST_S3_ENDPOINT;
  if (endpoint === undefined || endpoint === '') {
    if (env.THADDEUS_TEST_S3_REQUIRED === '1') {
      throw new Error(
        'THADDEUS_TEST_S3_REQUIRED=1 but THADDEUS_TEST_S3_ENDPOINT is unset'
      );
    }
    return undefined;
  }
  const accessKeyId = env.THADDEUS_TEST_S3_ACCESS_KEY_ID;
  const secretAccessKey = env.THADDEUS_TEST_S3_SECRET_ACCESS_KEY;
  if (accessKeyId === undefined || secretAccessKey === undefined) {
    throw new Error(
      'THADDEUS_TEST_S3_ENDPOINT needs THADDEUS_TEST_S3_ACCESS_KEY_ID and THADDEUS_TEST_S3_SECRET_ACCESS_KEY'
    );
  }
  return {
    endpoint,
    bucket: env.THADDEUS_TEST_S3_BUCKET ?? 'thaddeus-test',
    region: env.THADDEUS_TEST_S3_REGION ?? 'us-east-1',
    credentials: { accessKeyId, secretAccessKey },
  };
}

/** Creates the test bucket when it does not exist yet. */
export async function ensureBucket(config: S3TestConfig): Promise<void> {
  const client = new AwsClient({
    ...config.credentials,
    service: 's3',
    region: config.region,
    retries: 0,
  });
  const response = await client.fetch(
    new URL(`/${config.bucket}/`, config.endpoint).toString(),
    { method: 'PUT' }
  );
  const text = await response.text();
  if (
    response.status !== 200 &&
    !/BucketAlreadyOwnedByYou|BucketAlreadyExists/.test(text)
  ) {
    throw new Error(`could not create bucket: HTTP ${response.status} ${text}`);
  }
}

let stores = 0;

/** A prefix no other test in this run or an earlier one has used. */
export function freshPrefix(label: string): string {
  stores += 1;
  return `test/${label}-${process.pid}-${Date.now()}-${stores}/`;
}

/** An S3Backend on the test store under `prefix`. */
export function s3Backend(
  config: S3TestConfig,
  prefix: string,
  overrides: Partial<S3BackendOptions> = {}
): S3Backend {
  return new S3Backend({
    bucket: config.bucket,
    endpoint: config.endpoint,
    region: config.region,
    credentials: config.credentials,
    prefix,
    ...overrides,
  });
}
