import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { backupAndRecord } from '../src/commands/backup.js';
import { backupSigningKey, backupTools, hasPostQuantumAge, pqRecipient } from './backup-tools.js';

const tools = backupTools();
const token = 'fixture-session-token-must-not-enter-backup-history';

describe.skipIf(databaseUrl() === null || !tools.all || !hasPostQuantumAge())(
  'successful backup metadata boundary',
  () => {
    let t: TestDatabase;
    let url: string;
    let tenant: string;
    beforeAll(async () => {
      t = await freshDatabase();
      const parsed = new URL(databaseUrl() as string);
      parsed.pathname = `/${t.name}`;
      url = parsed.toString();
      tenant = await seedWorkspace(t.system);
    });
    afterAll(async () => {
      await t?.close();
    });

    it.each(['credential', 'md5', 'mismatch', 'manifest-mismatch', 'multipart'] as const)(
      'retains only locally verified ETags while preserving verification: %s',
      async (mode) => {
        const dir = await mkdtemp(join(tmpdir(), 'ocmgr-backup-success-'));
        const objects = new Map<string, { bytes: number; etag: string }>();
        let receivedToken: string | string[] | undefined;
        const server = createServer((req, res) => {
          receivedToken = req.headers['x-amz-security-token'];
          const key = req.url ?? '';
          if (req.method === 'HEAD') {
            const object = objects.get(key);
            if (!object) {
              res.writeHead(404).end();
              return;
            }
            res.writeHead(200, { 'content-length': object.bytes, etag: `"${object.etag}"` }).end();
            return;
          }
          const hash = createHash('md5');
          let bytes = 0;
          req.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            hash.update(chunk);
          });
          req.on('end', () => {
            const digest = hash.digest('hex');
            const etag =
              mode === 'credential'
                ? String(receivedToken)
                : mode === 'mismatch' ||
                    (mode === 'manifest-mismatch' && key.endsWith('.manifest.json'))
                  ? '0'.repeat(32)
                  : mode === 'multipart'
                    ? `${digest}-2`
                    : digest;
            objects.set(key, { bytes, etag });
            res.writeHead(200, { etag: `"${etag}"` }).end();
          });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
          const address = server.address();
          if (!address || typeof address === 'string') throw new Error('Missing storage listener');
          const outcome = await backupAndRecord(
            url,
            {
              dir,
              // A bucket is refused without a recipient (ADR 0014).
              recipient: pqRecipient,
              signingKey: backupSigningKey,
              s3: {
                bucket: 'fixture',
                prefix: '',
                endpoint: `http://127.0.0.1:${address.port}`,
                region: 'auto',
                accessKeyId: 'fixture-key',
                secretAccessKey: 'fixture-secret',
                sessionToken: token,
              },
            },
            {},
          );
          expect(receivedToken).toBe(token);
          expect(outcome.status).toBe('ok');
          expect(outcome.recorded.id).toBeTruthy();
          const backup = outcome.result;
          if (!backup) throw new Error('Expected a completed backup');
          const verified = mode !== 'mismatch' && mode !== 'manifest-mismatch';
          expect(backup.upload?.verified).toBe(verified);
          expect(backup.manifest.remote?.verified).toBe(mode !== 'mismatch');
          // The app role can read this instance-wide table inside any tenant.
          // This proves the retention boundary, not a REST details endpoint.
          const rows = await t.db.tenant(tenant, (tx) =>
            tx.execute(
              sql`select details, off_machine from ops.backup_runs where id = ${outcome.recorded.id}::uuid`,
            ),
          );
          expect(rows.rows).toHaveLength(1);
          expect(rows.rows[0]?.off_machine).toBe(verified);
          expect(JSON.stringify(rows.rows)).not.toContain(token);
          const etag = objects.get(`/fixture/${backup.manifest.file}`)?.etag;
          const expectedEtag = mode === 'md5' || mode === 'manifest-mismatch' ? etag : null;
          expect(backup.upload?.etag).toBe(expectedEtag);
          expect(backup.manifest.remote?.etag).toBe(expectedEtag);
          expect(await readFile(backup.manifestPath, 'utf8')).not.toContain(token);
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          );
          await rm(dir, { recursive: true, force: true });
        }
      },
    );
  },
);
