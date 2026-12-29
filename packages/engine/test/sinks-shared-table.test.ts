/**
 * Member rows go to the connection's custom `table`. Organisation rows need
 * `organisations_table` when sharing that connection, or they would land in
 * the member table. Only the organisation sink is refused and held until
 * the configuration changes; the member sink can keep delivering.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { type Connector, PieceCredentialError } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspaceWithPersonalData,
  type TestDatabase,
} from '../../db/test/harness.js';
import { HELD_UNTIL_ACTIVE } from '../src/connection-status.js';
import { createConnection, updateConnection } from '../src/connections.js';
import { classifyError } from '../src/errors.js';
import {
  createSink,
  deleteSink,
  deliverSink,
  recoverSinkDeliveries,
  type SinkRuntime,
  sendSinkTest,
  verifySink,
} from '../src/sinks.js';

describe.skipIf(databaseUrl() === null)(
  'a warehouse table a members sink and an organisation sink share',
  () => {
    let t: TestDatabase;
    const connector = createPieceConnector(pieceMapping('snowflake'), {}) as unknown as Connector;
    beforeAll(async () => {
      vi.stubEnv('OCMGR_MASTER_KEYS', `shared:${randomBytes(32).toString('base64')}`);
      t = await freshDatabase();
    });
    afterAll(async () => {
      await t?.close();
      vi.unstubAllEnvs();
    });

    async function fixture(config: Record<string, unknown>) {
      const ws = await seedWorkspaceWithPersonalData(t.system);
      const connect = (extra: Record<string, unknown>) =>
        t.db.tenant(ws, (tx) =>
          createConnection(
            tx,
            {
              kind: 'piece:snowflake',
              config: {
                database: 'COMMUNITY',
                account: 'myorg-account1',
                warehouse: 'WH',
                ...extra,
              },
            },
            connector,
          ),
        );
      const shared = await connect(config);
      const elsewhere = await connect({ table: 'ELSEWHERE' });
      const people = await t.db.tenant(ws, (tx) =>
        createSink(tx, { name: 'People', mapping: 'snowflake', connectionId: shared.id }),
      );
      // An existing organisation sink on the shared connection; createSink
      // refuses this mix.
      const companies = await t.db.tenant(ws, (tx) =>
        createSink(tx, {
          name: 'Companies',
          mapping: 'snowflake-organisations',
          connectionId: elsewhere.id,
        }),
      );
      await t.db.tenant(ws, async (tx) => {
        await tx
          .update(schema.sinks)
          .set({ connectionId: shared.id })
          .where(eq(schema.sinks.id, companies.id));
        await tx
          .update(schema.sinks)
          .set({ enabled: true, verifiedAt: new Date() })
          .where(eq(schema.sinks.id, people.id));
        await tx
          .update(schema.sinks)
          .set({ enabled: true, verifiedAt: new Date() })
          .where(eq(schema.sinks.id, companies.id));
      });
      return { ws, shared, people, companies };
    }

    const invoked = () => {
      const invoke = vi.fn(async () => ({
        ok: true as const,
        result: { status: 200, body: { targetColumns: 'present' } },
        store: {},
      }));
      return {
        invoke,
        runtime: { connectorFor: () => connector, invoke } as unknown as SinkRuntime,
      };
    };

    async function memberUpsert(ws: string, sinkId: string) {
      return t.db.tenant(ws, async (tx) => {
        const [member] = await tx.insert(schema.members).values({}).returning();
        if (!member) throw new Error('no member');
        await tx
          .insert(schema.memberProfiles)
          .values({ memberId: member.id, attrs: { name: 'Ada' } });
        const [row] = await tx
          .insert(schema.sinkDeliveries)
          .values({ sinkId, eventId: randomUUID(), memberId: member.id, action: 'upsert' })
          .returning();
        if (!row) throw new Error('no delivery');
        return { deliveryId: row.id, memberId: member.id };
      });
    }

    async function organisationUpsert(ws: string, sinkId: string) {
      return t.db.tenant(ws, async (tx) => {
        const [org] = await tx
          .insert(schema.organisations)
          .values({
            key: `domain:${randomUUID()}.io`,
            kind: 'email_domain',
            name: 'Acme',
            domain: 'acme.io',
            memberCount: 3,
            activity90d: 10,
          })
          .returning({ id: schema.organisations.id });
        if (!org) throw new Error('no organisation');
        const [row] = await tx
          .insert(schema.sinkDeliveries)
          .values({
            sinkId,
            eventId: randomUUID(),
            subjectKind: 'organisation',
            organisationId: org.id,
            action: 'upsert',
          })
          .returning();
        if (!row) throw new Error('no delivery');
        return { deliveryId: row.id, organisationId: org.id };
      });
    }

    const read = (ws: string, id: string) =>
      t.db.tenant(
        ws,
        async (tx) =>
          (
            await tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, id))
          )[0],
      );

    it('keeps the members sink delivering, and holds the organisation rows until the table is split', async () => {
      const { ws, shared, people, companies } = await fixture({ table: 'COMMUNITY_PEOPLE' });
      const { invoke, runtime } = invoked();

      // The members sink: delivered, with the organisation sink enabled or not.
      const first = await memberUpsert(ws, people.id);
      expect((await deliverSink(t.db, ws, first.deliveryId, runtime)).status).toBe('sent');
      await t.db.tenant(ws, (tx) =>
        tx.update(schema.sinks).set({ enabled: false }).where(eq(schema.sinks.id, companies.id)),
      );
      const second = await memberUpsert(ws, people.id);
      expect((await deliverSink(t.db, ws, second.deliveryId, runtime)).status).toBe('sent');
      expect(invoke).toHaveBeenCalledTimes(2);
      // And it verifies and test-sends: nothing about it is wrong.
      expect(await verifySink(t.db, ws, people.id, runtime)).toMatchObject({
        ok: true,
        message:
          'Snowflake columns and read access verified. Send a test record to check write access.',
      });
      expect(invoke).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ propsValue: expect.objectContaining({ ocmgr_check: true }) }),
        expect.anything(),
        undefined,
      );
      await sendSinkTest(t.db, ws, people.id, second.memberId, runtime);
      expect(invoke).toHaveBeenCalledTimes(4);
      await t.db.tenant(ws, (tx) =>
        tx.update(schema.sinks).set({ enabled: true }).where(eq(schema.sinks.id, companies.id)),
      );

      // The organisation sink: held, no attempt spent, the repair named.
      const { deliveryId: held, organisationId } = await organisationUpsert(ws, companies.id);
      expect((await deliverSink(t.db, ws, held, runtime)).status).toBe('noop');
      expect(invoke).toHaveBeenCalledTimes(4);
      const waiting = await read(ws, held);
      expect(waiting).toMatchObject({ status: 'pending', attempts: 0 });
      expect(waiting?.lastError).toContain('organisations_table');
      expect(waiting?.nextAttemptAt).toEqual(HELD_UNTIL_ACTIVE);
      // Its own verify and test send still refuse, with the repair.
      const refused = await verifySink(t.db, ws, companies.id, runtime).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(PieceCredentialError);
      expect(classifyError(refused).code).toBe('USAGE');
      await expect(sendSinkTest(t.db, ws, companies.id, organisationId, runtime)).rejects.toThrow(
        /organisations_table/,
      );

      // The table split: the hold goes with the change, and once the sink is
      // verified again (any change to a connection asks for that) it is sent.
      await t.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: shared.id,
          config: { organisations_table: 'COMMUNITY_COMPANIES' },
          connectorFor: () => connector,
        }),
      );
      const released = await read(ws, held);
      expect(released).toMatchObject({ status: 'pending', attempts: 0, lastError: null });
      expect(released?.nextAttemptAt).toBeNull();
      expect((await verifySink(t.db, ws, companies.id, runtime)).ok).toBe(true);
      expect((await deliverSink(t.db, ws, held, runtime)).status).toBe('sent');
      expect(invoke).toHaveBeenCalledTimes(6);
    });

    it('refuses a connection update that would put both subjects back in one table', async () => {
      const { ws, shared } = await fixture({
        table: 'COMMUNITY_PEOPLE',
        organisations_table: 'COMMUNITY_COMPANIES',
      });
      const refused = await t.db
        .tenant(ws, (tx) =>
          updateConnection(tx, {
            connectionId: shared.id,
            config: {
              database: 'COMMUNITY',
              account: 'myorg-account1',
              warehouse: 'WH',
              table: 'COMMUNITY_PEOPLE',
            },
            replace: true,
            connectorFor: () => connector,
          }),
        )
        .catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(PieceCredentialError);
      expect(classifyError(refused).code).toBe('USAGE');
      expect((refused as Error).message).toContain('organisations_table');
      // Anything else about the connection still changes.
      const changed = await t.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: shared.id,
          config: { warehouse: 'WH2' },
          connectorFor: () => connector,
        }),
      );
      expect(changed.config).toMatchObject({
        warehouse: 'WH2',
        organisations_table: 'COMMUNITY_COMPANIES',
      });
    });
    it('lets the organisation rows go once no members sink shares the connection', async () => {
      const { ws, people, companies } = await fixture({ table: 'COMMUNITY_PEOPLE' });
      const { invoke, runtime } = invoked();
      const { deliveryId } = await organisationUpsert(ws, companies.id);
      expect((await deliverSink(t.db, ws, deliveryId, runtime)).status).toBe('noop');
      expect((await read(ws, deliveryId))?.nextAttemptAt).toEqual(HELD_UNTIL_ACTIVE);
      // The members sink archived: the organisation sink has the table to itself.
      await t.db.tenant(ws, (tx) => deleteSink(tx, people.id));
      await t.db.tenant(ws, (tx) => recoverSinkDeliveries(tx));
      expect(await read(ws, deliveryId)).toMatchObject({ lastError: null, nextAttemptAt: null });
      expect((await deliverSink(t.db, ws, deliveryId, runtime)).status).toBe('sent');
      expect(invoke).toHaveBeenCalledTimes(1);
    });
  },
);
