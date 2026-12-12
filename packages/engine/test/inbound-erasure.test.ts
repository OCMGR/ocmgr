import { GenericConfig, mapGenericPayload } from '@ocmgr/connector-generic';
import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  expectDbError,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  getInbound,
  listInbound,
  processInbound,
  pushSourceData,
  recordInbound,
  replayInbound,
} from '../src/inbound.js';
import { redactMember } from '../src/redact.js';

const observedAt = new Date('2026-09-01T00:00:00.000Z');
const erasedAt = new Date('2026-09-02T00:00:00.000Z');

describe.skipIf(databaseUrl() === null)('inbound erasure fence', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each(['users', 'activities'] as const)(
    'clears a received standard push attributed through %s before processing',
    async (records) => {
      const ws = await seedWorkspace(t.system);
      const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
      const connectionId = await run((tx) => seedConnection(tx, 'generic'));
      const user = { id: 'queued-person', name: 'Queued Person', email: 'queued@example.test' };
      const initial = await run((tx) =>
        pushSourceData(tx, { id: connectionId, payload: { users: [user] } }),
      );
      await processInbound(t.db, ws, initial.inbound_event_id);
      const [identity] = await run((tx) => tx.select().from(schema.identities));
      if (!identity) throw new Error('Missing identity');
      const payload =
        records === 'users'
          ? { users: [{ ...user, id: `\t${user.id}\n`, name: 'Updated Person' }] }
          : {
              activities: [
                {
                  id: 'queued-event',
                  userId: `\u00a0${user.id}\t`,
                  type: 'joined',
                  occurredAt: observedAt.toISOString(),
                },
              ],
            };
      const queued = await run((tx) => pushSourceData(tx, { id: connectionId, payload }));
      expect(await run((tx) => getInbound(tx, queued.inbound_event_id))).toMatchObject({
        status: 'received',
      });
      await redactMember(t.db, ws, {
        memberId: identity.memberId,
        reason: 'Scope queued receipt erasure',
      });
      const read = () =>
        run((tx) =>
          tx
            .select()
            .from(schema.inboundEvents)
            .where(eq(schema.inboundEvents.id, queued.inbound_event_id)),
        );
      expect((await read())[0]).toMatchObject({ payload: null, rawPayload: null });
      await processInbound(t.db, ws, queued.inbound_event_id);
      expect((await read())[0]).toMatchObject({ payload: null, status: 'ignored' });
    },
  );

  it('matches numeric account IDs by their mapper spelling without conflating string IDs', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const connectionId = await run((tx) => seedConnection(tx, 'generic'));
    const push = (id: string | number, name: string) =>
      run((tx) =>
        pushSourceData(tx, {
          id: connectionId,
          payload: { users: [{ id, name }] },
        }),
      );
    const first = await push('1e-7', 'First');
    await processInbound(t.db, ws, first.inbound_event_id);
    const [person] = await run((tx) => tx.select().from(schema.identities));
    if (!person) throw new Error('Missing identity');
    const numeric = await push(1e-7, 'Updated');
    const other = await push('0.0000001', 'Other');
    await redactMember(t.db, ws, { memberId: person.memberId, reason: 'Erase numeric account' });
    expect(await run((tx) => getInbound(tx, numeric.inbound_event_id))).toMatchObject({
      redacted: true,
    });
    expect(await run((tx) => getInbound(tx, other.inbound_event_id))).toMatchObject({
      redacted: false,
    });
  });

  it('attributes queued byte-stored JSON by account and leaves unrelated bytes intact', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const connectionId = await run((tx) => seedConnection(tx, 'generic'));
    const push = (id: string, name: string) =>
      run((tx) =>
        pushSourceData(tx, {
          id: connectionId,
          payload: { users: [{ id, name }] },
        }),
      );
    const first = await push('known', 'Before');
    await processInbound(t.db, ws, first.inbound_event_id);
    const [person] = await run((tx) => tx.select().from(schema.identities));
    if (!person) throw new Error('Missing identity');
    const queued = await push('known', 'After\u0000');
    const other = await push('other', 'Other\u0000');
    const read = (id: string) =>
      run((tx) =>
        tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.id, id)),
      ).then((rows) => rows[0]);
    expect((await read(queued.inbound_event_id))?.rawPayload).toBeInstanceOf(Buffer);
    await redactMember(t.db, ws, { memberId: person.memberId, reason: 'Erase queued receipt' });
    expect(await read(queued.inbound_event_id)).toMatchObject({
      rawPayload: null,
      payload: null,
      redactedAt: expect.any(Date),
    });
    expect((await read(other.inbound_event_id))?.rawPayload).toBeInstanceOf(Buffer);
  });

  it.each([false, true])(
    'clears a later push and preserves unrelated records (mixed: %s)',
    async (mixed) => {
      const ws = await seedWorkspace(t.system);
      const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
      const connectionId = await run((tx) => seedConnection(tx, 'generic'));
      const user = { id: 'later-person', name: 'Later Person', email: 'later@example.test' };
      const initial = await run((tx) =>
        pushSourceData(tx, { id: connectionId, payload: { users: [user] } }),
      );
      await processInbound(t.db, ws, initial.inbound_event_id);
      const [identity] = await run((tx) => tx.select().from(schema.identities));
      if (!identity) throw new Error('Missing identity');
      await redactMember(t.db, ws, {
        memberId: identity.memberId,
        reason: 'Scope later receipt erasure',
      });
      const other = { id: 'kept-person', name: 'Kept Person' };
      const keptActivity = {
        id: 'kept-event',
        userId: other.id,
        type: 'joined',
        occurredAt: observedAt.toISOString(),
      };
      const later = await run((tx) =>
        pushSourceData(tx, {
          id: connectionId,
          payload: {
            users: [{ ...user, name: 'Updated Person' }, ...(mixed ? [other] : [])],
            activities: [
              {
                id: 'erased-event',
                userId: user.id,
                type: 'joined',
                occurredAt: observedAt.toISOString(),
              },
              ...(mixed ? [keptActivity] : []),
            ],
          },
        }),
      );
      await processInbound(t.db, ws, later.inbound_event_id);
      const [row] = await run((tx) =>
        tx
          .select()
          .from(schema.inboundEvents)
          .where(eq(schema.inboundEvents.id, later.inbound_event_id)),
      );
      expect(row?.payload).toEqual(mixed ? { users: [other], activities: [keptActivity] } : null);
      expect(row?.rawPayload).toBeNull();
      expect(row?.redactedAt).not.toBeNull();
      expect(row?.status).toBe('processed');
      const observations = await run((tx) =>
        tx
          .select()
          .from(schema.observations)
          .where(eq(schema.observations.identityId, identity.id)),
      );
      expect(observations).toHaveLength(2);
      expect(observations.every((row) => row.value === null && row.redactedAt !== null)).toBe(true);
      if (mixed) {
        const replay = await run((tx) => replayInbound(tx, later.inbound_event_id));
        await processInbound(t.db, ws, replay.inbound_event_id);
        expect((await run((tx) => getInbound(tx, replay.inbound_event_id))).status).toBe(
          'processed',
        );
      }
    },
  );

  it.each([false, true])(
    'resumes cleanup and dispatch after an interruption (byte-only: %s)',
    async (bytes) => {
      const ws = await seedWorkspace(t.system);
      const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
      const connectionId = await run((tx) => seedConnection(tx, 'generic'));
      const first = await run((tx) =>
        pushSourceData(tx, {
          id: connectionId,
          payload: { users: [{ id: 'erased', name: 'Erased' }] },
        }),
      );
      await processInbound(t.db, ws, first.inbound_event_id);
      const [identity] = await run((tx) => tx.select().from(schema.identities));
      if (!identity) throw new Error('Missing identity');
      await redactMember(t.db, ws, {
        memberId: identity.memberId,
        reason: 'Scope recovery erasure',
      });
      const kept = { id: 'kept', name: 'Kept' };
      const later = await run((tx) =>
        pushSourceData(tx, {
          id: connectionId,
          payload: { users: [{ id: 'erased', name: bytes ? 'Later\u0000' : 'Later' }, kept] },
        }),
      );
      await expect(
        processInbound(
          {
            ...t.db,
            redactor: async () => {
              throw new Error('Cleanup interrupted');
            },
          },
          ws,
          later.inbound_event_id,
        ),
      ).rejects.toThrow();
      const read = () =>
        run((tx) =>
          tx
            .select()
            .from(schema.inboundEvents)
            .where(eq(schema.inboundEvents.id, later.inbound_event_id)),
        );
      expect((await read())[0]).toMatchObject({
        status: 'processed',
        effects: { erasedRecords: true },
      });
      await run((tx) =>
        tx
          .update(schema.workspaceSettings)
          .set({ privacy: { events_include_personal_data: true } }),
      );
      expect(await run((tx) => getInbound(tx, later.inbound_event_id))).toMatchObject({
        payloadVisible: false,
        providerEventId: `erased:${later.inbound_event_id}`,
      });
      const page = await run((tx) => listInbound(tx, { limit: 10 }));
      expect(page.events.find((event) => event.id === later.inbound_event_id)).toMatchObject({
        providerEventId: `erased:${later.inbound_event_id}`,
        sizeBytes: null,
        eventType: null,
      });
      await expect(run((tx) => replayInbound(tx, later.inbound_event_id))).rejects.toThrow(
        'cleanup is pending',
      );
      const recovered = await processInbound(t.db, ws, later.inbound_event_id);
      expect(recovered).not.toBeNull();
      expect((await read())[0]?.effects?.erasedRecords).toBe(false);
      expect(await run((tx) => getInbound(tx, later.inbound_event_id))).toMatchObject({
        payloadVisible: !bytes,
      });
      expect((await read())[0]?.payload).toEqual(bytes ? null : { users: [kept] });
      const retried = await processInbound(t.db, ws, later.inbound_event_id);
      expect(retried?.identityIds).toEqual(recovered?.identityIds);
      expect(retried?.identityIds).toHaveLength(1);
      const [survivor] = await run((tx) =>
        tx.select().from(schema.identities).where(eq(schema.identities.externalId, 'id:kept')),
      );
      if (!survivor) throw new Error('Missing surviving identity');
      await redactMember(t.db, ws, {
        memberId: survivor.memberId,
        reason: 'Erase remaining member',
      });
      expect(await processInbound(t.db, ws, later.inbound_event_id)).toBeNull();
    },
  );

  it('scopes successive erasures to the remaining people in a queued mixed receipt', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const connectionId = await run((tx) => seedConnection(tx, 'generic'));
    const users = [
      { id: 'first', name: 'First' },
      { id: 'second', name: 'Second' },
    ];
    const first = await run((tx) => pushSourceData(tx, { id: connectionId, payload: { users } }));
    await processInbound(t.db, ws, first.inbound_event_id);
    const identities = await run((tx) => tx.select().from(schema.identities));
    const queued = await run((tx) =>
      pushSourceData(tx, { id: connectionId, payload: { users, activities: [] } }),
    );
    for (const identity of identities)
      await redactMember(t.db, ws, {
        memberId: identity.memberId,
        reason: 'Scope remaining queued records',
      });
    const [row] = await run((tx) =>
      tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, queued.inbound_event_id)),
    );
    expect(row?.payload).toBeNull();
    await processInbound(t.db, ws, queued.inbound_event_id);
    expect((await run((tx) => getInbound(tx, queued.inbound_event_id))).status).toBe('ignored');
  });

  it('clears a failed standard push by source ID, without guessing across connections or mappings', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const connectionId = await run((tx) => seedConnection(tx, 'generic'));
    const other = await run((tx) => seedConnection(tx, 'generic'));
    const user = { id: 'failed-person', name: 'Failed Person', email: 'failed@example.test' };
    const good = await run((tx) =>
      recordInbound(tx, {
        connectionId,
        raw: Buffer.from(JSON.stringify({ users: [user] })),
        verified: true,
      }),
    );
    await processInbound(t.db, ws, good.inbound_event_id);
    const [identity] = await run((tx) => tx.select().from(schema.identities));
    if (!identity) throw new Error('Missing identity');
    const receipts: string[] = [];
    for (const [connection, payload] of [
      [connectionId, { users: [user], activities: [{ user_id: user.id }] }],
      [other, { users: [user] }],
      [connectionId, { unknown: user }],
      [connectionId, { users: { id: user.id } }],
    ] as const) {
      const receipt = await run((tx) =>
        recordInbound(tx, {
          connectionId: connection,
          raw: Buffer.from(JSON.stringify(payload)),
          verified: true,
        }),
      );
      await run((tx) =>
        tx
          .update(schema.inboundEvents)
          .set({ status: 'failed' })
          .where(eq(schema.inboundEvents.id, receipt.inbound_event_id)),
      );
      receipts.push(receipt.inbound_event_id);
    }
    await redactMember(t.db, ws, {
      memberId: identity.memberId,
      reason: 'Failed push erasure regression',
    });
    const rows = await run((tx) => tx.select().from(schema.inboundEvents));
    expect(rows.find((r) => r.id === receipts[0])?.payload).toBeNull();
    for (const id of receipts.slice(1))
      expect(rows.find((r) => r.id === id)?.payload).not.toBeNull();
  });

  it('removes one person from a mixed batch and its replay family without erasing the other', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const connectionId = await run((tx) => seedConnection(tx, 'generic'));
    const payload = {
      users: [
        { id: 'erase', name: 'Erase Me' },
        { id: 'keep', name: 'Keep Me' },
      ],
      activities: [],
    };
    const receipt = await run((tx) =>
      recordInbound(tx, {
        connectionId,
        raw: Buffer.from(JSON.stringify(payload)),
        verified: true,
      }),
    );
    await processInbound(t.db, ws, receipt.inbound_event_id);
    const replay = await run((tx) => replayInbound(tx, receipt.inbound_event_id));
    const people = await run((tx) => tx.select().from(schema.identities));
    const erased = people.find((p) => p.externalId === 'id:erase');
    const kept = people.find((p) => p.externalId === 'id:keep');
    if (!erased || !kept) throw new Error('missing people');
    await redactMember(t.db, ws, { memberId: erased.memberId, reason: 'shared batch regression' });
    for (const id of [receipt.inbound_event_id, replay.inbound_event_id]) {
      const [row] = await run((tx) =>
        tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.id, id)),
      );
      expect(row?.payload).toEqual({ users: [{ id: 'keep', name: 'Keep Me' }], activities: [] });
      expect(row?.redactedAt).not.toBeNull();
    }
    const restorePayload = (tx: import('@ocmgr/db').TenantTx) =>
      tx
        .update(schema.inboundEvents)
        .set({ payload })
        .where(eq(schema.inboundEvents.id, receipt.inbound_event_id));
    // The app cannot write payloads at all. The erasure role can, but the
    // trigger must still prevent it from restoring this person's records.
    await expectDbError(run(restorePayload), /permission denied for table inbound_events/);
    await expectDbError(
      t.db.redactor(ws, async (tx) => restorePayload(tx)),
      /cannot be restored/,
    );
    const again = await run((tx) => replayInbound(tx, receipt.inbound_event_id));
    await processInbound(t.db, ws, again.inbound_event_id);
    expect(await run((tx) => getInbound(tx, receipt.inbound_event_id))).toMatchObject({
      redacted: false,
      partiallyRedacted: true,
    });
    await redactMember(t.db, ws, { memberId: erased.memberId, reason: 'repeat' });
    expect((await run((tx) => getInbound(tx, receipt.inbound_event_id))).partiallyRedacted).toBe(
      true,
    );
    await redactMember(t.db, ws, { memberId: kept.memberId, reason: 'second person' });
    expect((await run((tx) => getInbound(tx, receipt.inbound_event_id))).redacted).toBe(true);
  });

  it.each(['replay', 'delayed original', 'cutoff boundary'] as const)(
    '%s cannot restore erased observations or profile; fresh intake on the same external ID is dropped',
    async (mode) => {
      const ws = await seedWorkspace(t.system);
      const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
      const connectionId = await run((tx) => seedConnection(tx, 'generic'));
      const user = { id: 'erased', name: 'Erased Person', email: 'erased@example.test' };
      const original = await run((tx) =>
        recordInbound(tx, {
          connectionId,
          raw: Buffer.from(JSON.stringify({ users: [user] })),
          verified: true,
          now: observedAt,
        }),
      );
      const initial = await processInbound(t.db, ws, original.inbound_event_id);
      expect(initial?.identityIds).toHaveLength(1);
      const [identity] = await run((tx) => tx.select().from(schema.identities));
      if (!identity) throw new Error('Missing ingested identity');
      const snapshot = () =>
        run(async (tx) => ({
          observations: await tx
            .select()
            .from(schema.observations)
            .where(eq(schema.observations.identityId, identity.id))
            .orderBy(schema.observations.id),
          profiles: await tx
            .select({ attrs: schema.memberProfiles.attrs, why: schema.memberProfiles.why })
            .from(schema.memberProfiles)
            .where(eq(schema.memberProfiles.memberId, identity.memberId)),
          keys: await tx
            .select()
            .from(schema.identityKeys)
            .where(eq(schema.identityKeys.identityId, identity.id)),
        }));
      const before = await snapshot();
      expect(before.observations.map((o) => o.value).sort()).toEqual([user.name, user.email]);
      expect(JSON.stringify(before.profiles)).toContain(user.name);
      expect(JSON.stringify(before.profiles)).toContain(user.email);

      // A second delivery accepted before erasure, but never processed. Include
      // an unrelated account to prove the fence is per identity, not per batch.
      const delayed =
        mode === 'replay'
          ? null
          : await run((tx) =>
              recordInbound(tx, {
                connectionId,
                raw: Buffer.from(
                  JSON.stringify({
                    users: [
                      { ...user, name: 'Old queued name' },
                      { id: 'bystander', name: 'Unaffected Person' },
                    ],
                    activities: [
                      {
                        id: 'queued-activity',
                        userId: user.id,
                        type: 'joined',
                        occurredAt: observedAt.toISOString(),
                        ref: 'https://example.test/erased',
                      },
                    ],
                  }),
                ),
                verified: true,
                now: mode === 'cutoff boundary' ? erasedAt : observedAt,
              }),
            );
      const erased = await redactMember(t.db, ws, {
        memberId: identity.memberId,
        reason: 'Inbound erasure regression',
        now: erasedAt,
      });
      expect(erased.observations).toBe(2);
      const cleared = await snapshot();
      expect(cleared.observations.every((o) => o.value === null && o.redactedAt !== null)).toBe(
        true,
      );
      expect(cleared.profiles).toEqual([{ attrs: {}, why: {} }]);
      expect(cleared.keys).toEqual([]);

      if (delayed) {
        await processInbound(t.db, ws, delayed.inbound_event_id);
        expect((await run((tx) => getInbound(tx, delayed.inbound_event_id))).status).toBe(
          'processed',
        );
      } else {
        // The original delivery was erased along with the member,
        // so there is nothing left to replay and the attempt is refused. The
        // fence below still holds for every delivery erasure cannot attribute.
        await expect(run((tx) => replayInbound(tx, original.inbound_event_id))).rejects.toThrow(
          /erased on a redaction request/i,
        );
        const erasedDelivery = await run((tx) => getInbound(tx, original.inbound_event_id));
        expect(erasedDelivery.redacted).toBe(true);
        expect(erasedDelivery.payloadVisible).toBe(false);
      }
      expect(await snapshot()).toEqual(cleared);
      expect(await run((tx) => tx.select().from(schema.activityEvents))).toEqual([]);
      if (delayed) {
        const all = await run((tx) => tx.select().from(schema.observations));
        expect(all.some((o) => o.value === 'Unaffected Person')).toBe(true);
      }

      // ADR 0016 tombstones the external ID, including newer deliveries.
      const fresh = await run((tx) =>
        recordInbound(tx, {
          connectionId,
          providerEventId: 'fresh-after-erasure',
          raw: Buffer.from(JSON.stringify({ users: [user] })),
          verified: true,
          now: new Date(erasedAt.getTime() + 1),
        }),
      );
      await processInbound(t.db, ws, fresh.inbound_event_id);
      const returned = await snapshot();
      expect(
        returned.observations
          .filter((o) => o.redactedAt === null)
          .map((o) => o.value)
          .sort(),
      ).toEqual([]);
      expect(returned).toEqual(cleared);
      const receipt = await run((tx) =>
        tx
          .select()
          .from(schema.ingestRuns)
          .where(
            eq(
              schema.ingestRuns.id,
              sql`(select ingest_run_id from inbound_events where id=${fresh.inbound_event_id}::uuid)`,
            ),
          ),
      );
      expect(receipt[0]?.counts).toMatchObject({ erasedDropped: 2, observations: 0 });
    },
  );

  /**
   * ADR 0021 keeps the raw delivery for 30 days, and for a
   * community webhook the raw delivery is the post. Erasure must not wait for
   * the sweep.
   */
  it('nulls the payload of every delivery it can attribute, and leaves the rest alone', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const connectionId = await run((tx) => seedConnection(tx, 'generic'));
    await run((tx) =>
      tx
        .insert(schema.workspaceSettings)
        .values({ privacy: { events_include_personal_data: true } })
        .onConflictDoUpdate({
          target: schema.workspaceSettings.workspaceId,
          set: { privacy: { events_include_personal_data: true } },
        }),
    );
    const deliver = async (providerEventId: string, body: unknown) => {
      const receipt = await run((tx) =>
        recordInbound(tx, {
          connectionId,
          providerEventId,
          raw: Buffer.from(JSON.stringify(body)),
          verified: true,
          now: observedAt,
        }),
      );
      await processInbound(t.db, ws, receipt.inbound_event_id);
      return receipt.inbound_event_id;
    };
    const post = 'Here is my email, erased@example.test, and my unpublished address.';
    const erasedDelivery = await deliver('erased-post', {
      users: [{ id: 'erased', name: 'Erased Person', email: 'erased@example.test' }],
      activities: [
        {
          id: 'erased-post',
          userId: 'erased',
          type: 'post',
          text: post,
          occurredAt: observedAt.toISOString(),
          ref: 'https://example.test/erased',
        },
      ],
    });
    const bystanderDelivery = await deliver('bystander-post', {
      users: [{ id: 'bystander', name: 'Unaffected Person', email: 'stays@example.test' }],
    });
    const [erasedIdentity] = await run((tx) =>
      tx.select().from(schema.identities).where(eq(schema.identities.externalId, 'id:erased')),
    );
    if (!erasedIdentity) throw new Error('Missing ingested identity');
    expect(JSON.stringify(await run((tx) => getInbound(tx, erasedDelivery)))).toContain(post);

    const result = await redactMember(t.db, ws, {
      memberId: erasedIdentity.memberId,
      reason: 'GDPR erasure request',
      now: erasedAt,
    });
    expect(result.inboundEvents).toBe(1);

    const rows = await run((tx) => tx.select().from(schema.inboundEvents));
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(erasedDelivery)).toMatchObject({
      payload: null,
      rawPayload: null,
      redactedAt: erasedAt,
    });
    // The receipt stays: erasure nulls values and keeps structure.
    expect(byId.get(erasedDelivery)?.ingestRunId).not.toBeNull();
    expect(byId.get(bystanderDelivery)?.redactedAt).toBeNull();
    expect(JSON.stringify(byId.get(bystanderDelivery)?.payload)).toContain('Unaffected Person');

    // Inspection says erased rather than showing an empty payload, even with
    // the personal-data opt-in on; replay of it is refused.
    const shown = await run((tx) => getInbound(tx, erasedDelivery));
    expect(shown).toMatchObject({ redacted: true, payloadVisible: false });
    expect(shown).not.toHaveProperty('payload');
    expect(shown).not.toHaveProperty('rawPayload');
    expect(JSON.stringify(shown)).not.toContain(post);
    await expect(run((tx) => replayInbound(tx, erasedDelivery))).rejects.toThrow(
      /erased on a redaction request/i,
    );
    const bystanderView = await run((tx) => getInbound(tx, bystanderDelivery));
    expect(bystanderView).toMatchObject({ redacted: false, payloadVisible: true });
    expect(await run((tx) => replayInbound(tx, bystanderDelivery))).toMatchObject({
      duplicate: false,
    });

    // The audit row carries the count and never the bytes.
    const [audit] = await run((tx) =>
      tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'member.redacted')),
    );
    expect(audit?.after).toMatchObject({ inboundEvents: 1 });
    expect(JSON.stringify(audit)).not.toContain(post);
  });

  /**
   * A replay of a processed delivery, or a delivery repeating a profile
   * already on file, can create no account, observation or activity under
   * its own run. Erasure must still attribute and clear its payload.
   */
  it('erases a processed replay and a repeated profile that created nothing', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const connectionId = await run((tx) => seedConnection(tx, 'generic'));
    const body = { users: [{ id: 'erased', name: 'Erased Person', email: 'erased@example.test' }] };
    const deliver = async (providerEventId: string) => {
      const receipt = await run((tx) =>
        recordInbound(tx, {
          connectionId,
          providerEventId,
          raw: Buffer.from(JSON.stringify(body)),
          verified: true,
          now: observedAt,
        }),
      );
      await processInbound(t.db, ws, receipt.inbound_event_id);
      return receipt.inbound_event_id;
    };
    const original = await deliver('profile-1');
    const repeat = await deliver('profile-2');
    const replay = await run((tx) => replayInbound(tx, original));
    await processInbound(t.db, ws, replay.inbound_event_id);
    const [identity] = await run((tx) => tx.select().from(schema.identities));
    if (!identity) throw new Error('Missing ingested identity');

    const result = await redactMember(t.db, ws, {
      memberId: identity.memberId,
      reason: 'Replay erasure regression',
      now: erasedAt,
    });
    expect(result.inboundEvents).toBe(3);
    const rows = await run((tx) => tx.select().from(schema.inboundEvents));
    expect(rows).toHaveLength(3);
    for (const id of [original, repeat, replay.inbound_event_id])
      expect(rows.find((r) => r.id === id)).toMatchObject({
        status: 'processed',
        payload: null,
        rawPayload: null,
        redactedAt: erasedAt,
      });
  });

  /*
   * Erasure follows the replay family. A failed original can have no run
   * or effects while its successful replay is attributable; both contain
   * the same person's bytes. Likewise, a replay of an attributed original
   * must be cleared even when the replay fails.
   */
  it('erases the failed original of an attributed replay, and every replay of an attributed delivery', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const connectionId = await run((tx) => seedConnection(tx, 'generic'));
    const record = (providerEventId: string, id: string) =>
      run((tx) =>
        recordInbound(tx, {
          connectionId,
          providerEventId,
          raw: Buffer.from(
            JSON.stringify({
              users: [{ id, name: `Person ${id}`, email: `${id}@example.test` }],
            }),
          ),
          verified: true,
          now: observedAt,
        }),
      );
    // Failed before it could ingest anything: no run, no effects.
    const failed = (await record('profile-failed', 'erased')).inbound_event_id;
    await run((tx) =>
      tx
        .update(schema.inboundEvents)
        .set({ status: 'failed', error: 'mapping error', dispatchedAt: observedAt })
        .where(eq(schema.inboundEvents.id, failed)),
    );
    const replay = (await run((tx) => replayInbound(tx, failed))).inbound_event_id;
    await processInbound(t.db, ws, replay);
    // The other way round: an attributed delivery, replayed into a failure.
    const processed = (await record('profile-processed', 'erased')).inbound_event_id;
    await processInbound(t.db, ws, processed);
    const failedReplay = (await run((tx) => replayInbound(tx, processed))).inbound_event_id;
    await run((tx) =>
      tx
        .update(schema.inboundEvents)
        .set({ status: 'failed', error: 'mapping error', dispatchedAt: observedAt })
        .where(eq(schema.inboundEvents.id, failedReplay)),
    );
    // Somebody else's failed delivery and its replay stay.
    const other = (await record('profile-other', 'bystander')).inbound_event_id;
    await run((tx) =>
      tx
        .update(schema.inboundEvents)
        .set({ status: 'failed', error: 'mapping error', dispatchedAt: observedAt })
        .where(eq(schema.inboundEvents.id, other)),
    );
    const otherReplay = (await run((tx) => replayInbound(tx, other))).inbound_event_id;
    await processInbound(t.db, ws, otherReplay);
    const [identity] = await run((tx) =>
      tx.select().from(schema.identities).where(eq(schema.identities.externalId, 'id:erased')),
    );
    if (!identity) throw new Error('Missing ingested identity');

    const result = await redactMember(t.db, ws, {
      memberId: identity.memberId,
      reason: 'Replay family erasure',
      now: erasedAt,
    });
    expect(result.inboundEvents).toBe(4);
    const rows = await run((tx) => tx.select().from(schema.inboundEvents));
    for (const id of [failed, replay, processed, failedReplay])
      expect(rows.find((r) => r.id === id)).toMatchObject({
        payload: null,
        rawPayload: null,
        redactedAt: erasedAt,
      });
    for (const id of [other, otherReplay])
      expect(rows.find((r) => r.id === id)?.redactedAt).toBeNull();
  });

  /*
   * The replay foreign key is ON DELETE SET NULL and the sweep deletes
   * oldest first, so sweeping an original removes its replays' links to it
   * and each other. Erasure must still reach failed siblings of an
   * attributed replay.
   */
  it('erases a failed sibling replay after their original was swept', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const connectionId = await run((tx) => seedConnection(tx, 'generic'));
    const fail = (id: string) =>
      run((tx) =>
        tx
          .update(schema.inboundEvents)
          .set({ status: 'failed', error: 'mapping error', dispatchedAt: observedAt })
          .where(eq(schema.inboundEvents.id, id)),
      );
    const original = (
      await run((tx) =>
        recordInbound(tx, {
          connectionId,
          providerEventId: 'profile-swept',
          raw: Buffer.from(
            JSON.stringify({ users: [{ id: 'erased', name: 'Erased', email: 'e@example.test' }] }),
          ),
          verified: true,
          now: observedAt,
        }),
      )
    ).inbound_event_id;
    await fail(original);
    const failedSibling = (await run((tx) => replayInbound(tx, original))).inbound_event_id;
    await fail(failedSibling);
    const replay = (await run((tx) => replayInbound(tx, original))).inbound_event_id;
    await processInbound(t.db, ws, replay);
    // The sweep reaches the original first: both replays lose their link to it.
    await t.superuser.query('delete from inbound_events where id = $1', [original]);
    const [identity] = await run((tx) =>
      tx.select().from(schema.identities).where(eq(schema.identities.externalId, 'id:erased')),
    );
    if (!identity) throw new Error('Missing ingested identity');
    const result = await redactMember(t.db, ws, {
      memberId: identity.memberId,
      reason: 'Swept family erasure',
      now: erasedAt,
    });
    expect(result.inboundEvents).toBe(2);
    const rows = await run((tx) => tx.select().from(schema.inboundEvents));
    for (const id of [replay, failedSibling])
      expect(rows.find((r) => r.id === id)).toMatchObject({ payload: null, redactedAt: erasedAt });
  });

  /**
   * A delivery naming an existing account only in a label writes nothing
   * to it and creates nothing. Erasure must attribute its bytes even though
   * neither its run nor `effects.identityIds` identifies the account.
   */
  it('erases a processed delivery that named the account only in a label', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const connectionId = await run((tx) => seedConnection(tx, 'generic'));
    const profile = await run((tx) =>
      recordInbound(tx, {
        connectionId,
        raw: Buffer.from(JSON.stringify({ users: [{ id: 'erased', name: 'Erased Person' }] })),
        verified: true,
        now: observedAt,
      }),
    );
    await processInbound(t.db, ws, profile.inbound_event_id);
    const [identity] = await run((tx) => tx.select().from(schema.identities));
    if (!identity) throw new Error('Missing ingested identity');
    const labelled = await run((tx) =>
      recordInbound(tx, {
        connectionId,
        providerEventId: 'label-only',
        raw: Buffer.from(JSON.stringify({ id: 'erased', tags: ['erased-person-tag'] })),
        verified: true,
        adapter: 'commonroom-user',
        now: observedAt,
      }),
    );
    const effects = await processInbound(t.db, ws, labelled.inbound_event_id, async () => ({
      page: {
        fragments: [],
        activities: [],
        labels: [{ kind: 'tag', externalId: identity.externalId, key: 'erased-person-tag' }],
      },
    }));
    expect(effects).toMatchObject({ identityIds: [], activityIds: [] });

    const result = await redactMember(t.db, ws, {
      memberId: identity.memberId,
      reason: 'Label-only delivery erasure regression',
      now: erasedAt,
    });
    expect(result.inboundEvents).toBe(2);
    const [row] = await run((tx) =>
      tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, labelled.inbound_event_id)),
    );
    expect(row).toMatchObject({ payload: null, rawPayload: null, redactedAt: erasedAt });
  });

  it('checks the fence after asynchronous adapter preparation, not before it', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const connectionId = await run((tx) => seedConnection(tx, 'generic'));
    const payload = {
      users: [{ id: 'in-flight', name: 'Erased Person', email: 'erased@example.test' }],
    };
    const original = await run((tx) =>
      recordInbound(tx, {
        connectionId,
        raw: Buffer.from(JSON.stringify(payload)),
        verified: true,
        now: observedAt,
      }),
    );
    await processInbound(t.db, ws, original.inbound_event_id);
    const [identity] = await run((tx) => tx.select().from(schema.identities));
    if (!identity) throw new Error('Missing ingested identity');
    const pending = await run((tx) =>
      recordInbound(tx, {
        connectionId,
        raw: Buffer.from(JSON.stringify(payload)),
        verified: true,
        providerEventId: 'in-flight',
        // A known adapter is prepared by the caller, not mapped in place;
        // an unknown one waits for an upgraded worker and never reaches `prepare`.
        adapter: 'commonroom-user',
        now: observedAt,
      }),
    );
    let prepared = false;
    const effects = await processInbound(t.db, ws, pending.inbound_event_id, async ({ runId }) => {
      prepared = true;
      const page = mapGenericPayload(
        {
          connectionId,
          ingestRunId: runId,
          config: GenericConfig.parse({}),
          credentials: {},
          // Adapter timestamps must not make an old transport look fresh.
          now: () => new Date(erasedAt.getTime() + 1000).toISOString(),
        },
        payload,
      );
      await redactMember(t.db, ws, {
        memberId: identity.memberId,
        reason: 'Erased while preparing inbound',
        now: erasedAt,
      });
      return {
        page: {
          ...page,
          labels: [{ kind: 'tag', externalId: identity.externalId, key: 'old-label' }],
        },
      };
    });
    expect(prepared).toBe(true);
    expect(effects).toMatchObject({ identityIds: [], activityIds: [] });
    const observations = await run((tx) => tx.select().from(schema.observations));
    expect(observations).toHaveLength(2);
    expect(observations.every((o) => o.value === null && o.redactedAt !== null)).toBe(true);
    expect(
      await run((tx) =>
        tx.select({ attrs: schema.memberProfiles.attrs }).from(schema.memberProfiles),
      ),
    ).toEqual([{ attrs: {} }]);
    expect(await run((tx) => tx.select().from(schema.memberTags))).toEqual([]);
    expect(await run((tx) => tx.select().from(schema.identityKeys))).toEqual([]);
  });

  /*
   * A replay's provider id is `<base>#replay-…`, and erasure reaches a
   * swept family by that base. Intake must reserve `#replay-` for replays,
   * or a caller-supplied `Z#replay-x` could make erasure reach the
   * unrelated delivery `Z`.
   */
  it('refuses a caller-supplied delivery id that claims to be a replay', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const connectionId = await run(async (tx) => {
      const id = await seedConnection(tx, 'generic');
      await tx
        .update(schema.connections)
        .set({ config: { dedupeKey: '/id' } })
        .where(eq(schema.connections.id, id));
      return id;
    });
    await expect(
      run((tx) =>
        pushSourceData(tx, {
          id: connectionId,
          payload: { id: 'Z#replay-x', users: [{ id: 'u1', name: 'Replay person' }] },
        }),
      ),
    ).rejects.toThrow(/#replay-/);
    await expect(
      run((tx) =>
        recordInbound(tx, {
          connectionId,
          providerEventId: 'Z#replay-x',
          raw: Buffer.from('{}'),
          verified: true,
        }),
      ),
    ).rejects.toThrow(/#replay-/);
    // A plain id is still a delivery.
    expect(
      await run((tx) =>
        pushSourceData(tx, {
          id: connectionId,
          payload: { id: 'Z', users: [{ id: 'u1', name: 'Replay person' }] },
        }),
      ),
    ).toMatchObject({ duplicate: false });
  });
});
