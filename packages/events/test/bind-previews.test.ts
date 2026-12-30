import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { type EventsClient, publishRecordedEvents, type TenantRunner } from '../src/index.js';
import { decodePosition, eventPosition, getEvent, InvalidEventCursorError } from '../src/log.js';
import { checkReplay, record } from './replay-case.js';
import { seedDeliveryWorkspace } from './workspace.js';

describe.skipIf(databaseUrl() === null)('bind previews', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('recovers only through the reviewed commit', async () => {
    const ws = await seedWorkspace(t.system);
    const publish = vi.fn(async () => {});
    const client = { publish, health: async () => ({ ok: true }) } as unknown as EventsClient;
    await checkReplay(t, ws, (input) =>
      publishRecordedEvents((fn) => t.db.tenant(ws, fn), ws, client, input),
    );
    expect(publish).toHaveBeenCalled();
  });
  it('cannot count or select a writer committing between the position and the next read', async () => {
    const ws = await seedDeliveryWorkspace(t);
    const first = await t.db.tenant(ws, (tx) => record(tx, 2024));
    const position = await t.db.tenant(ws, (tx) => eventPosition(tx, first.id));
    let reads = 0;
    const run: TenantRunner = async (fn) => {
      const result = await t.db.tenant(ws, fn);
      if (++reads === 1) await t.db.tenant(ws, (tx) => record(tx, 2020));
      return result;
    };
    expect(await publishRecordedEvents(run, ws, null, { dry_run: true })).toMatchObject({
      matched: 1,
      matchedTotal: 1,
      pendingRemaining: 2,
      throughPosition: position,
    });
  });
  it('finds a named event even if it commits after reading the head', async () => {
    const ws = await seedDeliveryWorkspace(t);
    const id = randomUUID();
    let reads = 0;
    const run: TenantRunner = async (fn) => {
      const result = await t.db.tenant(ws, fn);
      if (++reads === 1)
        await t.superuser.query(
          "insert into outbound_events (workspace_id,id,topic,payload,occurred_at) values ($1,$2,'member.created','{}',now())",
          [ws, id],
        );
      return result;
    };
    expect(
      await publishRecordedEvents(run, ws, null, { dry_run: true, event_id: id }),
    ).toMatchObject({ matched: 1, matchedTotal: 1, throughPosition: null });
  });
  it('includes an entire commit and rechecks the bound at delivery', async () => {
    const ws = await seedDeliveryWorkspace(t);
    const first = await t.db.tenant(ws, async (tx) => {
      const first = await record(tx, 2019);
      await record(tx, 2020);
      return first;
    });
    const late = await t.db.tenant(ws, (tx) => record(tx, 2010));
    const run: TenantRunner = (fn) => t.db.tenant(ws, fn);
    const through_position = await run((tx) => eventPosition(tx, first.id));
    if (!through_position) throw new Error('missing position');
    const seq = decodePosition(through_position).seq;
    expect(await run((tx) => getEvent(tx, late.id, { throughSeq: seq }))).toBeUndefined();
    expect(
      await publishRecordedEvents(run, ws, null, { dry_run: true, through_position }),
    ).toMatchObject({ matched: 2, matchedTotal: 2 });
    await expect(
      publishRecordedEvents(run, ws, null, { event_id: first.id, through_position }),
    ).rejects.toMatchObject({ code: 'USAGE' });
    const invented = Buffer.from(
      Buffer.from(through_position, 'base64url').toString().replace(first.id, randomUUID()),
    ).toString('base64url');
    // A well-formed position still works once its anchor is gone.
    expect(
      await publishRecordedEvents(run, ws, null, { dry_run: true, through_position: invented }),
    ).toMatchObject({ matched: 2, matchedTotal: 2, throughPosition: invented });
    await expect(
      publishRecordedEvents(run, ws, null, { through_position: 'junk' }),
    ).rejects.toBeInstanceOf(InvalidEventCursorError);
  });
});
