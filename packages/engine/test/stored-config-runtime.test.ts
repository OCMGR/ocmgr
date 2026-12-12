import { randomUUID } from 'node:crypto';
import { devConnector } from '@ocmgr/connector-dev';
import { discordConnector } from '@ocmgr/connector-discord';
import { discourseConnector } from '@ocmgr/connector-discourse';
import { meetupConnector } from '@ocmgr/connector-meetup';
import { stackoverflowConnector } from '@ocmgr/connector-stackoverflow';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackfill } from '../src/backfill.js';
import { backfillPageJob, validateBackfill } from '../src/backfill-jobs.js';
import { createConnection } from '../src/connections.js';
import { runDiscover } from '../src/discover.js';
import { verifyConnection } from '../src/setup.js';

const providers = [
  { connector: devConnector, config: { organization: 'org' } },
  { connector: discordConnector, config: { guildId: '123' } },
  { connector: discourseConnector, config: { baseUrl: 'https://forum.example' } },
  { connector: meetupConnector, config: { urlname: 'group' } },
  { connector: stackoverflowConnector, config: { tags: ['typescript'] } },
];
describe.skipIf(databaseUrl() === null)('stored metadata at connector runtime boundaries', () => {
  let h: TestDatabase;
  beforeAll(async () => {
    h = await freshDatabase();
  });
  afterAll(async () => {
    await h?.close();
  });
  for (const path of [
    'verify',
    'discover',
    'sync backfill',
    'queued validation',
    'queued execution',
  ] as const) {
    it.each(providers)(
      `${path} parses $connector.name settings without dropping user keys`,
      async ({ connector: provider, config }) => {
        const ws = await seedWorkspace(h.system);
        const run = <T>(fn: Parameters<typeof h.db.tenant<T>>[1]) => h.db.tenant(ws, fn);
        const row = await run((tx) =>
          createConnection(tx, { kind: provider.name, config }, provider),
        );
        const expected = provider.configSchema.parse(config);
        const cursor = provider.cursorSchema.parse(
          provider.name === 'discourse' ? { stream: 'users', page: 7 } : {},
        );
        await run((tx) =>
          tx
            .update(schema.connections)
            .set({ backfillCursor: cursor })
            .where(eq(schema.connections.id, row.id)),
        );
        const backfill = vi.fn<Connector['backfill']>(async (ctx, received) => {
          expect(ctx.config).toEqual(expected);
          expect(received).toEqual(cursor);
          return { fragments: [], activities: [], nextCursor: null, stats: {} };
        });
        const verify = vi.fn<Connector['verify']>(async (ctx) => {
          expect(ctx.config).toEqual(expected);
          return { ok: true, message: 'Verified', details: {} };
        });
        const discover = vi.fn<Connector['discover']>(async (ctx) => {
          expect(ctx.config).toEqual(expected);
          return {};
        });
        const connector: Connector = { ...provider, backfill, verify, discover };
        const runtime = {
          connectorFor: () => connector,
          // Reach the config parser with the provider's required credentials.
          credentialsFor: () => ({
            apiKey: 'fixture-key',
            apiUsername: 'fixture-user',
            token: 'fixture-token',
            accessToken: 'fixture-access',
          }),
          publicUrl: 'https://ocmgr.test',
        };
        if (path === 'verify') {
          expect((await verifyConnection(run, row.id, runtime)).ok).toBe(true);
          expect(verify).toHaveBeenCalledOnce();
        } else if (path === 'discover') {
          await runDiscover(row, connector, runtime.credentialsFor());
          expect(discover).toHaveBeenCalledOnce();
        } else if (path === 'sync backfill') {
          expect((await runBackfill(h.db, ws, row.id, connector, {}, { pages: 1 })).done).toBe(
            true,
          );
          expect(backfill).toHaveBeenCalledOnce();
        } else if (path === 'queued validation') {
          await validateBackfill(run, { id: row.id }, runtime.connectorFor);
          await expect(
            validateBackfill(
              run,
              { id: row.id, cursor: { ...cursor, stram: 'typo' } },
              runtime.connectorFor,
            ),
          ).rejects.toThrow();
          expect(backfill).not.toHaveBeenCalled();
        } else {
          await backfillPageJob(runtime).run(
            { workspaceId: ws, connectionId: row.id, deferrals: 0 },
            {
              jobId: randomUUID(),
              jobName: 'ingest.backfill_page',
              db: h.db,
              now: () => new Date(),
              log: () => {},
              enqueue: async () => null,
            },
          );
          expect(backfill).toHaveBeenCalledOnce();
        }
        // Invalid persisted user settings must still fail at the boundary, not be stripped.
        await run((tx) =>
          tx
            .update(schema.connections)
            .set({ config: { ...row.config, baseURL: 'https://typo.example' } })
            .where(eq(schema.connections.id, row.id)),
        );
        await expect(validateBackfill(run, { id: row.id }, runtime.connectorFor)).rejects.toThrow(
          'baseURL',
        );
      },
    );
  }
});
