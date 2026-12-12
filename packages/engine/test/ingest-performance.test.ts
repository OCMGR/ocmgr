/** Guard ingestion cost against unrelated profile history and replay writes. */
import type { ActivityEvent, IdentityFragment } from '@ocmgr/core';
import { createDb, schema, type TenantDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ingest } from '../src/ingest.js';
import { measurePool } from './measure-pool.js';

describe.skipIf(databaseUrl() === null)('ingestion reads and writes only relevant history', () => {
  let t: TestDatabase;
  let db: TenantDb;
  let measured: ReturnType<typeof measurePool>;
  let ws: string;
  let connectionId: string;
  let ingestRunId: string;
  const N = 100;
  const at = '2026-09-01T00:00:00.000Z';

  const fragment = (externalId: string, value: string): IdentityFragment => ({
    connectionId,
    ingestRunId,
    source: 'github',
    externalId,
    field: 'name',
    value,
    verified: false,
    observedAt: at,
  });
  const activity = (i: number, occurredAt = at): ActivityEvent => ({
    connectionId,
    ingestRunId,
    source: 'github',
    externalId: `event-${i}-${occurredAt}`,
    identityExternalId: `person-${i}`,
    type: 'issue_opened',
    occurredAt,
    payload: {},
  });
  const observationReads = () =>
    measured.statements.filter(
      (s) =>
        /select .* from "observations"/s.test(s.text) ||
        s.text.includes('/* ingest observation dedupe state */'),
    );
  const identityWrites = () =>
    measured.statements
      .filter((s) => /update "identities" as i/.test(s.text))
      .reduce((sum, s) => sum + s.rows, 0);

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    measured = measurePool(t.pool);
    db = createDb(measured.pool);
    await t.db.tenant(ws, async (tx) => {
      connectionId = await seedConnection(tx, 'github');
      ingestRunId = await seedIngestRun(tx, connectionId);
      await ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: Array.from({ length: N }, (_, i) => fragment(`person-${i}`, `Person ${i}`)),
        activities: [],
        historical: true,
      });
      // A returning page can carry activity for people with years of unrelated
      // profile changes. Keep that history out of the page's read cost.
      await tx.execute(sql`
        insert into ${schema.observations}
          (identity_id, field, value, value_norm, verified, observed_at, ingest_run_id)
        select i.id, 'title', 'Title ' || n, 'title ' || n, false,
          ${at}::timestamptz - n * interval '1 day', ${ingestRunId}::uuid
        from ${schema.identities} i cross join generate_series(1, 100) n
      `);
    });
  });
  afterAll(async () => t?.close());

  it('does not read observations for an activity-only page or rewrite unchanged timestamps', async () => {
    measured.statements.length = 0;
    const result = await db.tenant(ws, (tx) =>
      ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: [],
        activities: Array.from({ length: N }, (_, i) => activity(i)),
      }),
    );
    expect(result.activityEvents).toBe(N);
    expect(observationReads()).toEqual([]);
    expect(identityWrites()).toBe(0);
  });

  it('reads only a fragment author and its incoming fields on a mixed replay page', async () => {
    measured.statements.length = 0;
    const result = await db.tenant(ws, (tx) =>
      ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: [fragment('person-0', 'Person 0')],
        activities: Array.from({ length: N }, (_, i) => activity(i)),
      }),
    );
    expect(result.observationsSkipped).toBe(1);
    expect(result.activityEventsSkipped).toBe(N);
    expect(observationReads().reduce((sum, s) => sum + s.rows, 0)).toBe(1);
    expect(identityWrites()).toBe(0);
  });

  it('still expands both timestamp bounds while deduplicating new-identity fragments in memory', async () => {
    measured.statements.length = 0;
    const result = await db.tenant(ws, (tx) =>
      ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: [fragment('new-person', 'New Person'), fragment('new-person', 'New Person')],
        activities: [
          activity(0, '2026-08-01T00:00:00.000Z'),
          activity(0, '2026-09-02T00:00:00.000Z'),
        ],
      }),
    );
    expect(result).toMatchObject({ identitiesCreated: 1, observations: 1, observationsSkipped: 1 });
    expect(observationReads()).toEqual([]);
    expect(identityWrites()).toBe(2);
    const [row] = await t.db.tenant(ws, (tx) =>
      tx
        .select({ first: schema.identities.firstSeen, last: schema.identities.lastSeen })
        .from(schema.identities)
        .where(sql`${schema.identities.externalId} = 'person-0'`),
    );
    expect(row?.first?.toISOString()).toBe('2026-08-01T00:00:00.000Z');
    expect(row?.last?.toISOString()).toBe('2026-09-02T00:00:00.000Z');
  });
});
