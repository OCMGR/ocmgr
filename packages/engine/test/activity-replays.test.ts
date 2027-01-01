import type { ActivityEvent } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { refreshAnalytics } from '../src/analytics.js';
import { ingest } from '../src/ingest.js';
import { getMetric } from '../src/metrics/index.js';
import { previewSegment } from '../src/segment-surface.js';
import type { ToneEvent } from '../src/tone-state.js';

describe.skipIf(databaseUrl() === null)('activity keys across import pages', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  async function fixture() {
    const ws = await seedWorkspace(t.system);
    const connectionId = await t.db.tenant(ws, (tx) => seedConnection(tx, 'generic'));
    const event: ActivityEvent = {
      connectionId,
      source: 'generic',
      externalId: 'message',
      identityExternalId: 'speaker',
      type: 'message',
      occurredAt: '2025-03-12T12:00:00Z',
      payload: { thread: 'one' },
      body: 'The original post in the first thread.',
    };
    const write = (activities: ActivityEvent[], identityExternalIds: string[] = []) =>
      t.db.tenant(ws, async (tx) => {
        let tone: ToneEvent[] = [];
        const result = await ingest(tx, {
          connectionId,
          ingestRunId: await seedIngestRun(tx, connectionId),
          activities,
          identityExternalIds,
          fragments: [],
          onToneEvents: (events) => {
            tone = events;
          },
        });
        return { ...result, tone };
      });
    return { ws, event, write };
  }

  it('keeps the retained date for segments and cohorts across page boundaries', async () => {
    const { ws, event, write } = await fixture();
    const older = { ...event, occurredAt: '2025-02-01T00:00:00Z' };
    const later = { ...event, occurredAt: '2025-04-01T00:00:00Z' };
    expect(await write([event, older, event])).toMatchObject({
      activityEvents: 1,
      activityEventsSkipped: 2,
    });
    for (const copy of [older, later]) {
      expect(await write([copy])).toMatchObject({
        activityEvents: 0,
        activityEventsSkipped: 1,
        activityEventIds: [],
      });
    }
    await t.db.tenant(ws, async (tx) => {
      const at = new Date(event.occurredAt);
      expect(await tx.select().from(schema.identities)).toMatchObject([
        { firstSeen: at, lastSeen: at },
      ]);
      expect(
        await previewSegment(tx, {
          filter: { field: 'contact.last_seen', op: 'after', value: '2025-03-31T00:00:00Z' },
        }),
      ).toMatchObject({ count: 0 });
      await refreshAnalytics(tx);
    });
    const period = { start: '2025-03-01', end: '2025-04-01' };
    expect((await getMetric(t.db, ws, { period, name: 'new_members' })).rows).toEqual([
      { kind: 'new', members: 1 },
    ]);
    expect(
      (await getMetric(t.db, ws, { period, name: 'retention', cohort_range: 'all' })).rows,
    ).toMatchObject([{ cohort: period.start, active_members: 1 }]);
  });

  it('creates accounts only with independent evidence or an accepted event', async () => {
    const { ws, event, write } = await fixture();
    const other = (identityExternalId: string) => ({ ...event, identityExternalId });
    expect(await write([event, other('discarded')])).toMatchObject({
      identitiesCreated: 1,
      activityEventsSkipped: 1,
    });
    const result = await write(
      [
        other('replay'),
        { ...other('renamed'), externalId: 'new-key', previousExternalIds: [event.externalId] },
        other('explicit'),
        other('contributor'),
        { ...other('contributor'), externalId: 'another' },
      ],
      ['explicit'],
    );
    expect(result).toMatchObject({
      identitiesCreated: 2,
      activityEventsSkipped: 4,
      activityEvents: 1,
    });
    await t.db.tenant(ws, async (tx) => {
      const rows = await tx.select().from(schema.identities);
      expect(rows.map((r) => r.externalId).sort()).toEqual(['contributor', 'explicit', 'speaker']);
      expect(rows.find((r) => r.externalId === 'explicit')?.firstSeen).toBeNull();
      expect(await tx.select().from(schema.members)).toHaveLength(3);
    });
  });

  it('uses the latest matching edit, ignoring conflicting authors, types and threads', async () => {
    const { event, write } = await fixture();
    const edited = { ...event, body: 'The updated post in the first thread.' };
    const conflict = { ...event, body: 'An unrelated post in another conversation.' };
    const mismatches = [
      { ...conflict, identityExternalId: 'second' },
      { ...conflict, type: 'reply' },
      { ...conflict, payload: { thread: 'two' } },
    ];
    const first = await write([event, edited, ...mismatches], ['second']);
    expect(first.tone).toMatchObject([
      { eventId: first.activityEventIds[0], body: edited.body, threadRef: 'generic:one' },
    ]);
    for (const mismatch of mismatches) expect((await write([mismatch])).tone).toEqual([]);
    expect((await write([event])).tone).toMatchObject([{ body: event.body }]);
  });

  it('reads an edit to a post that its forum moved to another topic', async () => {
    const ws = await seedWorkspace(t.system);
    const connectionId = await t.db.tenant(ws, (tx) => seedConnection(tx, 'discourse'));
    const write = (topic: number, body: string) =>
      t.db.tenant(ws, async (tx) => {
        let tone: ToneEvent[] = [];
        await ingest(tx, {
          connectionId,
          ingestRunId: await seedIngestRun(tx, connectionId),
          fragments: [],
          activities: [
            {
              connectionId,
              source: 'discourse',
              externalId: 'post:7',
              identityExternalId: 'user:1',
              type: 'post_created',
              occurredAt: '2025-03-12T12:00:00Z',
              payload: { topic_id: topic },
              body,
            },
          ],
          onToneEvents: (events) => {
            tone = events;
          },
        });
        return tone;
      });
    await write(1, 'The post before the move.');
    expect(await write(2, 'The post after the move.')).toMatchObject([
      { body: 'The post after the move.', threadRef: 'discourse:topic:1' },
    ]);
  });
});
