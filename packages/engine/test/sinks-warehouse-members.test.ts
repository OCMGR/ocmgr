import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  bigquerySchema,
  createPieceConnector,
  pieceMapping,
  sinkMappingById,
} from '@ocmgr/pieces-host';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bigqueryConnector } from '../../connectors/registry/src/bigquery.js';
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
import { loadSink, pieceContext } from '../src/sinks/runtime.js';
import {
  backfillSink,
  backfillSinkPage,
  createSink,
  deliverSink,
  enqueueSinkDeliveries,
  previewSinkBackfill,
  type SinkRuntime,
  sweepSinkEvents,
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
    const { sink, a, b, connectionId } = await t.db.tenant(ws, async (tx) => {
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
      return { sink, a, b, connectionId: connection.id };
    });
    const runtime: SinkRuntime = {
      connectorFor: () => connector,
      invoke: async (_mapping, { propsValue }) => {
        try {
          const result = await t.pool.query(String(propsValue.query), propsValue.args as unknown[]);
          return { ok: true, result: result.rows, store: {} };
        } catch (error) {
          // The isolated piece reports a closed failure, never a SQL diagnostic.
          if (['42703', '42804'].includes((error as { code?: string }).code ?? ''))
            return { ok: false, error: 'failed' };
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
    return {
      ws,
      table,
      sink,
      runtime,
      verify,
      send,
      event,
      merge,
      read,
      preview,
      survivor,
      loser,
      joined,
      connectionId,
    };
  }

  it('sends BigQuery the old ID and blank fields, then erases without relying on the optional column', async () => {
    const ws = await seedWorkspace(t.system);
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const connector = bigqueryConnector as unknown as Connector;
    const { sink, a, b } = await t.db.tenant(ws, async (tx) => {
      const connection = await createConnection(
        tx,
        {
          kind: 'bigquery',
          config: { projectId: 'test-project', dataset: 'community', location: 'EU' },
          credentials: {
            serviceAccountJson: JSON.stringify({
              type: 'service_account',
              client_email: 'warehouse@example.com',
              private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
            }),
          },
        },
        connector,
      );
      const sink = await createSink(tx, {
        connectionId: connection.id,
        mapping: 'bigquery',
        name: 'BigQuery members',
        config: { mark_merges: true },
      });
      const a = await seedIdentity(tx, connection.id);
      const b = await seedIdentity(tx, connection.id);
      return { sink, a: a.memberId, b: b.memberId };
    });
    const writes: Record<string, { value: string }>[] = [];
    let upgraded = false;
    const runtime: SinkRuntime = {
      connectorFor: () => connector,
      bigqueryFetch: async (url, init) => {
        if (String(url).includes('oauth2'))
          return Response.json({ access_token: 'test', token_type: 'Bearer', expires_in: 3600 });
        if (String(url).includes('/tables/'))
          return Response.json({
            schema: { fields: bigquerySchema(sinkMappingById('bigquery'), upgraded) },
          });
        const request = JSON.parse(String(init?.body));
        writes.push(
          request.configuration.query.queryParameters[0].parameterValue.arrayValues[0].structValues,
        );
        return Response.json({ status: { state: 'DONE' } });
      },
    };
    expect((await verifySink(t.db, ws, sink.id, runtime)).ok).toBe(false);
    upgraded = true;
    expect((await verifySink(t.db, ws, sink.id, runtime)).ok).toBe(true);
    await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
    const send = async (topic: string, payload: Record<string, unknown>) => {
      const rows = await t.db.tenant(ws, (tx) =>
        enqueueSinkDeliveries(tx, {
          topic,
          payload,
          eventId: randomUUID(),
        }),
      );
      for (const row of rows)
        expect((await deliverSink(t.db, ws, row.deliveryId, runtime)).status).toBe('sent');
    };
    for (const member_id of [a, b]) await send('member.created', { member_id });
    const { memberId } = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, { memberId: a, otherMemberId: b }),
    );
    const loser = memberId === a ? b : a;
    await send('member.merged', { member_id: memberId, merged_member_ids: [loser] });
    await send('member.updated', { member_id: memberId });
    expect(writes).toMatchObject([
      { member_id: { value: a }, merged: { value: 'false' } },
      { member_id: { value: b }, merged: { value: 'false' } },
      {
        member_id: { value: loser },
        merged: { value: 'true' },
        redacted: { value: 'false' },
        email_is_null: { value: 'true' },
        activity_90d_is_null: { value: 'true' },
      },
      { member_id: { value: memberId }, merged: { value: 'false' } },
    ]);
    await redactMember(t.db, ws, { memberId, reason: 'BigQuery erasure' });
    await send('member.redacted', { member_id: memberId });
    expect(
      writes
        .slice(4)
        .map((row) => row.member_id?.value)
        .sort(),
    ).toEqual([a, b].sort());
    for (const row of writes.slice(4)) {
      expect(row.redacted?.value).toBe('true');
      expect(row).not.toHaveProperty('merged');
    }
  });

  it('keeps the retired key, restores two active rows on split and fences replay after erasure', async () => {
    const f = await fixture(true);
    const id = randomUUID();
    expect(await f.merge(id)).toMatchObject([{ status: 'sent' }]);
    expect(await f.merge(id)).toEqual([]);
    // A second event ID for the same retired key must not create a
    // spurious skipped delivery or spoil the sink's health.
    expect(await f.merge()).toEqual([]);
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
    expect(await f.merge()).toEqual([]);
    expect(await f.read(f.survivor)).toMatchObject({ redacted: false, merged: false });
  });

  it('writes the survivor again when a merge changes nothing its profile says', async () => {
    const f = await fixture(true);
    const sweep = () => t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx));
    for (const row of await sweep()) await f.send(row.deliveryId);
    const third = await t.db.tenant(f.ws, async (tx) => {
      const seeded = await seedIdentity(tx, f.connectionId, { activity: 1 });
      await tx
        .insert(schema.memberProfiles)
        .values({ memberId: seeded.memberId, attrs: { name: 'Member' } });
      return seeded;
    });
    await f.event('member.created', { member_id: third.memberId });
    // Nothing older is left to write them for another reason.
    expect(await sweep()).toEqual([]);
    const joined = await t.db.tenant(f.ws, (tx) =>
      mergeMembers(tx, { memberId: f.survivor, otherMemberId: third.memberId }),
    );
    expect(joined.memberId).toBe(f.survivor);
    const due = await sweep();
    expect(due.filter((row) => row.action === 'upsert').map((row) => row.subjectId)).toEqual([
      f.survivor,
    ]);
    for (const row of due) expect((await f.send(row.deliveryId)).status).toBe('sent');
    expect(await f.read(f.survivor)).toMatchObject({ merged: false, activity_90d: '3' });
    expect(await f.read(third.memberId)).toMatchObject({ merged: true });
    expect(await sweep()).toEqual([]);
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

  it('refuses an old claim even when the replacement projection has already verified', async () => {
    const f = await fixture(true);
    const loaded = await t.db.tenant(f.ws, (tx) => loadSink(tx, f.sink.id, f.runtime));
    await t.db.tenant(f.ws, (tx) => updateSink(tx, f.sink.id, { config: { mark_merges: false } }));
    expect((await f.verify()).ok).toBe(true);
    await expect(
      pieceContext(t.db, f.ws, loaded, f.runtime, () => new Date(), { requireVerified: true }),
    ).rejects.toThrow(/verify again/);
  });

  it('skips an imported key whose owner cannot be recovered after a split', async () => {
    const f = await fixture(true);
    const id = await t.db.tenant(f.ws, async (tx) => {
      const [legacy] = await tx
        .insert(schema.members)
        .values({ status: 'tombstone', mergedInto: f.survivor })
        .returning();
      if (!legacy) throw new Error('Missing legacy member');
      await tx.insert(schema.sinkDeliveries).values({
        sinkId: f.sink.id,
        eventId: randomUUID(),
        memberId: legacy.id,
        status: 'sent',
      });
      await tx.insert(schema.auditEvents).values({
        actorType: 'user',
        actorId: 'tester',
        action: 'member.split',
        subjects: { from: f.survivor },
      });
      return legacy.id;
    });
    expect(
      await f.event('member.merged', { member_id: f.survivor, merged_member_ids: [id] }),
    ).toMatchObject([
      { status: 'skipped', reason: expect.stringContaining('Cannot check erasure') },
    ]);
    expect(await f.read(id)).toBeUndefined();
  });

  it('still rechecks a marker queued before the setting was switched off', async () => {
    const f = await fixture(true);
    const [pending] = await t.db.tenant(f.ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: randomUUID(),
        topic: 'member.merged',
        payload: { member_id: f.survivor, merged_member_ids: [f.loser.memberId] },
      }),
    );
    if (!pending) throw new Error('Expected a queued marker');
    await t.db.tenant(f.ws, (tx) => updateSink(tx, f.sink.id, { config: { mark_merges: false } }));
    expect((await f.verify()).ok).toBe(true);
    expect(await f.send(pending.deliveryId)).toMatchObject({ status: 'skipped' });
    expect(await f.read(f.loser.memberId)).toMatchObject({ name: 'Member', merged: false });
  });

  it('erases both keys if the optional column disappears after verification', async () => {
    const f = await fixture(true);
    expect(await f.merge()).toMatchObject([{ status: 'sent' }]);
    await t.pool.query(`alter table ${f.table} rename column merged to retired`);
    await redactMember(t.db, f.ws, { memberId: f.survivor, reason: 'Schema drift' });
    expect(await f.event('member.redacted', { member_id: f.survivor })).toMatchObject([
      { status: 'sent' },
      { status: 'sent' },
    ]);
    for (const key of [f.survivor, f.loser.memberId])
      expect(await f.read(key)).toMatchObject({ redacted: true, name: null });
  });

  it('upgrades a legacy table explicitly and backfills the missed merge once', async () => {
    const f = await fixture(false);
    expect(await f.merge()).toEqual([]);
    expect(await f.read(f.loser.memberId)).not.toHaveProperty('merged');
    const updated = await t.db.tenant(f.ws, (tx) =>
      updateSink(tx, f.sink.id, { config: { mark_merges: true } }),
    );
    expect(updated.verifiedAt).toBeFalsy();
    expect(await f.verify()).toMatchObject({
      ok: false,
      message: expect.stringContaining('merged column'),
    });
    await t.pool.query(`alter table ${f.table} add column merged text`);
    expect((await f.verify()).ok).toBe(false);
    await t.pool.query(
      `alter table ${f.table} alter column merged type boolean using merged::boolean`,
    );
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
    expect(await f.read(f.survivor)).toMatchObject({ redacted: true, merged: false, name: null });
    expect(await f.read(f.loser.memberId)).toMatchObject({
      redacted: true,
      merged: true,
      name: null,
    });
    expect(await f.merge()).toEqual([]);
    expect((await f.preview()).users).toBe(0);
  });
});
