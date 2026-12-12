import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createGitHubConnector } from '../../connectors/github/src/index.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackfill } from '../src/backfill.js';
import { backfillPageJob } from '../src/backfill-jobs.js';
import { setCredentials } from '../src/credentials.js';
import { BackfillJobError, failureSummary } from '../src/errors.js';

describe.skipIf(databaseUrl() === null)('backfill failure retention', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  it.each(['terminal', 'queued', 'job'] as const)(
    'does not persist credentials echoed by the provider during a %s import',
    async (mode) => {
      const token = `test-credential-${randomUUID()}`;
      const personal = 'private-person@example.test';
      const ws = await seedWorkspace(t.system);
      const id = await t.db.tenant(ws, async (tx) => {
        const id = await seedConnection(tx, 'github');
        await tx
          .update(schema.connections)
          .set({ config: { connector: 'github', org: 'example' } })
          .where(eq(schema.connections.id, id));
        await setCredentials(tx, id, { token });
        return id;
      });
      let requests = 0;
      const connector = createGitHubConnector({
        fetch: async (input, init) => {
          const headers = new Headers(
            init?.headers ?? (input instanceof Request ? input.headers : undefined),
          );
          // Exercise the actual Octokit error body and cause chain, including a
          // credential that was decrypted from the vault for this request.
          expect(headers.get('authorization')).toContain(token);
          requests++;
          return new Response(
            JSON.stringify({ message: `Rejected ${headers.get('authorization')} for ${personal}` }),
            { status: 422, headers: { 'content-type': 'application/json' } },
          );
        },
      }) as unknown as Connector;
      if (mode === 'job') {
        const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
        const failure = await job
          .run({ workspaceId: ws, connectionId: id, deferrals: 0 }, {
            db: t.db,
            now: () => new Date(),
            jobId: randomUUID(),
          } as never)
          .catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(BackfillJobError);
        expect(failureSummary(failure)).toMatchObject({ code: 'CONNECTOR', provider_status: 422 });
        expect(JSON.stringify(failure)).not.toContain(token);
        expect(JSON.stringify(failure)).not.toContain(personal);
        expect((failure as Error).cause).toBeUndefined();
      } else
        await expect(
          runBackfill(
            t.db,
            ws,
            id,
            connector,
            {},
            {
              pages: 1,
              ...(mode === 'queued' ? { queuedPageId: randomUUID() } : {}),
            },
          ),
        ).rejects.toThrow(token);
      expect(requests).toBe(1);
      await t.db.tenant(ws, async (tx) => {
        const runs = await tx.select().from(schema.ingestRuns);
        expect(runs).toHaveLength(1);
        expect(runs[0]).toMatchObject({ status: 'failed', connectionId: id });
        expect(runs[0]?.error).toBeTruthy();
        expect(runs[0]?.error).not.toContain(token);
        expect(runs[0]?.error).not.toContain(personal);
        const events = await tx
          .select()
          .from(schema.outboundEvents)
          .where(eq(schema.outboundEvents.topic, 'connection.unhealthy'));
        expect(events).toHaveLength(1);
        expect(JSON.stringify(events[0]?.payload)).not.toContain(token);
        expect(JSON.stringify(events[0]?.payload)).not.toContain(personal);
        expect(runs[0]?.error).toBe('http_422: the provider request failed');
        const [connection] = await tx
          .select()
          .from(schema.connections)
          .where(eq(schema.connections.id, id));
        expect(connection?.status).toBe('error');
        expect(connection?.backfillCursor).toBeNull();
      });
    },
  );
});
