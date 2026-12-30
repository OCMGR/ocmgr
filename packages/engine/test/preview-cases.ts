/** Run the same changes against the engine, HTTP and compiled terminal. */
import { randomUUID } from 'node:crypto';
import { schema, unlink } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { expect } from 'vitest';
import {
  linkPair,
  seedConnection,
  seedIdentity,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { createSink } from '../src/sinks.js';

export const mappings = ['hubspot-companies', 'hubspot', 's3', 'amplitude', 's3-activities'];
const digest = /^[a-f0-9]{64}$/;
const conflict = {
  code: 'CONFLICT',
  message: 'The reviewed selection has changed.',
  hint: 'Preview again before confirming.',
};

// Include the full sink row (cursor, run, updated_at) and every audit ID.
async function effects(t: TestDatabase, ws: string) {
  const state = await t.db.tenant(ws, async (tx) => ({
    sinks: await tx.select().from(schema.sinks).orderBy(schema.sinks.id),
    audit: await tx
      .select({ id: schema.auditEvents.id })
      .from(schema.auditEvents)
      .orderBy(schema.auditEvents.id),
    links: await tx.select().from(schema.links).orderBy(schema.links.id),
    deliveries: await tx.select().from(schema.sinkDeliveries).orderBy(schema.sinkDeliveries.id),
  }));
  const installed = await t.pool.query("select to_regclass('pgboss.job') as installed");
  const jobs = installed.rows[0]?.installed
    ? (
        await t.pool.query("select id from pgboss.job where data->>'workspaceId'=$1 order by id", [
          ws,
        ])
      ).rows
    : [];
  return { ...state, jobs };
}

export async function checkBackfill(
  t: TestDatabase,
  ws: string,
  mapping: string,
  preview: (sink: string) => Promise<{ scopeVersion: string }>,
  start: (sink: string, version?: string) => Promise<unknown>,
  checkQueue?: () => void,
) {
  const { sink, person, source } = await t.db.tenant(ws, async (tx) => {
    const connector = mapping.startsWith('hubspot')
      ? 'piece:hubspot'
      : mapping === 'amplitude'
        ? 'amplitude'
        : 'piece:s3';
    const connectionId = await seedConnection(tx, 'generic');
    await tx
      .update(schema.connections)
      .set({ config: { connector } })
      .where(eq(schema.connections.id, connectionId));
    const sink = await createSink(tx, {
      connectionId,
      name: mapping,
      mapping,
      config: mapping === 'amplitude' ? { user_key: 'member_id' } : {},
    });
    await tx
      .update(schema.sinks)
      .set({ verifiedAt: new Date(), enabled: true })
      .where(eq(schema.sinks.id, sink.id));
    const source = await seedConnection(tx);
    const person = await seedIdentity(tx, source);
    return { sink: sink.id, source, person };
  });
  const add = () =>
    t.db.tenant(ws, async (tx) => {
      if (mapping === 'hubspot-companies') {
        const key = `domain:${randomUUID()}.test`;
        await tx.insert(schema.organisations).values({ key, kind: 'email_domain', name: key });
        return key;
      }
      return (await seedIdentity(tx, source)).memberId;
    });
  const leave = (id: string) =>
    t.db.tenant(ws, async (tx) => {
      if (mapping === 'hubspot-companies')
        await tx.insert(schema.organisationExclusions).values({ key: id, excludedByType: 'user' });
      else
        await tx
          .update(schema.members)
          .set({ status: 'tombstone', mergedInto: person.memberId })
          .where(eq(schema.members.id, id));
    });
  const refused = async (version: string) => {
    const before = await effects(t, ws);
    await expect(start(sink, version)).rejects.toMatchObject(conflict);
    expect(await effects(t, ws)).toEqual(before);
    checkQueue?.();
  };
  const first = await add();
  const beforeJoin = await preview(sink);
  expect(beforeJoin.scopeVersion).toMatch(digest);
  const second = await add();
  await refused(beforeJoin.scopeVersion);
  const beforeLeave = await preview(sink);
  await leave(first);
  await refused(beforeLeave.scopeVersion);
  // One in and one out since beforeJoin, including for activity-only sinks
  // where the event count has been zero throughout.
  await refused(beforeJoin.scopeVersion);
  const stable = await preview(sink);
  await t.db.tenant(ws, (tx) =>
    tx.insert(schema.activityEvents).values({
      connectionId: source,
      identityId: person.id,
      externalId: randomUUID(),
      type: 'issue.opened',
      occurredAt: new Date(),
    }),
  );
  expect(await start(sink, stable.scopeVersion)).toMatchObject({ id: sink });
  await leave(second);
  expect(await start(sink)).toMatchObject({ id: sink });
}

export async function checkBulk(
  t: TestDatabase,
  ws: string,
  preview: (connection: string) => Promise<{ until: string; scopeVersion: string }>,
  undo: (connection: string, review?: { until: string; scopeVersion: string }) => Promise<unknown>,
  checkQueue?: () => void,
) {
  const connection = await t.db.tenant(ws, (tx) => seedConnection(tx));
  const add = () =>
    t.db.tenant(ws, async (tx) => {
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection);
      return (await linkPair(tx, a.id, b.id, { now: new Date('2020-01-01') })).linkId;
    });
  const remove = (id: string) =>
    t.db.tenant(ws, (tx) => unlink(tx, id, { by: userActor, reason: 'other undo' }));
  const refused = async (review: { until: string; scopeVersion: string }) => {
    const before = await effects(t, ws);
    await expect(undo(connection, review)).rejects.toMatchObject(conflict);
    expect(await effects(t, ws)).toEqual(before);
    checkQueue?.();
  };
  const first = await add();
  const original = await preview(connection);
  expect(original.until).toMatch(/\.\d{6}Z$/);
  expect(original.scopeVersion).toMatch(digest);
  const second = await add();
  await refused(original);
  const both = await preview(connection);
  await remove(first);
  await refused(both);
  await refused(original); // Still one link, different ID.
  const one = await preview(connection);
  await t.db.tenant(ws, (tx) =>
    tx.update(schema.links).set({ pinned: true }).where(eq(schema.links.id, second)),
  );
  await refused(one);
  const empty = await preview(connection);
  expect(empty.scopeVersion).toMatch(digest);
  expect(await undo(connection, empty)).toMatchObject({ removed: 0, pinned: 1 });
  await add();
  expect(await undo(connection, await preview(connection))).toMatchObject({
    removed: 1,
    pinned: 1,
  });
  await add();
  expect(await undo(connection)).toMatchObject({ removed: 1, pinned: 1 });
}
