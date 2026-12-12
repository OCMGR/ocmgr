import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  downloadObject,
  listObjects,
  objectUrl,
  s3TargetFromEnv,
  uploadFile,
} from '../src/commands/backup-s3.js';
import { EnvSchema } from '../src/doctor/env.js';

it.each(['127.0.0.1', '::1'])(
  'backs up and retrieves through a literal %s endpoint',
  async (host) => {
    const body = Buffer.from('encrypted backup fixture');
    const key = 'prod/ocmgr-20261024T120000Z.dump.age';
    const etag = createHash('md5').update(body).digest('hex');
    const seen: { method: string; host: string; authorization: string }[] = [];
    let stored = Buffer.alloc(0);
    const server = createServer(async (req, res) => {
      seen.push({
        method: req.method ?? '',
        host: req.headers.host ?? '',
        authorization: req.headers.authorization ?? '',
      });
      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        stored = Buffer.concat(chunks);
        res.setHeader('etag', `"${etag}"`);
        res.end();
      } else if (req.url?.includes('list-type=2')) {
        res.end(
          `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${key}</Key><Size>${body.length}</Size><LastModified>2026-10-24</LastModified></Contents></ListBucketResult>`,
        );
      } else {
        res.setHeader('content-length', stored.length);
        res.setHeader('etag', `"${etag}"`);
        res.end(req.method === 'HEAD' ? undefined : stored);
      }
    });
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-s3-address-'));
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, host, resolve);
      });
      const authority = `${host === '::1' ? '[::1]' : host}:${(server.address() as AddressInfo).port}`;
      const endpoint = `http://${authority}`;
      expect(
        EnvSchema.pick({ OCMGR_BACKUP_S3_ENDPOINT: true }).safeParse({
          OCMGR_BACKUP_S3_ENDPOINT: endpoint,
        }).success,
      ).toBe(true);
      const target = s3TargetFromEnv({
        OCMGR_BACKUP_S3_URL: 's3://backups/prod',
        OCMGR_BACKUP_S3_ENDPOINT: endpoint,
        AWS_ACCESS_KEY_ID: 'fixture',
        AWS_SECRET_ACCESS_KEY: 'fixture',
      });
      if (!target) throw new Error('fixture target was not configured');
      const source = join(dir, 'source.age');
      const destination = join(dir, 'download.age');
      await writeFile(source, body);
      expect(
        await uploadFile(target, key, source, {
          bytes: body.length,
          sha256: createHash('sha256').update(body).digest('hex'),
        }),
      ).toMatchObject({ verified: true, bytes: body.length, url: `${endpoint}/backups/${key}` });
      expect(await listObjects(target)).toEqual([
        { key, bytes: body.length, lastModified: '2026-10-24' },
      ]);
      await downloadObject(target, key, destination);
      expect(await readFile(destination)).toEqual(body);
      expect(stored).toEqual(body);
      expect(objectUrl(target, key)).toBe(`${endpoint}/backups/${key}`);
      expect(seen.map((request) => request.method)).toEqual(['PUT', 'HEAD', 'GET', 'GET']);
      for (const request of seen) {
        expect(request.host).toBe(authority);
        expect(request.authorization).toContain('SignedHeaders=host;');
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
