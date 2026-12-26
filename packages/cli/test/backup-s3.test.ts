/**
 * The off-machine copy, against a real S3 (ADR 0014).
 *
 * Two halves. The first is the parsing and the refusals, which are pure and
 * need nothing. The second stands up a real S3 (RustFS, `./minio.ts`) and
 * makes ocmgr's own signer talk to it: a PUT, the HEAD that verifies it, a
 * listing, a GET, a wrong secret key, and one request whose signature is a
 * single character off — because a signature this code both makes and checks
 * would be the one thing a test could not catch, and a server that did not
 * check it would make every other test here pass for nothing.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackup } from '../src/commands/backup.js';
import {
  downloadObject,
  headObject,
  keyFor,
  listObjects,
  MAX_ATTEMPTS,
  newestDump,
  objectUrl,
  parseS3Url,
  type S3Target,
  s3Request,
  s3TargetFromEnv,
  uploadFile,
} from '../src/commands/backup-s3.js';
import { backupSigningKey, backupTools, hasPostQuantumAge, pqRecipient } from './backup-tools.js';
import { dockerAvailable, type Minio, startMinio } from './minio.js';

const tools = backupTools();

/** `expect(x).not.toBeNull()` does not narrow, and biome forbids the `!`. */
function required<T>(value: T | null): T {
  if (value === null) throw new Error('expected a value, got null');
  return value;
}

const tempDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('reading a bucket out of the environment', () => {
  it('splits an s3:// URL into a bucket and a prefix', () => {
    expect(parseS3Url('s3://dumps')).toEqual({ bucket: 'dumps', prefix: '' });
    expect(parseS3Url('s3://dumps/ocmgr/prod')).toEqual({
      bucket: 'dumps',
      prefix: 'ocmgr/prod',
    });
    // A trailing slash is the shape somebody pastes, not a second prefix level.
    expect(parseS3Url('s3://dumps/prod/')).toEqual({ bucket: 'dumps', prefix: 'prod' });
  });

  it('refuses anything that is not one, by name', () => {
    const diagnostic = expect.objectContaining({
      code: 'CONFIG',
      message: 'The backup location is not an s3:// URL with a bucket name.',
    });
    expect(() => parseS3Url('https://dumps.example')).toThrow(diagnostic);
    expect(() => parseS3Url('s3://profile@dumps/prefix')).toThrow(diagnostic);
    expect(() => parseS3Url('s3://dumps/prod?X-Amz-Signature=fixture')).toThrow(diagnostic);
    expect(() => parseS3Url('s3://dumps/prod?expires=60&X-Amz-Credential=fixture')).toThrow(
      diagnostic,
    );
    expect(parseS3Url('s3://dumps/prod?archive')).toEqual({
      bucket: 'dumps',
      prefix: 'prod?archive',
    });
    expect(() => parseS3Url('s3://')).toThrow(/not an s3:\/\/ URL/);
  });

  it('is quiet with no URL and loud with a URL and no credentials', () => {
    expect(s3TargetFromEnv({})).toBeNull();
    expect(s3TargetFromEnv({ OCMGR_BACKUP_S3_URL: '' })).toBeNull();
    expect(() => s3TargetFromEnv({ OCMGR_BACKUP_S3_URL: 's3://dumps' })).toThrow(
      /AWS_ACCESS_KEY_ID/,
    );
  });

  it('takes the endpoint and the credentials from the standard variables', () => {
    const target = required(
      s3TargetFromEnv({
        OCMGR_BACKUP_S3_URL: 's3://dumps/prod',
        OCMGR_BACKUP_S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com/',
        AWS_ACCESS_KEY_ID: 'k',
        AWS_SECRET_ACCESS_KEY: 's',
      }),
    );
    expect(target).toMatchObject({
      bucket: 'dumps',
      prefix: 'prod',
      endpoint: 'https://acct.r2.cloudflarestorage.com',
      // R2 wants `auto`, and an endpoint that does not care accepts it.
      region: 'auto',
    });
    expect(keyFor(target, 'ocmgr-x.dump.age')).toBe('prod/ocmgr-x.dump.age');
  });

  it('addresses a custom endpoint path-style and AWS virtual-hosted', () => {
    const r2 = required(
      s3TargetFromEnv({
        OCMGR_BACKUP_S3_URL: 's3://dumps/prod',
        OCMGR_BACKUP_S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com',
        AWS_ACCESS_KEY_ID: 'k',
        AWS_SECRET_ACCESS_KEY: 's',
      }),
    );
    expect(objectUrl(r2, 'prod/a.dump')).toBe(
      'https://acct.r2.cloudflarestorage.com/dumps/prod/a.dump',
    );
    const aws = required(
      s3TargetFromEnv({
        OCMGR_BACKUP_S3_URL: 's3://dumps',
        AWS_ACCESS_KEY_ID: 'k',
        AWS_SECRET_ACCESS_KEY: 's',
        AWS_REGION: 'eu-west-2',
      }),
    );
    expect(objectUrl(aws, 'a.dump')).toBe('https://dumps.s3.eu-west-2.amazonaws.com/a.dump');
  });

  it.each(['acct.r2.cloudflarestorage.com', 'https://storage.example/path?profile=test'])(
    'identifies an invalid endpoint without copying its value into diagnostics',
    (endpoint) => {
      expect(() =>
        s3TargetFromEnv({
          OCMGR_BACKUP_S3_URL: 's3://dumps',
          OCMGR_BACKUP_S3_ENDPOINT: endpoint,
          AWS_ACCESS_KEY_ID: 'k',
          AWS_SECRET_ACCESS_KEY: 's',
        }),
      ).toThrow(
        expect.objectContaining({
          code: 'CONFIG',
          message:
            'OCMGR_BACKUP_S3_ENDPOINT is not an http(s) URL containing only a host and optional path.',
        }),
      );
    },
  );
});

