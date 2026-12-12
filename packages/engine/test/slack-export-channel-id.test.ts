/**
 * Slack export messages are keyed on the channel id from channels.json,
 * so renaming a channel cannot duplicate its messages. The name-keyed id
 * is carried as a previous external id to deduplicate legacy imports.
 */
import { join } from 'node:path';
import { createSlackExportConnector, openExport, SlackExportConfig } from '@ocmgr/connector-slack';
import type { ActivityEvent, BackfillPage } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ingest } from '../src/index.js';

const ZIP = join(
  import.meta.dirname,
  '..',
  '..',
  'connectors',
  'slack',
  'test',
  'fixtures',
  'export.zip',
);

async function exportPage(
  connectionId: string,
  ingestRunId: string,
  renamed = false,
): Promise<BackfillPage> {
  return createSlackExportConnector({
    openArchive: async (path) => {
      const archive = await openExport(path);
      if (!renamed) return archive;
      return {
        ...archive,
        files: archive.files.map((file) => ({
          ...file,
          name: file.name.replace(/^general\//, 'lounge/'),
          ...(file.channel === 'general' ? { channel: 'lounge' } : {}),
        })),
        async readJson<T>(name: string): Promise<T> {
          const data = await archive.readJson<T>(name.replace(/^lounge\//, 'general/'));
          if (name === 'channels.json' && Array.isArray(data))
            return data.map((row) =>
              row.name === 'general' ? { ...row, name: 'lounge' } : row,
            ) as T;
          return data;
        },
      };
    },
  }).backfill(
    {
      connectionId,
      ingestRunId,
      config: SlackExportConfig.parse({ path: ZIP, filesPerPage: 100 }),
      credentials: {},
      now: () => '2026-10-06T00:00:00.000Z',
    },
    null,
  );
}

/**
 * The legacy page shape: keyed on the folder name.
 */
function asBefore(activities: readonly ActivityEvent[]): ActivityEvent[] {
  return activities.map(({ previousExternalIds, ...a }) => ({
    ...a,
    externalId: previousExternalIds?.[0] ?? a.externalId,
    payload: { ...a.payload, channel: a.ref?.replace(/^#/, '') },
  }));
}

describe.skipIf(databaseUrl() === null)('Slack export keyed on channel ids', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  const setup = async () => {
    const ws = await seedWorkspace(t.system);
    const ids = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'slack');
      return { connectionId, runId: await seedIngestRun(tx, connectionId) };
    });
    const count = () =>
      t.db.tenant(ws, async (tx) =>
        (
          await tx
            .select({ externalId: schema.activityEvents.externalId })
            .from(schema.activityEvents)
            .where(eq(schema.activityEvents.connectionId, ids.connectionId))
        ).map((r) => r.externalId),
      );
    return { ws, ...ids, count };
  };

  it('recognises rows imported under the channel name, and adds no copy', async () => {
    const { ws, connectionId, runId, count } = await setup();
    const page = await exportPage(connectionId, runId);
    expect(page.activities.length).toBeGreaterThan(0);
    await t.db.tenant(ws, (tx) =>
      ingest(tx, {
        connectionId,
        ingestRunId: runId,
        fragments: page.fragments,
        activities: asBefore(page.activities),
      }),
    );
    const before = await count();
    expect(before.some((id) => id.startsWith('msg:general:'))).toBe(true);
    const again = await t.db.tenant(ws, (tx) =>
      ingest(tx, {
        connectionId,
        ingestRunId: runId,
        fragments: page.fragments,
        activities: page.activities,
      }),
    );
    expect(again.activityEvents).toBe(0);
    expect((await count()).sort()).toEqual(before.sort());
  });

  it('remembers legacy channel evidence across an upgraded import and a later rename', async () => {
    const { ws, connectionId, runId, count } = await setup();
    const page = await exportPage(connectionId, runId);
    await t.db.tenant(ws, (tx) =>
      ingest(tx, {
        connectionId,
        ingestRunId: runId,
        fragments: page.fragments,
        activities: asBefore(page.activities),
      }),
    );
    const before = await count();
    for (const current of [page, await exportPage(connectionId, runId, true)]) {
      const result = await t.db.tenant(ws, (tx) =>
        ingest(tx, {
          connectionId,
          ingestRunId: runId,
          fragments: current.fragments,
          activities: current.activities,
        }),
      );
      expect(result.activityEvents).toBe(0);
      expect((await count()).sort()).toEqual(before.sort());
    }
  });

  it('does not duplicate messages, replies, joins or reactions after a channel rename', async () => {
    const { ws, connectionId, runId, count } = await setup();
    const first = await exportPage(connectionId, runId);
    const renamed = await exportPage(connectionId, runId, true);
    expect(renamed.activities.some((a) => a.ref === '#lounge')).toBe(true);
    expect(renamed.activities.map((a) => a.externalId)).toEqual(
      first.activities.map((a) => a.externalId),
    );
    for (const page of [first, renamed]) {
      const result = await t.db.tenant(ws, (tx) =>
        ingest(tx, {
          connectionId,
          ingestRunId: runId,
          fragments: page.fragments,
          activities: page.activities,
        }),
      );
      if (page === renamed) expect(result.activityEvents).toBe(0);
    }
    expect(await count()).toHaveLength(first.activities.length);
  });

  it('keys a first import on the channel id', async () => {
    const { ws, connectionId, runId, count } = await setup();
    const page = await exportPage(connectionId, runId);
    await t.db.tenant(ws, (tx) =>
      ingest(tx, {
        connectionId,
        ingestRunId: runId,
        fragments: page.fragments,
        activities: page.activities,
      }),
    );
    const stored = await count();
    expect(stored.some((id) => id.startsWith('msg:C1:'))).toBe(true);
    expect(stored.some((id) => id.startsWith('msg:general:'))).toBe(false);
  });
});
