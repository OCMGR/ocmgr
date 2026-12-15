/**
 * Every mapping's redact or dissolve, refused by its vendor. A refusal that a
 * credential or permission change could fix stays owed; "no such record" means
 * the erasure is already satisfied and stays final (ADR 0016).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createWorker, type JobDefinition } from '@ocmgr/jobs';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { connectionActivated } from '../src/connection-activation.js';
import { createConnection } from '../src/connections.js';
import { recordMemberRedacted } from '../src/events-hooks.js';
import {
  SINK_ERASURE_CLOSED_ERROR,
  SINK_RECONNECT_ERROR,
  SINK_REFUSED_ERASURE_CREDENTIALS_ERROR,
} from '../src/sinks/shared.js';
import {
  closeHeldSinkErasure,
  createSink,
  deliverSink,
  listSinkDeliveries,
  recoverSinkDeliveries,
  type SinkRuntime,
  sinkCounts,
  sweepSinkEvents,
  verifySink,
} from '../src/sinks.js';
import { sinkJobs } from '../src/sinks-jobs.js';
import { withProperties } from './hubspot-properties.js';

const SPREADSHEET = 'a'.repeat(44);
const VENDORS = {
  hubspot: {
    kind: 'piece:hubspot',
    credentials: { access_token: 'test-token' },
    config: {},
  },
  salesforce: {
    kind: 'piece:salesforce',
    credentials: { access_token: 'test-token', instance_url: 'https://acme.my.salesforce.com' },
    config: {},
  },
  postgres: {
    kind: 'piece:postgres',
    credentials: { user: 'ocmgr', password: 'test-password' },
    config: { database: 'community', host: 'warehouse.example', port: '5432' },
  },
  s3: {
    kind: 'piece:s3',
    credentials: { accessKeyId: 'test-key', secretAccessKey: 'test-secret' },
    config: { bucket: 'erasure-test', region: 'eu-west-1' },
  },
  sheets: {
    kind: 'piece:google-sheets',
    credentials: { access_token: 'test-token' },
    config: { spreadsheet_id: SPREADSHEET },
  },
  snowflake: {
    kind: 'piece:snowflake',
    credentials: { programmaticAccessToken: 'test-pat' },
    config: { database: 'COMMUNITY', account: 'myorg-account1', warehouse: 'WH' },
  },
} as const;
type Vendor = keyof typeof VENDORS;

const MAPPINGS: { mapping: string; vendor: Vendor; subject: 'member' | 'organisation' }[] = [
  { mapping: 'hubspot', vendor: 'hubspot', subject: 'member' },
  { mapping: 'hubspot-companies', vendor: 'hubspot', subject: 'organisation' },
  { mapping: 'salesforce', vendor: 'salesforce', subject: 'member' },
  { mapping: 'salesforce-accounts', vendor: 'salesforce', subject: 'organisation' },
  { mapping: 'postgres', vendor: 'postgres', subject: 'member' },
  { mapping: 'postgres-organisations', vendor: 'postgres', subject: 'organisation' },
  { mapping: 's3', vendor: 's3', subject: 'member' },
  { mapping: 's3-organisations', vendor: 's3', subject: 'organisation' },
  { mapping: 'google-sheets', vendor: 'sheets', subject: 'member' },
  { mapping: 'google-sheets-organisations', vendor: 'sheets', subject: 'organisation' },
  { mapping: 'snowflake', vendor: 'snowflake', subject: 'member' },
  { mapping: 'snowflake-organisations', vendor: 'snowflake', subject: 'organisation' },
];

describe.skipIf(databaseUrl() === null)('a vendor refusal of an owed erasure', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `refusal:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function fixture(mapping: string, vendor: Vendor, subject: 'member' | 'organisation') {
    const ws = await seedWorkspace(t.system);
    const { kind, credentials, config } = VENDORS[vendor];
    const connector = createPieceConnector(pieceMapping(kind), {}) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind,
          config: { connector: kind, ...config },
          credentials,
        },
        connector,
      ),
    );
    const row = await t.db.tenant(ws, async (tx) => {
      const sink = await createSink(tx, { name: 'Refused', mapping, connectionId: connection.id });
      await tx
        .update(schema.sinks)
        .set({ enabled: true, verifiedAt: new Date() })
        .where(eq(schema.sinks.id, sink.id));
      if (subject === 'member') {
        const [member] = await tx.insert(schema.members).values({}).returning();
        const [delivery] = await tx
          .insert(schema.sinkDeliveries)
          .values({
            sinkId: sink.id,
            eventId: randomUUID(),
            memberId: member?.id,
            action: 'redact',
          })
          .returning();
        return delivery;
      }
      const [organisation] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:acme.test',
          kind: 'email_domain',
          name: 'Acme',
          domain: 'acme.test',
        })
        .returning();
      const [delivery] = await tx
        .insert(schema.sinkDeliveries)
        .values({
          sinkId: sink.id,
          eventId: randomUUID(),
          subjectKind: 'organisation',
          organisationId: organisation?.id,
          action: 'dissolve',
        })
        .returning();
      return delivery;
    });
    if (!row) throw new Error('Missing delivery');
    const read = async () => {
      const [current] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, row.id)),
      );
      if (!current) throw new Error('Missing delivery');
      return current;
    };
    const deliver = (outcome: unknown) =>
      deliverSink(t.db, ws, row.id, {
        connectorFor: () => connector,
        invoke: (async (_mapping: unknown, invocation: unknown) =>
          typeof outcome === 'function' ? outcome(invocation) : outcome) as never,
      });
    return { ws, connection, row, read, deliver };
  }
  const http = (status: number, vendorCodes?: string[]) => ({
    ok: false as const,
    error: 'http' as const,
    httpStatus: status,
    ...(vendorCodes ? { vendorCodes } : {}),
  });

  describe.each(MAPPINGS)('$mapping', ({ mapping, vendor, subject }) => {
    it.each([401, 403])('holds it on a %s, with no attempt spent', async (status) => {
      const f = await fixture(mapping, vendor, subject);
      // Salesforce refreshes on a 401; a token that cannot refresh waits for a
      // reconnect through the existing hold, which also spends no attempt.
      const reconnect = vendor === 'salesforce' && status === 401;
      expect(await f.deliver(http(status))).toMatchObject(
        reconnect ? { status: 'noop' } : { status: 'retry_after', seconds: 3600 },
      );
      expect(await f.read()).toMatchObject({
        status: 'pending',
        attempts: 0,
        leasedUntil: null,
        lastError: reconnect ? SINK_RECONNECT_ERROR : SINK_REFUSED_ERASURE_CREDENTIALS_ERROR,
      });
      expect((await t.db.tenant(f.ws, (tx) => sinkCounts(tx))).heldForReconnect).toMatchObject({
        total: 1,
        erasures: 1,
      });
    });

    // A Google 404 cannot tell a deleted spreadsheet from one the grant cannot
    // reach, and a Snowflake 404 is no record of ours: both stay owed.
    // S3 writes to a missing bucket fail for every key, including the tombstone.
    const heldOn404 = vendor === 'sheets' || vendor === 'snowflake' || vendor === 's3';
    it(`${heldOn404 ? 'holds' : 'ends'} it on a 404`, async () => {
      const f = await fixture(mapping, vendor, subject);
      const outcome = await f.deliver(http(404));
      if (heldOn404) {
        expect(outcome).toMatchObject({ status: 'retry_after' });
        expect(await f.read()).toMatchObject({ status: 'pending', attempts: 0 });
      } else if (vendor === 'salesforce') {
        // The describe that follows the 404 could not find the key field either.
        expect(outcome).toMatchObject({ status: 'retry_after', seconds: 3600 });
        expect(await f.read()).toMatchObject({ status: 'pending', attempts: 0 });
      } else {
        expect(outcome).toMatchObject({ status: 'skipped' });
        expect(await f.read()).toMatchObject({ status: 'skipped', attempts: 1 });
      }
    });
  });

  const answers = (fields: unknown[]) => (invocation: { propsValue: { url: { url: string } } }) =>
    invocation.propsValue.url.url.endsWith('/describe')
      ? { ok: true as const, result: { status: 200, body: { fields } }, store: {} }
      : http(404);

  describe('a Salesforce redaction that answers 404', () => {
    it('ends when the key field still works: there is no such Contact', async () => {
      const f = await fixture('salesforce', 'salesforce', 'member');
      const outcome = await f.deliver(
        answers([{ name: 'OCMGR_Member_Id__c', externalId: true, unique: true, type: 'string' }]),
      );
      expect(outcome).toMatchObject({ status: 'skipped' });
      expect(await f.read()).toMatchObject({ status: 'skipped', attempts: 1 });
    });

    it('is held when the key field is deleted or hidden: the personal data is still there', async () => {
      const f = await fixture('salesforce', 'salesforce', 'member');
      const outcome = await f.deliver(answers([{ name: 'LastName', type: 'string' }]));
      expect(outcome).toMatchObject({ status: 'retry_after', seconds: 3600 });
      const held = await f.read();
      expect(held).toMatchObject({ status: 'pending', attempts: 0, leasedUntil: null });
      expect(held.lastError).toMatch(/^The vendor refused this erasure; .*key field/);
    });
  });

  describe('a Salesforce dissolution whose lookup answers 404', () => {
    it('is sent when the key field still works: the record has gone', async () => {
      const f = await fixture('salesforce-accounts', 'salesforce', 'organisation');
      const outcome = await f.deliver(
        answers([
          { name: 'OCMGR_Organisation_Id__c', externalId: true, unique: true, type: 'string' },
        ]),
      );
      expect(outcome).toMatchObject({ status: 'sent' });
      expect(await f.read()).toMatchObject({ status: 'sent', lastError: null });
    });

    it('is held when the key field has gone: the Account still has its headcount', async () => {
      const f = await fixture('salesforce-accounts', 'salesforce', 'organisation');
      const outcome = await f.deliver(answers([{ name: 'Name', type: 'string' }]));
      expect(outcome).toMatchObject({ status: 'retry_after', seconds: 3600 });
      const held = await f.read();
      expect(held).toMatchObject({ status: 'pending', attempts: 0, leasedUntil: null });
      expect(held.lastError).toMatch(/^The vendor refused this erasure; .*key field/);
    });
  });

  it.each(['INSUFFICIENT_ACCESS_OR_READONLY', 'INVALID_FIELD_FOR_INSERT_UPDATE'])(
    'holds a Salesforce 400 carrying %s, and not one that does not',
    async (code) => {
      const f = await fixture('salesforce', 'salesforce', 'member');
      await expect(f.deliver(http(400, [code]))).resolves.toMatchObject({ status: 'retry_after' });
      expect((await f.read()).lastError).toBe(SINK_REFUSED_ERASURE_CREDENTIALS_ERROR);
      const other = await fixture('salesforce', 'salesforce', 'member');
      await expect(other.deliver(http(400, ['REQUIRED_FIELD_MISSING']))).resolves.toMatchObject({
        status: 'skipped',
      });
    },
  );

  it('leaves a HubSpot batch rejection final', async () => {
    const f = await fixture('hubspot', 'hubspot', 'member');
    await expect(
      f.deliver({
        ok: true,
        result: { status: 207, body: { numErrors: 1, errors: [{ category: 'VALIDATION_ERROR' }] } },
        store: {},
      }),
    ).resolves.toMatchObject({ status: 'skipped' });
    expect(await f.read()).toMatchObject({ status: 'skipped' });
  });

  it.each([
    ['google-sheets', 'member'],
    ['google-sheets-organisations', 'organisation'],
  ] as const)(
    'holds %s cleanup when the tab or range has disappeared during lookup',
    async (mapping, subject) => {
      const f = await fixture(mapping, 'sheets', subject);
      await expect(f.deliver(http(400))).resolves.toMatchObject({
        status: 'retry_after',
        seconds: 3600,
      });
      expect(await f.read()).toMatchObject({ status: 'pending', attempts: 0 });
    },
  );

  it('spends attempts on a warehouse failure with no status, which a person can requeue', async () => {
    for (const [mapping, vendor] of [
      ['postgres', 'postgres'],
      ['s3', 's3'],
    ] as const) {
      const f = await fixture(mapping, vendor, 'member');
      await expect(f.deliver({ ok: false, error: 'failed' })).resolves.toMatchObject({
        status: 'retry_after',
      });
      expect(await f.read()).toMatchObject({ status: 'pending', attempts: 1 });
    }
  });

  it('says a failed verify could not create the key only where the mapping can', async () => {
    const message = async (mapping: string, vendor: Vendor) => {
      const ws = await seedWorkspace(t.system);
      const { kind, credentials, config } = VENDORS[vendor];
      const connector = createPieceConnector(pieceMapping(kind), {}) as unknown as Connector;
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(
          tx,
          { kind, config: { connector: kind, ...config }, credentials },
          connector,
        ),
      );
      const sink = await t.db.tenant(ws, (tx) =>
        createSink(tx, { name: 'Check', mapping, connectionId: connection.id }),
      );
      return (
        await verifySink(t.db, ws, sink.id, {
          connectorFor: () => connector,
          invoke: (async () => http(403)) as never,
        })
      ).message;
    };
    expect(await message('snowflake', 'snowflake')).toMatch(/could not be checked/);
    expect(await message('hubspot', 'hubspot')).toMatch(/could not be created/);
  });

  describe('closing a held erasure', () => {
    const actor = { type: 'user' as const, id: 'owner' };
    const close = (ws: string, id: string, options: { confirm: boolean; reason?: string }) =>
      t.db.tenant(ws, (tx) => closeHeldSinkErasure(tx, id, { actor, ...options }));
    const audits = (ws: string) =>
      t.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'sink.erasure_closed')),
      );
    const counts = (ws: string) => t.db.tenant(ws, (tx) => sinkCounts(tx));

    it.each([
      ['snowflake', 'snowflake', 'member', 'Snowflake'],
      ['hubspot', 'hubspot', 'member', 'HubSpot'],
      ['salesforce-accounts', 'salesforce', 'organisation', 'Salesforce'],
      ['google-sheets', 'sheets', 'member', 'Google Sheets'],
    ] as const)(
      'previews, then closes a %s refusal and records it',
      async (mapping, vendor, subject, name) => {
        const f = await fixture(mapping, vendor, subject);
        await f.deliver(http(403));
        const held = await f.read();
        const preview = await close(f.ws, f.row.id, { confirm: false });
        expect(preview.status).toBe('preview');
        expect(preview.warning).toContain('does not erase anything');
        expect(preview.warning).toContain(name);
        expect(await f.read()).toEqual(held);
        expect(await audits(f.ws)).toEqual([]);
        await expect(close(f.ws, f.row.id, { confirm: true })).rejects.toThrow(/reason/);

        const closed = await close(f.ws, f.row.id, { confirm: true, reason: 'TICKET-1' });
        expect(closed.status).toBe('closed');
        expect(closed.warning).toContain('removed there by hand');
        expect(await f.read()).toMatchObject({
          status: 'skipped',
          lastError: SINK_ERASURE_CLOSED_ERROR,
          nextAttemptAt: null,
        });
        const [audit] = await audits(f.ws);
        expect(audit).toMatchObject({
          actorType: 'user',
          actorId: 'owner',
          subjects: { sinkId: f.row.sinkId, deliveryId: f.row.id },
          after: { action: f.row.action, reason: 'TICKET-1' },
        });
        expect(await counts(f.ws)).toMatchObject({
          pending: 0,
          heldForReconnect: { total: 0, erasures: 0 },
        });
        // Repeating it changes nothing, and the sweep does not bring it back.
        expect(await close(f.ws, f.row.id, { confirm: true, reason: 'other' })).toMatchObject({
          status: 'already_closed',
        });
        expect(await audits(f.ws)).toHaveLength(1);
        await t.db.tenant(f.ws, (tx) => recoverSinkDeliveries(tx));
        expect((await f.read()).status).toBe('skipped');
      },
    );

    it('refuses anything but a held refusal, and leaves it as it was', async () => {
      const f = await fixture('hubspot', 'hubspot', 'member');
      const expectRefused = async () => {
        const before = await f.read();
        await expect(close(f.ws, f.row.id, { confirm: true, reason: 'x' })).rejects.toThrow(
          /cannot be closed/,
        );
        expect(await f.read()).toEqual(before);
      };
      await expectRefused(); // Ordinary pending, never attempted.
      const set = (values: Partial<typeof schema.sinkDeliveries.$inferInsert>) =>
        t.db.tenant(f.ws, (tx) =>
          tx
            .update(schema.sinkDeliveries)
            .set(values)
            .where(eq(schema.sinkDeliveries.id, f.row.id)),
        );
      await set({ lastError: 'Snowflake transport failed: {"httpStatus":503}' });
      await expectRefused(); // A transient retry.
      await set({ status: 'failed', lastError: 'gave up after six attempts' });
      await expectRefused(); // `sink retry` is its way back.
      await set({ status: 'skipped', lastError: '404: record or property not found' });
      await expectRefused();
      await set({
        status: 'pending',
        action: 'upsert',
        lastError: SINK_REFUSED_ERASURE_CREDENTIALS_ERROR,
      });
      await expectRefused();
      await set({
        action: 'redact',
        attempts: 1,
        leasedUntil: new Date(Date.now() + 60_000),
      });
      await expect(close(f.ws, f.row.id, { confirm: true, reason: 'x' })).rejects.toThrow(
        /being attempted/,
      );
      await expect(
        t.db.tenant(f.ws, (tx) =>
          closeHeldSinkErasure(tx, randomUUID(), { actor, confirm: false }),
        ),
      ).rejects.toThrow(/no sink delivery/);
    });

    it('closes an erasure a dead grant holds, and what was behind it then goes', async () => {
      const f = await fixture('hubspot', 'hubspot', 'member');
      const memberId = f.row.memberId as string;
      const runtime = (outcome: unknown) => ({
        connectorFor: () => createPieceConnector(pieceMapping('hubspot'), {}) as never,
        invoke: (async () => outcome) as never,
      });
      await t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.connections)
          .set({ status: 'needs_reauth' })
          .where(eq(schema.connections.id, f.connection.id)),
      );
      // Sent to `deliverSink` as the job does: no attempt spent, parked at the sentinel.
      await expect(f.deliver({ ok: true, result: { status: 200 }, store: {} })).resolves.toEqual({
        status: 'noop',
        reason: 'waiting for the connection to be reconnected',
      });
      const held = await f.read();
      expect(held).toMatchObject({
        status: 'pending',
        attempts: 0,
        lastError: SINK_RECONNECT_ERROR,
      });
      expect(held.nextAttemptAt?.getUTCFullYear()).toBe(9999);
      const [later] = await t.db.tenant(f.ws, (tx) =>
        tx
          .insert(schema.sinkDeliveries)
          .values({ sinkId: f.row.sinkId, eventId: randomUUID(), memberId, action: 'redact' })
          .returning(),
      );
      if (!later) throw new Error('Missing delivery');
      const list = () => t.db.tenant(f.ws, (tx) => listSinkDeliveries(tx, { heldErasures: true }));
      expect((await list()).deliveries.map((row) => row.id)).toEqual([f.row.id]);

      const preview = await close(f.ws, f.row.id, { confirm: false });
      expect(preview.status).toBe('preview');
      expect(preview.warning).toContain('may remain in HubSpot');
      await expect(close(f.ws, f.row.id, { confirm: true })).rejects.toThrow(/reason/);
      const closed = await close(f.ws, f.row.id, { confirm: true, reason: 'TICKET-3' });
      expect(closed.status).toBe('closed');
      expect(closed.warning).toContain('removed there by hand');
      expect(await f.read()).toMatchObject({
        status: 'skipped',
        lastError: SINK_ERASURE_CLOSED_ERROR,
        nextAttemptAt: null,
      });
      expect(await audits(f.ws)).toHaveLength(1);
      expect((await list()).total).toBe(0);

      // A reconnect releases what is held, and neither brings the closed row back
      // nor finds the later one waiting behind it.
      await t.db.tenant(f.ws, async (tx) => {
        await tx
          .update(schema.connections)
          .set({ status: 'active' })
          .where(eq(schema.connections.id, f.connection.id));
        await connectionActivated(tx, f.connection.id);
        await recoverSinkDeliveries(tx);
      });
      expect((await f.read()).status).toBe('skipped');
      await expect(
        deliverSink(
          t.db,
          f.ws,
          later.id,
          runtime({
            ok: true,
            result: { status: 200, body: { results: [{ id: '4207' }] } },
            store: {},
          }),
        ),
      ).resolves.toMatchObject({ status: 'sent' });
    });

    it('will not close a reconnect hold a worker is attempting', async () => {
      const f = await fixture('hubspot', 'hubspot', 'member');
      await t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.sinkDeliveries)
          .set({ lastError: SINK_RECONNECT_ERROR, leasedUntil: new Date(Date.now() + 60_000) })
          .where(eq(schema.sinkDeliveries.id, f.row.id)),
      );
      await expect(close(f.ws, f.row.id, { confirm: true, reason: 'x' })).rejects.toThrow(
        /being attempted/,
      );
      expect((await f.read()).status).toBe('pending');
    });

    it('lists only held refusals, and a closed row does not block a fresh erasure', async () => {
      const f = await fixture('hubspot', 'hubspot', 'member');
      await f.deliver(http(403));
      const held = () => t.db.tenant(f.ws, (tx) => listSinkDeliveries(tx, { heldErasures: true }));
      expect((await held()).deliveries.map((row) => row.id)).toEqual([f.row.id]);
      await close(f.ws, f.row.id, { confirm: true, reason: 'TICKET-2' });
      expect((await held()).total).toBe(0);
      const memberId = f.row.memberId as string;
      await t.db.tenant(f.ws, async (tx) => {
        await tx.insert(schema.sinkDeliveries).values({
          sinkId: f.row.sinkId,
          eventId: randomUUID(),
          memberId,
          action: 'upsert',
          status: 'sent',
          farId: '4207',
        });
        await recordMemberRedacted(tx, memberId, []);
        await sweepSinkEvents(tx);
      });
      const fresh = await t.db.tenant(f.ws, (tx) =>
        listSinkDeliveries(tx, { memberId, status: 'pending' }),
      );
      expect(fresh.deliveries.map((row) => row.action)).toEqual(['redact']);
      expect(fresh.deliveries[0]?.id).not.toBe(f.row.id);
    });
  });

  it('a reconnect releases a held refusal at once', async () => {
    const f = await fixture('hubspot', 'hubspot', 'member');
    await f.deliver(http(401));
    expect((await f.read()).nextAttemptAt).not.toBeNull();
    await t.db.tenant(f.ws, (tx) => connectionActivated(tx, f.connection.id));
    expect(await f.read()).toMatchObject({ nextAttemptAt: null, lastError: null });
  });

  /*
   * A `short` queue keeps one waiting job per singleton key. A job left waiting
   * out the hold's hour would swallow the re-queue after the release, whatever the
   * row says, so this has to run through a real worker to mean anything.
   */
  it.each(['reconnect', 'verify'] as const)(
    'through a real worker, a %s releases a held refusal without waiting out the hour',
    async (release) => {
      const f = await fixture('hubspot', 'hubspot', 'member');
      const connector = createPieceConnector(pieceMapping('hubspot'), {}) as unknown as Connector;
      let outcome: unknown = http(403);
      const runtime = {
        connectorFor: () => connector,
        invoke: (async () => outcome) as never,
      } as SinkRuntime;
      const jobs = sinkJobs(runtime);
      await t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.sinkDeliveries)
          // The recovery sweep leaves anything younger than half a minute alone.
          .set({ createdAt: new Date(Date.now() - 120_000) })
          .where(eq(schema.sinkDeliveries.id, f.row.id)),
      );
      const queued = async () =>
        (
          await t.pool.query(
            `select state from pgboss.job where name = 'sync.deliver' and singleton_key = $1`,
            [f.row.id],
          )
        ).rows.map((row: { state: string }) => row.state);
      const worker = createWorker({
        db: t.db,
        connectionString: t.url,
        jobs: [jobs.deliver, jobs.retry] as unknown as JobDefinition<never>[],
        pollingIntervalSeconds: 1,
      });
      try {
        await worker.start();
        await worker.enqueue(jobs.deliver, {
          workspaceId: f.ws,
          deliveryId: f.row.id,
          sinkId: f.row.sinkId,
          memberId: f.row.memberId as string,
        });
        await vi.waitFor(async () => expect(await queued()).toEqual(['completed']), {
          timeout: 30_000,
          interval: 200,
        });
        expect(await f.read()).toMatchObject({
          status: 'pending',
          attempts: 0,
          lastError: SINK_REFUSED_ERASURE_CREDENTIALS_ERROR,
        });

        if (release === 'reconnect') {
          outcome = {
            ok: true,
            result: { status: 200, body: { results: [{ id: '4207' }] } },
            store: {},
          };
          await t.db.tenant(f.ws, (tx) => connectionActivated(tx, f.connection.id));
        } else {
          outcome = {
            ok: true,
            store: {},
            result: {
              status: 200,
              body: withProperties('hubspot', {
                name: 'ocmgr_member_id',
                type: 'string',
                hasUniqueValue: true,
              }),
            },
          };
          await expect(verifySink(t.db, f.ws, f.row.sinkId, runtime)).resolves.toMatchObject({
            ok: true,
          });
          outcome = {
            ok: true,
            result: { status: 200, body: { results: [{ id: '4207' }] } },
            store: {},
          };
        }
        expect(await f.read()).toMatchObject({ nextAttemptAt: null, lastError: null });

        await worker.enqueue(jobs.retry, { workspaceId: f.ws });
        await vi.waitFor(async () => expect((await f.read()).status).toBe('sent'), {
          timeout: 30_000,
          interval: 200,
        });
      } finally {
        await worker.stop();
      }
    },
    90_000,
  );
});
