import type { IdentityFragment, ObservationField } from '@ocmgr/core';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { ingest } from '../src/ingest.js';

type Value = { value: string | null; at: string; verified?: boolean };
const day = (n: number) => `2026-01-${String(n).padStart(2, '0')}T00:00:00Z`;
const v = (value: string | null, n: number, verified = false): Value => ({
  value,
  at: day(n),
  verified,
});
const cases: {
  name: string;
  field?: ObservationField;
  source?: IdentityFragment['source'];
  stored: Value[];
  incoming: Value[];
  inserted: Value[];
  skipped: number;
}[] = [
  {
    name: 'exact old replay after a newer value',
    stored: [v('Old', 1), v('New', 3)],
    incoming: [v('Old', 1)],
    inserted: [],
    skipped: 1,
  },
  {
    name: 'older accepted value changes in-page latest',
    stored: [v('Newest', 5)],
    incoming: [v('Other', 2), v('Other', 6)],
    inserted: [v('Other', 2)],
    skipped: 1,
  },
  {
    name: 'verification changes at an old instant',
    stored: [v('Old', 1), v('New', 3)],
    incoming: [v('Old', 1, true)],
    inserted: [v('Old', 1, true)],
    skipped: 0,
  },
  {
    name: 'multi-valued flags and raw case',
    field: 'email',
    stored: [v('A@example.test', 1), v('A@example.test', 2, true)],
    incoming: [v('A@example.test', 6), v('A@example.test', 6, true), v('a@example.test', 6)],
    inserted: [v('a@example.test', 6)],
    skipped: 2,
  },
  {
    name: 'null history does not displace latest non-null',
    stored: [v('Old', 1), v(null, 4)],
    incoming: [v('Old', 5)],
    inserted: [],
    skipped: 1,
  },
  {
    name: 'offset timestamps sort chronologically',
    stored: [],
    incoming: [
      { value: 'Late', at: '2026-01-01T09:00:00Z' },
      { value: 'Early', at: '2026-01-01T12:00:00+05:00' },
    ],
    inserted: [
      { value: 'Early', at: '2026-01-01T07:00:00Z' },
      { value: 'Late', at: '2026-01-01T09:00:00Z' },
    ],
    skipped: 0,
  },
  {
    name: 'stored submilliseconds use Date precision',
    stored: [{ value: 'Old', at: '2026-01-01T00:00:00.123456Z' }, v('New', 3)],
    incoming: [
      { value: 'Old', at: '2026-01-01T00:00:00.123999Z' },
      { value: 'Old', at: '2026-01-01T00:00:00.124Z' },
    ],
    inserted: [{ value: 'Old', at: '2026-01-01T00:00:00.124Z' }],
    skipped: 1,
  },
  {
    name: 'NUL removal and trimming precede matching',
    stored: [v('Old', 1)],
    incoming: [v('  O\u0000ld  ', 2)],
    inserted: [],
    skipped: 1,
  },
  {
    name: 'restricted role address loses claimed verification',
    field: 'email',
    source: 'csv',
    stored: [v('info@example.test', 1)],
    incoming: [v('info@example.test', 2, true)],
    inserted: [],
    skipped: 1,
  },
  {
    name: 'unrestricted role verification is retained',
    field: 'email',
    stored: [v('info@example.test', 1)],
    incoming: [v('info@example.test', 2, true)],
    inserted: [v('info@example.test', 2, true)],
    skipped: 0,
  },
  {
    name: 'equal instant order and accepted exact state',
    stored: [],
    incoming: [v('A', 1), v('B', 1), v('A', 1)],
    inserted: [v('A', 1), v('B', 1)],
    skipped: 1,
  },
  {
    name: 'blank value does not parse an invalid timestamp',
    stored: [],
    incoming: [{ value: ' \u0000 ', at: 'not-a-date' }],
    inserted: [],
    skipped: 0,
  },
];

