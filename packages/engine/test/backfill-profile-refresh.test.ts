import { randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { fakeRuntime } from '../../pieces/host/test/breadth-fakes.js';
import { runBackfill } from '../src/backfill.js';
import { listConnectionRuns } from '../src/connection-reads.js';
import { createConnection } from '../src/connections.js';
import { recomputeProfiles } from '../src/profiles.js';

describe.skipIf(databaseUrl() === null)('backfill profile refresh', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  it('skips reserved source tags and records the reason on the report and run', async () => {
    const ws = await seedWorkspace(t.system);
    const connector: Connector = {
      name: 'generic',
      source: 'generic',
      setup: { inputs: [], humanSteps: [], verify: { description: 'fixture' } },
      configSchema: z.object({}),
      cursorSchema: z.unknown(),
      verify: async () => ({ ok: true, message: 'fixture', details: {} }),
      discover: async () => ({}),
      backfill: async (ctx) => ({
        fragments: [
          {
            connectionId: ctx.connectionId,
            ingestRunId: ctx.ingestRunId,
            source: 'generic',
            externalId: 'staff-label',
            field: 'name',
            value: 'Source person',
            verified: false,
            observedAt: '2026-09-01T00:00:00Z',
          },
        ],
        activities: [],
        labels: [{ kind: 'tag', key: ' TeAm ', externalId: 'staff-label' }],
        stats: {},
        nextCursor: null,
      }),
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'generic', config: {} }, connector),
    );
    const report = await runBackfill(t.db, ws, connection.id, connector, {});
    expect(report.tags).toBe(0);
    expect(report.connectorStats.reservedTeamTags).toBe(1);
    expect(report.warnings).toContain(
      'Reserved team tag skipped; staff classification requires workspace administration.',
    );
    await t.db.tenant(ws, async (tx) => {
      expect(await tx.select().from(schema.tags)).toEqual([]);
      const [run] = await tx.select().from(schema.ingestRuns);
      expect(run?.counts).toMatchObject({ reservedTeamTags: 1 });
      const history = await listConnectionRuns(tx, { id: connection.id });
      expect(history.runs).toMatchObject([
        { counts: { reservedTeamTags: 1 }, warnings: report.warnings },
      ]);
    });
  });

  it.each(['synchronous', 'queued'] as const)(
    '%s PostHog re-import updates an existing profile and emits one profile change',
    async (mode) => {
      const ws = await seedWorkspace(t.system);
      const other = await seedWorkspace(t.system);
      let name = 'Original name';
      let now = new Date('2026-10-30T12:00:00Z');
      const runtime = fakeRuntime((url) =>
        url === '/api/projects/123/persons/'
          ? {
              status: 200,
              body: {
                next: null,
                results: [{ id: 'person-1', distinct_ids: ['synthetic-1'], properties: { name } }],
              },
            }
          : undefined,
      );
      const connector = createPieceConnector(
        pieceMapping('posthog'),
        runtime,
      ) as unknown as Connector;
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(tx, { kind: 'piece:posthog', config: { projectId: '123' } }, connector),
      );
      const onIdentities = vi.fn();
      const run = (dryRun = false) =>
        runBackfill(
          t.db,
          ws,
          connection.id,
          connector,
          { apiKey: 'synthetic-test-key' },
          {
            now: () => now,
            dryRun,
            onIdentities,
            ...(mode === 'queued' && !dryRun ? { queuedPageId: randomUUID(), pages: 1 } : {}),
          },
        );
      await run();
      const memberId = await t.db.tenant(ws, async (tx) => {
        const [identity] = await tx.select().from(schema.identities);
        if (!identity) throw new Error('missing fixture identity');
        // Seed a materialised profile from matching.
        await recomputeProfiles(tx, [identity.memberId]);
        return identity.memberId;
      });
      const snapshot = () =>
        t.db.tenant(ws, async (tx) => ({
          profile: (
            await tx
              .select()
              .from(schema.memberProfiles)
              .where(eq(schema.memberProfiles.memberId, memberId))
          )[0],
          updates: await tx
            .select()
            .from(schema.outboundEvents)
            .where(eq(schema.outboundEvents.topic, 'member.updated')),
          observations: await tx.select().from(schema.observations),
        }));
      const before = await snapshot();
      expect(before.profile?.attrs.name).toBe('Original name');
      // A rebuild that changes nothing writes nothing.
      await t.db.tenant(ws, (tx) => recomputeProfiles(tx, [memberId]));
      const unchanged = await snapshot();
      expect(unchanged.profile?.version).toBe(before.profile?.version);
      expect(unchanged.profile?.updatedAt).toEqual(before.profile?.updatedAt);
      onIdentities.mockClear();
      name = 'Updated name';
      now = new Date('2026-10-31T12:00:00Z');
      const changed = await run();
      expect(changed.identitiesCreated).toBe(0);
      expect(changed.observations).toBe(1);
      // A changed name is matcher evidence: the existing account is re-scored.
      const identityIds = await t.db.tenant(ws, async (tx) =>
        (await tx.select({ id: schema.identities.id }).from(schema.identities)).map((r) => r.id),
      );
      expect(onIdentities).toHaveBeenCalledWith(identityIds);
      const updated = await snapshot();
      expect(updated.profile?.attrs.name).toBe('Updated name');
      expect(updated.updates).toHaveLength(before.updates.length + 1);
      expect(updated.observations).toHaveLength(before.observations.length + 1);
      const repeat = await run();
      expect(repeat.observations).toBe(0);
      expect((await snapshot()).updates).toHaveLength(updated.updates.length);

      // Dry-run must roll back the materialised profile and its outbound event too.
      name = 'Dry-run name';
      now = new Date('2026-11-01T12:00:00Z');
      await run(true);
      const afterDryRun = await snapshot();
      expect(afterDryRun.profile?.attrs.name).toBe('Updated name');
      expect(afterDryRun.updates).toHaveLength(updated.updates.length);
      expect(afterDryRun.observations).toHaveLength(updated.observations.length);
      // A profile can be stale after its changed observation has committed.
      // Ordinary replay must recover it.
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.memberProfiles)
          .set({ attrs: { name: 'Original name' } })
          .where(eq(schema.memberProfiles.memberId, memberId)),
      );
      name = 'Updated name';
      expect((await run()).observations).toBe(0);
      expect((await snapshot()).profile?.attrs.name).toBe('Updated name');
      expect(await t.db.tenant(other, (tx) => tx.select().from(schema.memberProfiles))).toEqual([]);
    },
  );
});