describe.skipIf(!dockerAvailable())('against a real S3', () => {
  let minio: Minio;
  let dir: string;

  beforeAll(async () => {
    minio = await startMinio(`cf-${randomUUID().slice(0, 8)}`, 'prod');
    dir = await mkdtemp(join(tmpdir(), 'cf-s3-'));
    tempDirs.push(dir);
  }, 120_000);
  afterAll(() => minio?.stop());

  it('uploads a file, and the HEAD afterwards agrees about it', async () => {
    const path = join(dir, 'one.bin');
    const body = Buffer.from('a dump, more or less');
    await writeFile(path, body);
    const sha256 = createHash('sha256').update(body).digest('hex');

    const up = await uploadFile(minio.target, keyFor(minio.target, 'one.bin'), path, {
      bytes: body.length,
      sha256,
    });
    expect(up.key).toBe('prod/one.bin');
    expect(up.bytes).toBe(body.length);
    // The point of the HEAD: an accepted PUT is not a stored object.
    expect(up.verified).toBe(true);
    expect(up.etag).toBe(createHash('md5').update(body).digest('hex'));

    const head = await headObject(minio.target, 'prod/one.bin');
    expect(head?.bytes).toBe(body.length);
    expect(await headObject(minio.target, 'prod/nothing-here')).toBeNull();
  });

  it('lists what is there and reads a dump back byte for byte', async () => {
    const body = Buffer.from('encrypted bytes'.repeat(1000));
    const path = join(dir, 'ocmgr-20260101T000000Z.dump.age');
    await writeFile(path, body);
    await uploadFile(minio.target, keyFor(minio.target, 'ocmgr-20260101T000000Z.dump.age'), path, {
      bytes: body.length,
      sha256: createHash('sha256').update(body).digest('hex'),
    });

    const listed = await listObjects(minio.target);
    expect(listed.map((o) => o.key)).toContain('prod/ocmgr-20260101T000000Z.dump.age');
    // The manifests and the stray file beside them are not dumps.
    const newest = required(await newestDump(minio.target));
    expect(newest.key).toBe('prod/ocmgr-20260101T000000Z.dump.age');

    const back = join(dir, 'back.age');
    await downloadObject(minio.target, newest.key, back);
    expect(await readFile(back)).toEqual(body);
  });

  it('says which credential was refused rather than "HTTP 403"', async () => {
    const path = join(dir, 'two.bin');
    await writeFile(path, 'x');
    const wrong = { ...minio.target, secretAccessKey: 'not-the-secret' };
    await expect(
      uploadFile(wrong, keyFor(wrong, 'two.bin'), path, {
        bytes: 1,
        sha256: createHash('sha256').update('x').digest('hex'),
      }),
    ).rejects.toThrow(/SignatureDoesNotMatch/);
  });

  /**
   * The property the fixture exists for. A pass-through proxy sits between the
   * signer and the server; with nothing changed the request is a 200, and with
   * one hex digit of `Signature=` changed it has to be a 403. The first answer
   * is what makes the second mean something: it is the same request, through
   * the same proxy, with the same Host header the signature was made over.
   */
  it('is a server that refuses a signature one character off', async () => {
    let tamper = false;
    const upstream = new URL(minio.endpoint);
    const proxy = createServer((req, res) => {
      const headers = { ...req.headers };
      if (tamper) {
        headers.authorization = String(headers.authorization).replace(
          /Signature=([0-9a-f]+)/,
          (_all, sig: string) => `Signature=${sig.slice(0, -1)}${sig.endsWith('0') ? '1' : '0'}`,
        );
      }
      const out = request(
        {
          hostname: upstream.hostname,
          port: upstream.port,
          method: req.method,
          path: req.url,
          headers,
        },
        (answer) => {
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(res);
        },
      );
      out.on('error', () => res.destroy());
      req.pipe(out);
    });
    await new Promise<void>((ready) => proxy.listen(0, '127.0.0.1', ready));
    try {
      const { port } = proxy.address() as AddressInfo;
      const via: S3Target = { ...minio.target, endpoint: `http://127.0.0.1:${port}` };
      const list = {
        method: 'GET',
        key: '',
        query: { 'list-type': '2' },
        payloadSha256: createHash('sha256').update('').digest('hex'),
      };

      expect((await s3Request(via, list)).status).toBe(200);
      tamper = true;
      const refused = await s3Request(via, list);
      expect(refused.status).toBe(403);
      expect(refused.text).toMatch(/SignatureDoesNotMatch/);
    } finally {
      await new Promise((closed) => proxy.close(closed));
    }
  });

  it('refuses a dump too big for one PUT instead of truncating it', async () => {
    const path = join(dir, 'three.bin');
    await writeFile(path, 'x');
    await expect(
      uploadFile(minio.target, 'prod/three.bin', path, {
        bytes: 6 * 1024 * 1024 * 1024,
        sha256: createHash('sha256').update('x').digest('hex'),
      }),
    ).rejects.toThrow(/5 GiB/);
  });
});

