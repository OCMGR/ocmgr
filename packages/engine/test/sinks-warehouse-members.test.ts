import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createPieceConnector, pieceMapping, sinkMappingById } from '@ocmgr/pieces-host';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { mergeMembers } from '../src/merge-members.js';
import { redactMember } from '../src/redact.js';
import {
  backfillSink,
  backfillSinkPage,
  createSink,
  deliverSink,
  enqueueSinkDeliveries,
  previewSinkBackfill,
  type SinkRuntime,
  updateSink,
  verifySink,
} from '../src/sinks.js';
import { unmergeLink } from '../src/unmerge.js';

const connector = createPieceConnector(pieceMapping('postgres'), {}) as unknown as Connector;

describe.skipIf(databaseUrl() === null)('warehouse member retirement', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `warehouse:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function fixture(mark: boolean) {
    const ws = await seedWorkspace(t.system);
    const table = `member_${ws.replaceAll('-', '')}`;
    const columns = sinkMappingById('postgres').fields.map((f) => `"${f.to}" text`);
    await t.pool.query(
      `create table ${table} (${columns.join(', ')}, primary key(member_id), version text, redacted boolean${mark ? ', merged boolean' : ''})`,
    );
    const { sink, a, b } = await t.db.tenant(ws, async (tx) => {
      const connection = await createConnection(
        tx,
        {
          kind: 'piece:postgres',
          config: { host: 'warehouse.example', database: 'community', table },
          credentials: { user: 'test', password: 'test' },
        },
        connector,
      );
      const sink = await createSink(tx, {
        name: 'Members',
        mapping: 'postgres',
        connectionId: connection.id,
        config: mark ? { mark_merges: true } : {},
      });
      const a = await seedIdentity(tx, connection.id, { activity: 1 });
      const b = await seedIdentity(tx, connection.id, { activity: 1 });
      await tx
        .insert(schema.memberProfiles)
        .values([a, b].map((x) => ({ memberId: x.memberId, attrs: { name: 'Member' } })));
      return { sink, a, b };
    });
    const runtime: SinkRuntime = {
      connectorFor: () => connector,
      invoke: async (_mapping, { propsValue }) => {
        try {
          const result = await t.pool.query(String(propsValue.query), propsValue.args as unknown[]);
          return { ok: true, result: result.rows, store: {} };
        } catch (error) {
          // The isolated piece reports a closed failure, never a SQL diagnostic.
          if ((error as { code?: string }).code === '42703') return { ok: false, error: 'failed' };
          throw error;
        }
      },
    };
    const verify = () => verifySink(t.db, ws, sink.id, runtime);
    expect((await verify()).ok).toBe(true);
    await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
    const send = (id: string) => deliverSink(t.db, ws, id, runtime);
    const event = async (
      topic: string,
      payload: Record<string, unknown>,
      eventId: string = randomUUID(),
    ) => {
      const rows = await t.db.tenant(ws, (tx) =>
        enqueueSinkDeliveries(tx, { topic, payload, eventId }),
      );
      const results = [];
      for (const row of rows) results.push(await send(row.deliveryId));
      return results;
    };
    for (const x of [a, b])
      expect(await event('member.created', { member_id: x.memberId })).toMatchObject([
        { status: 'sent' },
      ]);
    const joined = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, { memberId: a.memberId, otherMemberId: b.memberId }),
    );
    const survivor = joined.memberId;
    const loser = a.memberId === survivor ? b : a;
    const merge = (id?: string) =>
      event('member.merged', { member_id: survivor, merged_member_ids: [loser.memberId] }, id);
    const read = async (id: string) =>
      (await t.pool.query(`select * from ${table} where member_id = $1`, [id])).rows[0];
    const preview = () => t.db.tenant(ws, (tx) => previewSinkBackfill(tx, sink.id));
    return { ws, table, sink, verify, send, event, merge, read, preview, survivor, loser, joined };
  }

  it('keeps the retired key, restores two active rows on split and fences replay after erasure', async () => {
    const f = await fixture(true);
    const id = randomUUID();
    expect(await f.merge(id)).toMatchObject([{ status: 'sent' }]);
    expect(await f.merge(id)).toEqual([]);
    expect(await f.event('member.updated', { member_id: f.survivor })).toMatchObject([
      { status: 'sent' },
    ]);
    const retired = await f.read(f.loser.memberId);
    expect(retired).toMatchObject({
      member_id: f.loser.memberId,
      merged: true,
      redacted: false,
      activity_90d: null,
      name: null,
    });
    expect(await f.read(f.survivor)).toMatchObject({
      merged: false,
      redacted: false,
      activity_90d: '2',
    });
    expect((await f.preview()).users).toBe(1);
    const split = await t.db.tenant(f.ws, async (tx) => {
      await unmergeLink(tx, f.joined.linkId as string, {
        by: { type: 'user', id: 'tester' },
        reason: 'Different people',
        allowPinned: true,
      });
      const accounts = await tx.select().from(schema.identities);
      const moved = accounts.find((x) => x.memberId !== f.survivor);
      if (!moved) throw new Error('Missing split account');
      return moved;
    });
    expect(split.memberId).not.toBe(f.loser.memberId);
    expect(
      await f.event('member.split', { member_id: f.survivor, new_member_ids: [split.memberId] }),
    ).toMatchObject([{ status: 'sent' }, { status: 'sent' }]);
    expect(
      (
        await t.pool.query(
          `select count(*)::int n from ${f.table} where not redacted and not merged`,
        )
      ).rows[0].n,
    ).toBe(2);
    expect(await f.read(f.loser.memberId)).toEqual(retired);
    await redactMember(t.db, f.ws, { memberId: split.memberId, reason: 'Warehouse split account' });
    const cleanups = await f.event('member.redacted', {
      member_id: split.memberId,
      identity_ids: [split.id],
    });
    expect(cleanups.every((result) => result.status === 'sent')).toBe(true);
    expect(await f.read(split.memberId)).toMatchObject({ redacted: true, merged: false });
    expect(await f.merge()).toMatchObject([{ status: 'skipped' }]);
    expect(await f.read(f.survivor)).toMatchObject({ redacted: false, merged: false });
  });

  it('backfills only previously exported retired keys outside the current audience', async () => {
    const f = await fixture(true);
    const unseen = await t.db.tenant(f.ws, async (tx) => {
      const [other] = await tx
        .insert(schema.members)
        .values({ status: 'tombstone', mergedInto: f.survivor })
        .returning();
      await updateSink(tx, f.sink.id, {
        filter: { filter: { field: 'contact.name', op: 'is', value: 'Nobody' } },
        fields: ['member_id'],
      });
      return other?.id;
    });
    expect(unseen).toBeTruthy();
    expect((await f.preview()).users).toBe(1);
    const page = await t.db.tenant(f.ws, (tx) => backfillSinkPage(tx, f.sink.id));
    expect(page.deliveries.map((d) => d.subjectId)).toEqual([f.loser.memberId]);
    expect((await f.send(page.deliveries[0]?.id as string)).status).toBe('sent');
    expect(await f.read(f.loser.memberId)).toMatchObject({
      merged: true,
      redacted: false,
      name: null,
      activity_90d: null,
    });
    expect(await f.read(unseen as string)).toBeUndefined();
    expect((await f.preview()).users).toBe(0);
  });

  it('still erases both legacy keys when the new column is absent and verification is pending', async () => {
    const f = await fixture(false);
    await t.db.tenant(f.ws, (tx) =>
      updateSink(tx, f.sink.id, { config: { mark_merges: true }, enabled: false }),
    );
    await redactMember(t.db, f.ws, { memberId: f.survivor, reason: 'Legacy erasure' });
    expect(await f.event('member.redacted', { member_id: f.survivor })).toMatchObject([
      { status: 'sent' },
      { status: 'sent' },
    ]);
    for (const key of [f.survivor, f.loser.memberId])
      expect(await f.read(key)).toMatchObject({ redacted: true, name: null });
  });

  it('upgrades a legacy table explicitly and backfills the missed merge once', async () => {
    const f = await fixture(false);
    expect(await f.merge()).toMatchObject([{ status: 'skipped' }]);
    expect(await f.read(f.loser.memberId)).not.toHaveProperty('merged');
    const updated = await t.db.tenant(f.ws, (tx) =>
      updateSink(tx, f.sink.id, { config: { mark_merges: true } }),
    );
    expect(updated.verifiedAt).toBeFalsy();
    expect(await f.verify()).toMatchObject({
      ok: false,
      message: expect.stringContaining('merged column'),
    });
    await t.pool.query(`alter table ${f.table} add column merged boolean`);
    expect((await f.verify()).ok).toBe(true);
    expect((await f.preview()).users).toBe(2);
    await t.db.tenant(f.ws, (tx) => backfillSink(tx, f.sink.id));
    for (let i = 0; i < 2; i++) {
      const page = await t.db.tenant(f.ws, (tx) =>
        backfillSinkPage(tx, f.sink.id, { pageSize: 1 }),
      );
      expect(page.deliveries).toHaveLength(1);
      expect((await f.send(page.deliveries[0]?.id as string)).status).toBe('sent');
    }
    expect((await f.preview()).users).toBe(1);
    expect(await f.read(f.loser.memberId)).toMatchObject({
      merged: true,
      redacted: false,
      name: null,
    });
    await redactMember(t.db, f.ws, { memberId: f.survivor, reason: 'Merged warehouse member' });
    await f.event('member.redacted', { member_id: f.survivor });
    for (const key of [f.survivor, f.loser.memberId])
      expect(await f.read(key)).toMatchObject({ redacted: true, merged: false, name: null });
    expect(await f.merge()).toMatchObject([{ status: 'skipped' }]);
    expect((await f.preview()).users).toBe(0);
  });
});
