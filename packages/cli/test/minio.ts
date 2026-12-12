/**
 * A real S3 for the backup tests.
 *
 * `packages/cli/src/commands/backup-s3.ts` signs its own requests rather than
 * importing the AWS SDK, which is a good trade only if something checks the
 * signature. A fake server in-process would check this code against this code's
 * own idea of SigV4 — the one thing that cannot be wrong in a way the test
 * would notice. RustFS verifies the signature the way S3 does, so a canonical
 * request assembled wrongly is a 403 here; `backup-s3.test.ts` proves it on
 * every run by sending one request with a single character of its signature
 * changed.
 *
 * RustFS is an Apache-2.0 S3 implementation. It answers a wrong secret or a
 * changed query, host, date or region with `SignatureDoesNotMatch`, an unknown
 * key with `InvalidAccessKeyId`, and an anonymous request with 403.
 *
 * The container is per test file rather than shared like Postgres: it holds
 * nothing anybody else wants, starts in about a second, and a bucket named the
 * same in two files at once would make the listings interfere. */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { type S3Target, s3Request } from '../src/commands/backup-s3.js';

// The Docker Hub release, pinned to the multi-platform index (arm64 + amd64).
// Keep deploy/.env.example on the same image; test/minio-image.test.ts checks it.
// An override must be a RustFS-shaped image (its entrypoint, its RUSTFS_* keys);
// OCMGR_TEST_MINIO_IMAGE is accepted as a compatibility alias.
const IMAGE =
  process.env.OCMGR_TEST_S3_IMAGE ??
  process.env.OCMGR_TEST_MINIO_IMAGE ??
  'docker.io/rustfs/rustfs:1.0.0@sha256:8cc9801755448b71a786705ce76692c77e14936cccd87cf2fc31842e58f4d1ff';
const USER = 'ocmgrtest';
const PASSWORD = 'ocmgrtest-secret';

export interface Minio {
  /** `http://127.0.0.1:<port>` — what goes in OCMGR_BACKUP_S3_ENDPOINT. */
  endpoint: string;
  target: S3Target;
  /** The environment a `ocmgr backup` subprocess needs to reach it. */
  env: Record<string, string>;
  stop(): void;
}

export function dockerAvailable(): boolean {
  return spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
}

async function waitFor(url: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`the S3 server did not become ready: ${String(last)}`);
}

/** Start an S3 server, make the bucket, and hand back a target pointed at it. */
export async function startMinio(bucket = 'ocmgr-backups', prefix = ''): Promise<Minio> {
  const name = `ocmgr-s3-${process.pid}-${Date.now()}`;
  execFileSync('docker', [
    'run',
    '-d',
    '--rm',
    '--name',
    name,
    '-e',
    `RUSTFS_ACCESS_KEY=${USER}`,
    '-e',
    `RUSTFS_SECRET_KEY=${PASSWORD}`,
    '-p',
    '127.0.0.1::9000',
    // The entrypoint serves the image's declared /data volume, which `rm -v`
    // below takes away with the container.
    IMAGE,
  ]);
  const stop = () => {
    spawnSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' });
  };
  try {
    const mapping = execFileSync('docker', ['port', name, '9000/tcp'], { encoding: 'utf8' });
    const port = mapping.trim().split('\n')[0]?.split(':').pop();
    if (port === undefined) throw new Error(`could not read the mapped port from ${mapping}`);
    const endpoint = `http://127.0.0.1:${port}`;
    await waitFor(`${endpoint}/health`);
    const target: S3Target = {
      bucket,
      prefix,
      endpoint,
      region: 'us-east-1',
      accessKeyId: USER,
      secretAccessKey: PASSWORD,
      sessionToken: null,
    };
    // The bucket is made with the same signer everything else uses, which is
    // both convenient and one more request the server has to accept the signature of.
    // /health can answer 200 while the S3 layer still answers 503 during
    // startup, so the bucket request is retried. A 4xx is an answer and stays
    // the error it is.
    const emptySha256 = createHash('sha256').update('').digest('hex');
    const deadline = Date.now() + 60_000;
    let made = await s3Request(target, { method: 'PUT', key: '', payloadSha256: emptySha256 });
    while (made.status >= 500 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      made = await s3Request(target, { method: 'PUT', key: '', payloadSha256: emptySha256 });
    }
    if (made.status < 200 || made.status >= 300) {
      throw new Error(`could not create the bucket: HTTP ${made.status} ${made.text}`);
    }
    return {
      endpoint,
      target,
      env: {
        OCMGR_BACKUP_S3_URL: `s3://${bucket}${prefix === '' ? '' : `/${prefix}`}`,
        OCMGR_BACKUP_S3_ENDPOINT: endpoint,
        OCMGR_BACKUP_S3_REGION: 'us-east-1',
        AWS_ACCESS_KEY_ID: USER,
        AWS_SECRET_ACCESS_KEY: PASSWORD,
      },
      stop,
    };
  } catch (err) {
    stop();
    throw err;
  }
}
