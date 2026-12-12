import type { ActivityEvent } from '@ocmgr/core';
import { afterTenantCommit, schema, TenantPostCommitError } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { type IngestInput, ingest } from '../src/ingest.js';
import { ingestSavepoint } from '../src/ingest-transaction.js';
import { redactMember } from '../src/redact.js';
import { listConnections } from '../src/unmerge.js';

describe.skipIf(databaseUrl() === null)('connection last event occurrence', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('advances from inserted activity, preserves the maximum through historical pages and replay, and stays tenant scoped', async () => {
    const ws = await seedWorkspace(t.system);
    const other = await seedWorkspace(t.system);
    const data = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const empty = await seedConnection(tx);
      const ingestRunId = await seedIngestRun(tx, connectionId);
      const activity = (externalId: string, occurredAt: string): ActivityEvent => ({
        source: 'github',
        connectionId,
        ingestRunId,
        externalId,
        identityExternalId: 'person',
        type: 'comment',
        occurredAt,
        payload: {},
      });
      const first = activity('one', '2026-09-02T09:00:00.000Z');
      const input = { connectionId, ingestRunId, fragments: [], activities: [first] };
      await ingest(tx, input);
      // Reusing a provider ID with a new timestamp is a duplicate, not new activity.
      expect(
        (
          await ingest(tx, {
            ...input,
            activities: [{ ...first, occurredAt: '2026-10-01T00:00:00Z' }],
          })
        ).activityEvents,
      ).toBe(0);
      await ingest(tx, {
        ...input,
        historical: true,
        activities: [activity('old', '2025-01-01T00:00:00Z')],
      });
      await ingest(tx, { ...input, activities: [] });
      let view = (await listConnections(tx)).find((c) => c.id === connectionId);
      expect(view?.lastEventAt).toBeUndefined();
      expect(view?.lastSuccessAt).toBeUndefined();
      expect((await listConnections(tx)).find((c) => c.id === empty)?.lastEventAt).toBeUndefined();
      await ingest(tx, {
        ...input,
        activities: [
          activity('newer', '2026-09-04T10:00:00+01:00'),
          activity('middle', '2026-09-03T10:00:00Z'),
        ],
      });
      await tx
        .update(schema.connections)
        .set({ status: 'paused' })
        .where(eq(schema.connections.id, connectionId));
      view = (await listConnections(tx)).find((c) => c.id === connectionId);
      expect(view).toMatchObject({
        status: 'paused',
        identityCount: 1,
      });
      const [identity] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.connectionId, connectionId));
      if (!identity) throw new Error('Missing fixture identity');
      return { input, memberId: identity.memberId };
    });
    expect(
      (await t.db.tenant(ws, (tx) => listConnections(tx))).find(
        (c) => c.id === data.input.connectionId,
      )?.lastEventAt,
    ).toBe('2026-09-04T09:00:00.000Z');
    expect(await t.db.tenant(other, (tx) => listConnections(tx))).toEqual([]);
    await redactMember(t.db, ws, { memberId: data.memberId, reason: 'Timestamp erasure fixture' });
    await t.db.tenant(ws, async (tx) => {
      const event = data.input.activities[0];
      if (!event) throw new Error('Missing fixture event');
      const result = await ingest(tx, {
        ...data.input,
        activities: [{ ...event, externalId: 'late-erased', occurredAt: '2026-10-01T00:00:00Z' }],
      });
      expect(result.activityEvents).toBe(0);
      expect(
        (await listConnections(tx)).find((c) => c.id === data.input.connectionId)?.lastEventAt,
      ).toBe('2026-09-04T09:00:00.000Z');
    });
  });

  it('releases ingestion before updating health and repairs a missed callback on replay', async () => {
    const ws = await seedWorkspace(t.system);
    const connectionId = await t.db.tenant(ws, (tx) => seedConnection(tx));
    const ingestRunId = await t.db.tenant(ws, (tx) => seedIngestRun(tx, connectionId));
    const input: IngestInput = {
      connectionId,
      ingestRunId,
      fragments: [],
      activities: [
        {
          source: 'github',
          connectionId,
          ingestRunId,
          externalId: 'one',
          identityExternalId: 'person',
          type: 'comment',
          occurredAt: '2026-09-02T09:00:00.000Z',
          payload: {},
        },
      ],
    };
    await t.db.tenant(ws, async (tx) => {
      await ingest(tx, input);
      await t.db.tenant(ws, async (other) => {
        await other.execute(sql`set local lock_timeout = '1s'`);
        // Compatible with ingest's FK KEY SHARE, incompatible with the old
        // trigger's NO KEY UPDATE. This transaction must commit first.
        await other.execute(
          sql`select id from connections where id = ${connectionId}::uuid for no key update`,
        );
        expect((await listConnections(other))[0]?.lastEventAt).toBeUndefined();
      });
    });
    expect((await t.db.tenant(ws, (tx) => listConnections(tx)))[0]?.lastEventAt).toBe(
      input.activities[0]?.occurredAt,
    );
    // Model a crash after data committed but before the health callback ran.
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ lastEventAt: null })
        .where(eq(schema.connections.id, connectionId)),
    );
    await t.db.tenant(ws, async (tx) => {
      const result = await ingest(tx, {
        ...input,
        activities: input.activities.map((a) => ({ ...a, occurredAt: '2026-10-01T00:00:00Z' })),
      });
      expect(result.activityEvents).toBe(0);
    });
    expect((await t.db.tenant(ws, (tx) => listConnections(tx)))[0]?.lastEventAt).toBe(
      input.activities[0]?.occurredAt,
    );
  });

  it('keeps committed ingest results available for dispatch when the health row is busy', async () => {
    const ws = await seedWorkspace(t.system);
    const connectionId = await t.db.tenant(ws, (tx) => seedConnection(tx));
    const ingestRunId = await t.db.tenant(ws, (tx) => seedIngestRun(tx, connectionId));
    const input: IngestInput = {
      connectionId,
      ingestRunId,
      fragments: [],
      activities: [
        {
          source: 'github',
          connectionId,
          ingestRunId,
          externalId: 'busy-health',
          identityExternalId: 'person',
          type: 'comment',
          occurredAt: '2026-09-02T09:00:00.000Z',
          payload: {},
        },
      ],
    };
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    try {
      await t.db.tenant(ws, async (holder) => {
        await holder.execute(
          sql`select id from connections where id = ${connectionId}::uuid for no key update`,
        );
        const result = await t.db.tenant(ws, (tx) => ingest(tx, input));
        expect(result.activityEvents).toBe(1);
        expect(result.activityEventIds).toHaveLength(1);
        expect((await listConnections(holder))[0]?.lastEventAt).toBeUndefined();
      });
      expect(warning).toHaveBeenCalledWith(expect.any(String), { code: 'OCMGR_CONNECTION_HEALTH' });
      await t.db.tenant(ws, (tx) => ingest(tx, input));
      expect((await t.db.tenant(ws, (tx) => listConnections(tx)))[0]?.lastEventAt).toBe(
        input.activities[0]?.occurredAt,
      );
    } finally {
      warning.mockRestore();
    }
  });

  it('does not publish a rolled-back savepoint and repairs a failed post-commit write', async () => {
    const ws = await seedWorkspace(t.system);
    const connectionId = await t.db.tenant(ws, (tx) => seedConnection(tx));
    const ingestRunId = await t.db.tenant(ws, (tx) => seedIngestRun(tx, connectionId));
    const input: IngestInput = {
      connectionId,
      ingestRunId,
      fragments: [],
      activities: [
        {
          source: 'github',
          connectionId,
          ingestRunId,
          externalId: 'post-commit',
          identityExternalId: 'person',
          type: 'comment',
          occurredAt: '2026-09-02T09:00:00.000Z',
          payload: {},
        },
      ],
    };
    await t.db.tenant(ws, async (tx) => {
      await expect(
        ingestSavepoint(tx, async (nested) => {
          await ingest(nested, input);
          throw new Error('savepoint rollback');
        }),
      ).rejects.toThrow('savepoint rollback');
    });
    expect((await t.db.tenant(ws, (tx) => listConnections(tx)))[0]?.lastEventAt).toBeUndefined();
    await expect(
      t.db.tenant(ws, async (tx) => {
        afterTenantCommit(async () => {
          throw new Error('health unavailable');
        });
        await ingest(tx, input);
      }),
    ).rejects.toBeInstanceOf(TenantPostCommitError);
    // Data committed even though the caller saw a post-commit error. Replay
    // repairs health using the deduplicated row; it must not route it again.
    expect((await t.db.tenant(ws, (tx) => listConnections(tx)))[0]?.lastEventAt).toBeUndefined();
    await t.db.tenant(ws, async (tx) => {
      const replay = await ingest(tx, input);
      expect(replay.activityEvents).toBe(0);
      expect(replay.activityEventIds).toEqual([]);
    });
    expect((await t.db.tenant(ws, (tx) => listConnections(tx)))[0]?.lastEventAt).toBe(
      input.activities[0]?.occurredAt,
    );
  });

  it('clamps future events and retains minute coalescing through historical commits', async () => {
    const ws = await seedWorkspace(t.system);
    const connectionId = await t.db.tenant(ws, (tx) => seedConnection(tx));
    const ingestRunId = await t.db.tenant(ws, (tx) => seedIngestRun(tx, connectionId));
    const add = (externalId: string, occurredAt: string) =>
      t.db.tenant(ws, (tx) =>
        ingest(tx, {
          connectionId,
          ingestRunId,
          fragments: [],
          activities: [
            {
              source: 'github',
              connectionId,
              ingestRunId,
              externalId,
              identityExternalId: 'person',
              type: 'comment',
              occurredAt,
              payload: {},
            },
          ],
        }),
      );
    const read = async () => (await t.db.tenant(ws, (tx) => listConnections(tx)))[0]?.lastEventAt;
    await add('first', '2026-09-02T09:00:00Z');
    await add('within-minute', '2026-09-02T09:00:30Z');
    expect(await read()).toBe('2026-09-02T09:00:00.000Z');
    await add('later', '2026-09-02T09:02:00Z');
    await add('history', '2025-01-01T00:00:00Z');
    expect(await read()).toBe('2026-09-02T09:02:00.000Z');
    const before = Date.now();
    await add('future', new Date(before + 365 * 86400_000).toISOString());
    const clamped = new Date((await read()) ?? '').getTime();
    expect(clamped).toBeGreaterThanOrEqual(before - 1000);
    expect(clamped).toBeLessThanOrEqual(Date.now());
  });

  it('does not report an event from a rolled-back ingestion', async () => {
    const ws = await seedWorkspace(t.system);
    const connectionId = await t.db.tenant(ws, (tx) => seedConnection(tx));
    await expect(
      t.db.tenant(ws, async (tx) => {
        const ingestRunId = await seedIngestRun(tx, connectionId);
        await ingest(tx, {
          connectionId,
          ingestRunId,
          fragments: [],
          activities: [
            {
              source: 'github',
              connectionId,
              ingestRunId,
              externalId: 'rollback',
              identityExternalId: 'person',
              type: 'comment',
              occurredAt: '2026-09-01T00:00:00Z',
              payload: {},
            },
          ],
        });
        throw new Error('Rollback fixture');
      }),
    ).rejects.toThrow('Rollback fixture');
    expect((await t.db.tenant(ws, (tx) => listConnections(tx)))[0]?.lastEventAt).toBeUndefined();
  });
});
