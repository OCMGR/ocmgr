/**
 * `activityShapes` reduces an identity's activity in Postgres rather than
 * pulling one row per event into Node. This is the equivalence test that keeps
 * that legitimate: the aggregated shape must equal the one `activityShape`
 * produces from the raw events, for every identity.
 */
import { activityShape } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { activityShapes } from '../src/match.js';

describe.skipIf(databaseUrl() === null)('activityShapes', () => {
  let t: TestDatabase;
  let ws: string;
  let ids: string[];
  /** identityId → the events as they were written. */
  const written = new Map<string, { occurredAt: Date; ref: string | null }[]>();

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'slack');
      const a = await seedIdentity(tx, connectionId);
      const b = await seedIdentity(tx, connectionId);
      const c = await seedIdentity(tx, connectionId); // no activity at all
      ids = [a.id, b.id, c.id];

      const rows: { identityId: string; occurredAt: Date; ref: string | null }[] = [];
      // Many events, few days and few refs: the shape this aggregation exists
      // for. Two events in the same day and the same channel must not produce
      // two of anything.
      for (let day = 0; day < 40; day += 1) {
        for (let n = 0; n < 5; n += 1) {
          rows.push({
            identityId: a.id,
            occurredAt: new Date(Date.UTC(2026, 0, 1 + day, 3 + n, 17, 42)),
            ref: n % 2 === 0 ? 'billing' : 'api-design',
          });
        }
      }
      // A second identity with a sparse history, a null ref, and a URL ref
      // whose tail is numeric (so `topicTokens` drops it).
      rows.push({
        identityId: b.id,
        occurredAt: new Date('2024-03-05T11:02:03.000Z'),
        ref: null,
      });
      rows.push({
        identityId: b.id,
        occurredAt: new Date('2026-07-19T23:59:59.000Z'),
        ref: 'https://github.com/acme/webhooks-sdk/issues/412',
      });
      rows.push({
        identityId: b.id,
        occurredAt: new Date('2026-07-20T00:00:01.000Z'),
        ref: 'general',
      });

      let seq = 0;
      for (const r of rows) {
        seq += 1;
        await tx.insert(schema.activityEvents).values({
          connectionId,
          externalId: `evt-${seq}`,
          identityId: r.identityId,
          type: 'message',
          occurredAt: r.occurredAt,
          ref: r.ref,
        });
        const list = written.get(r.identityId);
        if (list === undefined) written.set(r.identityId, [{ ...r }]);
        else list.push({ ...r });
      }
    });
  });
  afterAll(async () => {
    await t?.close();
  });

  it('agrees with the naive per-event reduction, identity by identity', async () => {
    const shapes = await t.db.tenant(ws, (tx) => activityShapes(tx, ids));
    for (const id of ids) {
      const naive = activityShape(written.get(id) ?? []);
      if ((written.get(id) ?? []).length === 0) {
        // An identity with no activity gets no entry at all, which is what the
        // scorer reads as "missing" rather than as "no overlap".
        expect(shapes.has(id)).toBe(false);
        continue;
      }
      expect(shapes.get(id), id).toEqual(naive);
    }
  });

  it('the first event is exact, not rounded to a day or a week', async () => {
    const shapes = await t.db.tenant(ws, (tx) => activityShapes(tx, ids));
    const b = ids[1] as string;
    expect(shapes.get(b)?.first).toBe(Date.parse('2024-03-05T11:02:03.000Z'));
  });

  it('collapses 200 events over 40 days into 40 weeks-worth of rows', async () => {
    const shapes = await t.db.tenant(ws, (tx) => activityShapes(tx, ids));
    const a = shapes.get(ids[0] as string);
    expect(a?.weeks.length).toBeLessThanOrEqual(7);
    expect(a?.topics).toEqual(['api', 'billing', 'design']);
  });
});
