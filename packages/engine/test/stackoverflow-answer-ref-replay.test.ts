import type { ActivityEvent } from '@ocmgr/core';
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
import { ingest } from '../src/ingest.js';

describe.skipIf(databaseUrl() === null)('Stack Overflow answer URL repair', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each([
    { name: 'missing canonical answer URL', repair: true },
    { name: 'existing source URL', storedRef: 'https://stackoverflow.com/questions/1/title/2#2' },
    { name: 'different connection kind', kind: 'generic' as const },
    { name: 'different source', source: 'generic' as const },
    { name: 'different stored type', storedType: 'question' },
    { name: 'different incoming type', incomingType: 'question' },
    { name: 'different identity', actor: 'other' },
    { name: 'different answer URL', incomingRef: 'https://stackoverflow.com/a/3' },
    { name: 'noncanonical URL', incomingRef: 'https://example.com/a/2' },
    { name: 'different external ID shape', externalId: 'question:2' },
    {
      name: 'discarded duplicate cannot approve a noncanonical URL',
      incomingRef: 'https://example.com/a/2',
      duplicateCanonical: true,
    },
    {
      name: 'discarded duplicate cannot approve a different source',
      source: 'generic' as const,
      duplicateCanonical: true,
    },
    {
      name: 'discarded duplicate cannot approve a different type',
      incomingType: 'question',
      duplicateCanonical: true,
    },
  ])('repairs only a missing canonical ref: $name', async (scenario) => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, scenario.kind ?? 'stackoverflow');
      // Another place: a second connection to the same one would not store the answer again.
      const other = await seedConnection(tx, 'dev');
      const ingestRunId = await seedIngestRun(tx, connectionId);
      const event: ActivityEvent = {
        source: scenario.source ?? 'stackoverflow',
        connectionId,
        ingestRunId,
        identityExternalId: 'author',
        externalId: scenario.externalId ?? 'answer:2',
        type: scenario.storedType ?? 'answer',
        occurredAt: '2026-11-03T12:00:00Z',
        payload: { question_id: 1, title: 'Retained title' },
        ...(scenario.storedRef ? { ref: scenario.storedRef } : {}),
      };
      const input = { connectionId, ingestRunId, fragments: [], activities: [event] };
      expect((await ingest(tx, input)).activityEvents).toBe(1);
      const otherRun = await seedIngestRun(tx, other);
      await ingest(tx, {
        ...input,
        connectionId: other,
        ingestRunId: otherRun,
        activities: [{ ...event, connectionId: other, ingestRunId: otherRun }],
      });
      const [before] = await tx
        .select()
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.connectionId, connectionId));
      const outboundBefore = await tx.select().from(schema.outboundEvents);
      for (let n = 0; n < 2; n++) {
        const result = await ingest(tx, {
          ...input,
          activities: [
            {
              ...event,
              type: scenario.incomingType ?? 'answer',
              identityExternalId: scenario.actor ?? 'author',
              ref: scenario.incomingRef ?? 'https://stackoverflow.com/a/2',
              payload: { question_id: 1, title: 'Do not overwrite history' },
            },
            ...(scenario.duplicateCanonical
              ? [
                  {
                    ...event,
                    source: 'stackoverflow' as const,
                    type: 'answer',
                    ref: 'https://stackoverflow.com/a/2',
                  },
                ]
              : []),
          ],
        });
        expect(result.activityEvents).toBe(0);
        expect(result.activityEventsSkipped).toBe(1);
        expect(result.activityEventIds).toEqual([]);
      }
      const rows = await tx.select().from(schema.activityEvents);
      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.connectionId === connectionId)).toEqual({
        ...before,
        ...(scenario.repair ? { ref: 'https://stackoverflow.com/a/2' } : {}),
      });
      expect(rows.find((row) => row.connectionId === other)?.ref).toBe(scenario.storedRef ?? null);
      const outboundAfter = await tx.select().from(schema.outboundEvents);
      expect(outboundAfter.filter((row) => row.topic === 'activity.created')).toEqual(
        outboundBefore.filter((row) => row.topic === 'activity.created'),
      );
      if (!scenario.actor) expect(outboundAfter).toEqual(outboundBefore);
    });
  });
});