/**
 * The whole command, into a bucket: what the nightly job does, minus the
 * schedule. Both files land, the manifest says the copy was verified, and the
 * bytes in the bucket are the bytes on the disk.
 */
describe.skipIf(!dockerAvailable() || databaseUrl() === null || !tools.all)(
  'ocmgr backup, to a bucket',
  () => {
    let t: TestDatabase;
    let minio: Minio;
    let dir: string;
    /**
     * The superuser on the same database, because a dump has to read past
     * FORCE row-level security. `resolveDumpRole` selects a role that can
     * read every tenant before the dump starts.
     */
    let dumpUrl: string;

    beforeAll(async () => {
      t = await freshDatabase();
      const cluster = new URL(databaseUrl() as string);
      cluster.pathname = `/${t.name}`;
      dumpUrl = cluster.toString();
      minio = await startMinio(`cf-${randomUUID().slice(0, 8)}`, 'nightly');
      dir = await mkdtemp(join(tmpdir(), 'cf-backup-'));
      tempDirs.push(dir);
      await seedWorkspace(t.system);
    }, 300_000);
    afterAll(async () => {
      minio?.stop();
      await t?.close();
    });

    it('writes the dump, uploads it with its manifest, and verifies the copy', async () => {
      // A bucket is refused without a recipient (ADR 0014).
      if (!hasPostQuantumAge()) return;
      const result = await runBackup(dumpUrl, {
        dir,
        recipient: pqRecipient,
        s3: minio.target,
        signingKey: backupSigningKey,
      });

      expect(result.manifest.snapshot).toBe(true);
      expect(result.manifest.version).toBe(3);
      expect(result.manifest.signature?.algorithm).toBe('ed25519');
      expect(result.manifest.rows.workspaces).toBe(1);
      expect(result.upload?.verified).toBe(true);
      expect(result.manifest.remote?.verified).toBe(true);
      expect(result.manifest.remote?.key).toMatch(/^nightly\/ocmgr-.*\.dump\.age$/);

      const objects = await listObjects(minio.target);
      expect(objects.map((o) => o.key).sort()).toEqual([
        `nightly/${result.manifest.file}`,
        `nightly/${result.manifest.file}.manifest.json`,
      ]);

      // The manifest in the bucket is the one on the disk, so a restore that
      // only has the bucket has the yardstick too.
      const back = join(dir, 'remote.manifest.json');
      await downloadObject(minio.target, `nightly/${result.manifest.file}.manifest.json`, back);
      expect(JSON.parse(await readFile(back, 'utf8'))).toEqual(result.manifest);

      const dump = join(dir, 'remote.dump');
      await downloadObject(minio.target, `nightly/${result.manifest.file}`, dump);
      const bytes = await readFile(dump);
      expect(bytes.length).toBe(result.manifest.bytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(result.manifest.sha256);
    }, 180_000);

    /**
     * As the owner of tables that FORCE row-level security, pg_dump can fail
     * partway through with a policy error after writing what looks like a backup.
     */
    it('refuses before dumping when the role cannot read past RLS', async () => {
      await expect(runBackup(t.url, { dir, recipient: null, s3: null })).rejects.toThrow(
        /cannot read past row-level security/,
      );
    }, 60_000);

    it('keeps the local copy when there is no bucket, and says nothing left', async () => {
      const result = await runBackup(dumpUrl, { dir, recipient: null, s3: null });
      expect(result.upload).toBeNull();
      expect(result.manifest.remote).toBeNull();
    }, 180_000);
  },
);

describe('an endpoint having a bad minute', () => {
  /** A one-off HTTP server that answers a script of statuses, in order. */
  async function scripted(
    plan: (number | 'drop')[],
  ): Promise<{ target: S3Target; seen: string[]; close: () => Promise<void> }> {
    const { createServer } = await import('node:http');
    const seen: string[] = [];
    let i = 0;
    const server = createServer((req, res) => {
      seen.push(
        `${String(req.headers['x-amz-date'] ?? '')} ${String(req.headers.authorization ?? '')}`,
      );
      const next = plan[Math.min(i++, plan.length - 1)];
      // Read the body first, or a PUT the handler never drains hangs the client.
      req.resume();
      req.on('end', () => {
        if (next === 'drop') return req.socket.destroy();
        res.writeHead(next as number, { etag: '"d41d8cd98f00b204e9800998ecf8427e"' });
        res.end(next === 200 ? '' : '<Error><Code>InternalError</Code></Error>');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    return {
      target: {
        bucket: 'b',
        prefix: '',
        endpoint: `http://127.0.0.1:${port}`,
        region: 'auto',
        accessKeyId: 'k',
        secretAccessKey: 's',
        sessionToken: null,
      },
      seen,
      close: () => new Promise<void>((r) => server.close(() => r())),
    };
  }

  it('tries a 503 again, and signs each attempt afresh', async () => {
    const { target, seen, close } = await scripted([503, 503, 200]);
    try {
      const res = await s3Request(target, { method: 'HEAD', key: 'x', payloadSha256: 'e3b0c442' });
      expect(res.status).toBe(200);
      expect(seen).toHaveLength(3);
      // Every attempt carries its own date and its own signature over it,
      // rather than replaying the first request's headers. A SigV4 signature is
      // valid for fifteen minutes from `x-amz-date`, so a retry after a long
      // timeout that reused the first one would be refused for the wrong
      // reason — and the operator would go looking at their credentials.
      for (const line of seen) {
        expect(line).toMatch(/^\d{8}T\d{6}Z AWS4-HMAC-SHA256 Credential=k\/\d{8}\/auto\/s3\//);
        expect(line).toMatch(/Signature=[0-9a-f]{64}$/);
      }
    } finally {
      await close();
    }
  }, 30_000);

  it('tries a dropped socket again', async () => {
    const { target, seen, close } = await scripted(['drop', 200]);
    try {
      expect(
        (await s3Request(target, { method: 'HEAD', key: 'x', payloadSha256: 'e3b0c442' })).status,
      ).toBe(200);
      expect(seen).toHaveLength(2);
    } finally {
      await close();
    }
  }, 30_000);

  it('does not repeat a 403, which is an answer', async () => {
    // A credential that is wrong is wrong four times. Retrying it turns a clear
    // failure into a slow one and, on a rate-limited endpoint, into a worse one.
    const { target, seen, close } = await scripted([403]);
    try {
      expect(
        (await s3Request(target, { method: 'HEAD', key: 'x', payloadSha256: 'e3b0c442' })).status,
      ).toBe(403);
      expect(seen).toHaveLength(1);
    } finally {
      await close();
    }
  }, 30_000);

  it('gives up rather than retrying for ever, and returns the last answer', async () => {
    const { target, seen, close } = await scripted([500]);
    try {
      expect(
        (await s3Request(target, { method: 'HEAD', key: 'x', payloadSha256: 'e3b0c442' })).status,
      ).toBe(500);
      expect(seen).toHaveLength(MAX_ATTEMPTS);
    } finally {
      await close();
    }
  }, 30_000);
});