it.skipIf(databaseUrl() === null)(
  'preserves stored and in-page observation evidence semantics',
  async () => {
    const t = await freshDatabase();
    try {
      for (const c of cases) {
        const ws = await seedWorkspace(t.system);
        await t.db.tenant(ws, async (tx) => {
          const connectionId = await seedConnection(tx),
            person = await seedIdentity(tx, connectionId, { externalId: 'person' }),
            seedRun = await seedIngestRun(tx, connectionId),
            ingestRunId = await seedIngestRun(tx, connectionId),
            field = c.field ?? 'name';
          for (const row of c.stored)
            await tx.execute(sql`insert into observations(identity_id,field,value,value_norm,verified,observed_at,ingest_run_id)
          values(${person.id}::uuid,${field}::observation_field,${row.value},${row.value},${row.verified ?? false},${row.at}::timestamptz,${seedRun}::uuid)`);
          const result = await ingest(tx, {
            connectionId,
            ingestRunId,
            fragments: c.incoming.map((row) => ({
              connectionId,
              ingestRunId,
              externalId: 'person',
              source: c.source ?? 'github',
              field,
              value: row.value ?? '',
              verified: row.verified ?? false,
              observedAt: row.at,
            })),
            activities: [],
          });
          expect(result, c.name).toMatchObject({
            observations: c.inserted.length,
            observationsSkipped: c.skipped,
            identitiesCreated: 0,
          });
          // A new matcher-read observation on an existing account re-scores it.
          expect(result.rematchIdentityIds, c.name).toEqual(c.inserted.length ? [person.id] : []);
          const rows = (
            await tx.execute<{ value: string; verified: boolean; at: Date | string }>(
              sql`select value,verified,observed_at at from observations where ingest_run_id=${ingestRunId}::uuid`,
            )
          ).rows;
          const key = (row: { value: string | null; verified?: boolean; at: string | Date }) =>
            JSON.stringify([row.value, row.verified ?? false, new Date(row.at).toISOString()]);
          expect(rows.map(key).sort(), c.name).toEqual(c.inserted.map(key).sort());
          const bounds = (
            await tx.execute<{ first: Date | string | null; last: Date | string | null }>(
              sql`select first_seen first,last_seen last from identities where id=${person.id}::uuid`,
            )
          ).rows[0];
          const times = c.incoming
            .filter((row) => (row.value ?? '').replaceAll('\u0000', '').trim().length)
            .map((row) => new Date(row.at).getTime());
          expect(
            bounds?.first === null ? null : new Date(bounds?.first ?? '').getTime(),
            c.name,
          ).toBe(times.length ? Math.min(...times) : null);
          expect(
            bounds?.last === null ? null : new Date(bounds?.last ?? '').getTime(),
            c.name,
          ).toBe(times.length ? Math.max(...times) : null);
        });
      }
    } finally {
      await t.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'asks for a re-match only for existing accounts given evidence the matcher reads',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx),
          person = await seedIdentity(tx, connectionId, { externalId: 'person' }),
          ingestRunId = await seedIngestRun(tx, connectionId);
        const fragment = (externalId: string, field: ObservationField, value: string) => ({
          connectionId,
          ingestRunId,
          externalId,
          source: 'generic' as const,
          field,
          value,
          verified: true,
          observedAt: day(2),
        });
        const result = await ingest(tx, {
          connectionId,
          ingestRunId,
          fragments: [
            fragment('person', 'bio', 'Writes docs'),
            fragment('newcomer', 'email', 'newcomer@example.test'),
          ],
          activities: [],
        });
        // A bio is not matcher evidence; a new account is matched as created.
        expect(result.createdIdentityIds).toHaveLength(1);
        expect(result.rematchIdentityIds).toEqual([]);
        const verified = await ingest(tx, {
          connectionId,
          ingestRunId,
          fragments: [fragment('person', 'email', 'person@example.test')],
          activities: [],
        });
        expect(verified.rematchIdentityIds).toEqual([person.id]);
        const replay = await ingest(tx, {
          connectionId,
          ingestRunId,
          fragments: [fragment('person', 'email', 'person@example.test')],
          activities: [],
        });
        expect(replay.rematchIdentityIds).toEqual([]);
      });
    } finally {
      await t.close();
    }
  },
);
