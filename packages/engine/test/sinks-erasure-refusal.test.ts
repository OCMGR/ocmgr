/**
 * Every mapping's redact or dissolve, refused by its vendor. A refusal
 * stays owed. Only an established "no such record" means
 * the erasure is already satisfied and stays final (ADR 0016).
 */
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createWorker, type JobDefinition } from '@ocmgr/jobs';
import {
  createPieceConnector,
  pieceMapping,
  sheetHeader,
  sinkMappingById,
  UnknownSinkMappingError,
} from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { amplitudeConnector } from '../../connectors/registry/src/amplitude.js';
import {
  mixpanelConnector,
  posthogAnalyticsConnector,
  segmentConnector,
} from '../../connectors/registry/src/analytics.js';
import { bigqueryConnector } from '../../connectors/registry/src/bigquery.js';
import {
  databaseUrl,
  freshDatabase,
  seedIdentity,
  seedWorkspace,
  seedWorkspaceWithPersonalData,
  type TestDatabase,
} from '../../db/test/harness.js';
import { fakeSheets, SPREADSHEET } from '../../pieces/host/test/sheets-fake.js';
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
const NATIVE = {
  amplitude: {
    connector: amplitudeConnector,
    kind: 'amplitude',
    config: { connector: 'amplitude' },
    credentials: { apiKey: 'test-api-key', secretKey: 'test-secret-key' },
  },
  segment: {
    connector: segmentConnector,
    kind: 'segment',
    config: { connector: 'segment' },
    credentials: { writeKey: 'test-write-key', publicApiToken: 'test-public-token' },
  },
  mixpanel: {
    connector: mixpanelConnector,
    kind: 'mixpanel',
    config: { connector: 'mixpanel' },
    credentials: { projectToken: 'test-project', gdprToken: 'test-gdpr' },
  },
  posthog: {
    connector: posthogAnalyticsConnector,
    kind: 'posthog-analytics',
    config: { connector: 'posthog-analytics', projectId: '123' },
    credentials: { projectApiKey: 'test-project', personalApiKey: 'test-personal' },
  },
  bigquery: {
    connector: bigqueryConnector,
    kind: 'bigquery',
    config: { projectId: 'test-project', dataset: 'community', location: 'EU' },
    get credentials() {
      return {
        serviceAccountJson: JSON.stringify({
          type: 'service_account',
          client_email: 'warehouse@example.com',
          private_key: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
            type: 'pkcs8',
            format: 'pem',
          }),
        }),
      };
    },
  },
};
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

  async function fixture(
    mapping: string,
    vendor: Vendor | keyof typeof NATIVE,
    subject: 'member' | 'organisation',
  ) {
    const ws =
      subject === 'organisation'
        ? await seedWorkspaceWithPersonalData(t.system)
        : await seedWorkspace(t.system);
    const spec = { ...VENDORS, ...NATIVE }[vendor];
    const { kind, credentials, config } = spec;
    const connector = ('connector' in spec
      ? spec.connector
      : createPieceConnector(pieceMapping(kind), {})) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind,
          config: 'connector' in spec ? config : { connector: kind, ...config },
          credentials,
        },
        connector,
      ),
    );
    const row = await t.db.tenant(ws, async (tx) => {
      const sink = await createSink(tx, {
        name: 'Refused',
        mapping,
        connectionId: connection.id,
        ...(sinkMappingById(mapping).sink.kind === 'analytics'
          ? { config: { user_key: 'member_id' } }
          : {}),
      });
      await tx
        .update(schema.sinks)
        .set({ enabled: true, verifiedAt: new Date() })
        .where(eq(schema.sinks.id, sink.id));
      if (subject === 'member') {
        const [member] = await tx.insert(schema.members).values({}).returning();
        if (sink.kind === 'analytics' && member)
          await tx.insert(schema.sinkDeliveries).values({
            sinkId: sink.id,
            eventId: randomUUID(),
            memberId: member.id,
            action: 'upsert',
            status: 'sent',
            attempts: 1,
            farId: member.id,
          });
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
          memberCount: 3,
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
    const upsert = async (same = false) =>
      t.db.tenant(ws, async (tx) => {
        const values = { sinkId: row.sinkId, eventId: randomUUID(), action: 'upsert' };
        if (subject === 'organisation' && sinkMappingById(mapping).subject === 'organisation') {
          const organisationId = same ? row.organisationId : randomUUID();
          if (!same)
            await tx.insert(schema.organisations).values({
              id: organisationId as string,
              key: 'domain:other.test',
              kind: 'email_domain',
              name: 'Other',
              domain: 'other.test',
              memberCount: 3,
            });
          const [other] = await tx
            .insert(schema.sinkDeliveries)
            .values({ ...values, subjectKind: 'organisation', organisationId })
            .returning();
          if (!other) throw new Error('missing organisation delivery');
          return other.id;
        }
        const { memberId } = await seedIdentity(tx, connection.id);
        await tx.insert(schema.memberProfiles).values({ memberId, attrs: { name: 'Other' } });
        const [other] = await tx
          .insert(schema.sinkDeliveries)
          .values({ ...values, memberId })
          .returning();
        if (!other) throw new Error('missing member delivery');
        return other.id;
      });
    return { ws, connection, row, read, deliver, upsert, connector };
  }
  const http = (status: number, vendorCodes?: string[]) => ({
    ok: false as const,
    error: 'http' as const,
    httpStatus: status,
    ...(vendorCodes ? { vendorCodes } : {}),
  });
  const hubspotCheck = (mapping: string) => ({
    ok: true,
    store: {},
    result: {
      status: 200,
      body: withProperties(mapping, {
        name: sinkMappingById(mapping).sink.key_property,
        type: 'string',
        hasUniqueValue: true,
      }),
    },
  });
  const verifyHubspot = (f: Awaited<ReturnType<typeof fixture>>, mapping = 'hubspot') =>
    verifySink(t.db, f.ws, f.row.sinkId, {
      connectorFor: () => f.connector,
      invoke: (async () => hubspotCheck(mapping)) as never,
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

    // None of these calls proves absence. Salesforce also fails its describe.
    it.each([404, 410])('holds an unproven %s', async (status) => {
      const f = await fixture(mapping, vendor, subject);
      expect(await f.deliver(http(status))).toMatchObject({
        status: 'retry_after',
        sweepWakes: true,
        ...(vendor === 'salesforce' && status === 404 ? { seconds: 3600 } : {}),
      });
      expect(await f.read()).toMatchObject({ status: 'pending', attempts: 0 });
    });
  });

  const nativeMappings = (Object.keys(NATIVE) as (keyof typeof NATIVE)[]).flatMap((vendor) => [
    { vendor, mapping: vendor, subject: 'member' as const },
    {
      vendor,
      mapping: vendor === 'bigquery' ? 'bigquery-organisations' : vendor,
      subject: 'organisation' as const,
    },
  ]);
  const ok = {
    ok: true,
    store: {},
    result: { status: 200, body: { results: [{ id: '123' }], FirstName: null, id: '123' } },
  };
  const privateText = 'private@example.org';
  describe.each([...MAPPINGS, ...nativeMappings])(
    '$mapping $subject',
    ({ mapping, vendor, subject }) => {
      it.each([400, 422])(
        'holds %s without blocking another subject and lets the owner close it',
        async (status) => {
          const f = await fixture(mapping, vendor, subject);
          const body = { message: privateText, error: { message: privateText }, id: f.row.id };
          const refusal: SinkRuntime = {
            connectorFor: () => f.connector,
            invoke: (async () =>
              vendor === 'sheets'
                ? http(status)
                : { ok: true, store: {}, result: { status, body } }) as never,
            analyticsFetch: async () => Response.json(body, { status }),
            bigqueryFetch: async (url) =>
              String(url).includes('oauth2')
                ? Response.json({ access_token: 'test', token_type: 'Bearer', expires_in: 3600 })
                : Response.json(body, { status }),
          };
          const asked = Date.now();
          const result = await deliverSink(t.db, f.ws, f.row.id, refusal);
          expect(result).toMatchObject({ status: 'retry_after', sweepWakes: true });
          const held = await f.read();
          expect(held).toMatchObject({
            attempts: 0,
            leasedUntil: null,
            status: 'pending',
            lastError: expect.stringMatching(/^The vendor refused this erasure/),
          });
          expect(held.lastError).toContain(String(status));
          expect(held.lastError).not.toContain(privateText);
          expect(held.lastError).not.toContain(f.row.id);
          const wait = (result.status === 'retry_after' ? result.seconds : 0) * 1000;
          expect(held.nextAttemptAt?.getTime()).toBeGreaterThanOrEqual(asked + wait);
          expect(held.nextAttemptAt?.getTime()).toBeLessThanOrEqual(Date.now() + wait);
          const list = () =>
            t.db.tenant(f.ws, (tx) => listSinkDeliveries(tx, { heldErasures: true }));
          expect((await list()).deliveries.map((d) => d.id)).toEqual([f.row.id]);
          expect((await t.db.tenant(f.ws, (tx) => sinkCounts(tx))).heldForReconnect).toMatchObject({
            total: 1,
            erasures: 1,
          });
          const other = await f.upsert();
          const success: SinkRuntime = {
            connectorFor: () => f.connector,
            invoke: (vendor === 'sheets'
              ? fakeSheets({
                  [subject === 'member' ? 'ocmgr_members' : 'ocmgr_organisations']: [
                    sheetHeader(sinkMappingById(mapping)),
                  ],
                }).runtime.invoke
              : async () => ok) as never,
            analyticsFetch: async () => Response.json({ status: 1 }),
            bigqueryFetch: async (url) =>
              Response.json(
                String(url).includes('oauth2')
                  ? { access_token: 'test', token_type: 'Bearer', expires_in: 3600 }
                  : { status: { state: 'DONE' } },
              ),
          };
          expect(await deliverSink(t.db, f.ws, other, success)).toMatchObject({ status: 'sent' });
          await t.db.tenant(f.ws, (tx) =>
            closeHeldSinkErasure(tx, f.row.id, {
              actor: { type: 'user', id: 'owner' },
              confirm: true,
              reason: 'TICKET-4',
            }),
          );
          expect(await f.read()).toMatchObject({
            status: 'skipped',
            lastError: SINK_ERASURE_CLOSED_ERROR,
          });
          expect((await list()).total).toBe(0);
        },
      );
    },
  );

  it.each(['amplitude', 'segment', 'mixpanel', 'posthog', 'bigquery'] as const)(
    'a %s credential refusal holds only cleanup',
    async (vendor) => {
      const f = await fixture(vendor, vendor, 'member');
      const reject = async () => Response.json({ message: privateText }, { status: 401 });
      expect(
        await deliverSink(t.db, f.ws, f.row.id, {
          connectorFor: () => f.connector,
          analyticsFetch: reject,
          bigqueryFetch: reject,
        }),
      ).toMatchObject({ status: 'retry_after', seconds: 3600, sweepWakes: true });
      expect(await f.read()).toMatchObject({
        attempts: 0,
        lastError: SINK_REFUSED_ERASURE_CREDENTIALS_ERROR,
      });
      const [sink] = await t.db.tenant(f.ws, (tx) =>
        tx.select().from(schema.sinks).where(eq(schema.sinks.id, f.row.sinkId)),
      );
      expect(sink?.verifiedAt).toBeInstanceOf(Date);
    },
  );

  it('keeps a re-derived company behind its dissolve until the daily retry succeeds', async () => {
    const f = await fixture('hubspot-companies', 'hubspot', 'organisation');
    expect(await f.deliver(http(422))).toMatchObject({
      status: 'retry_after',
      seconds: 86400,
      sweepWakes: true,
    });
    const held = await f.read();
    const later = await f.upsert(true);
    const invoke = vi.fn(async () => ok);
    const runtime = { connectorFor: () => f.connector, invoke: invoke as never };
    expect(await deliverSink(t.db, f.ws, later, runtime)).toMatchObject({
      status: 'retry_after',
      reason: 'ahead_waiting',
      sweepWakes: true,
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(
      await deliverSink(t.db, f.ws, f.row.id, {
        ...runtime,
        now: () => held.nextAttemptAt as Date,
      }),
    ).toMatchObject({ status: 'sent' });
    expect(await f.read()).toMatchObject({ status: 'sent', attempts: 1, lastError: null });
    expect(await deliverSink(t.db, f.ws, later, runtime)).toMatchObject({ status: 'sent' });
  });

  it('only a passing verify wakes a daily dissolve, on that sink and for cleanup alone', async () => {
    const f = await fixture('hubspot-companies', 'hubspot', 'organisation');
    await f.deliver(http(422));
    const held = await f.read();
    const upsert = await f.upsert();
    const other = await t.db.tenant(f.ws, async (tx) => {
      const sink = await createSink(tx, {
        name: 'Contacts',
        mapping: 'hubspot',
        connectionId: f.connection.id,
      });
      const { memberId } = await seedIdentity(tx, f.connection.id);
      const wait = { lastError: held.lastError, nextAttemptAt: held.nextAttemptAt };
      // Even matching text on an ordinary write must not qualify it.
      await tx.update(schema.sinkDeliveries).set(wait).where(eq(schema.sinkDeliveries.id, upsert));
      const [row] = await tx
        .insert(schema.sinkDeliveries)
        .values({
          sinkId: sink.id,
          eventId: randomUUID(),
          memberId,
          action: 'redact',
          ...wait,
        })
        .returning();
      if (!row) throw new Error('Missing contact delivery');
      return row;
    });
    expect(
      await verifySink(t.db, f.ws, f.row.sinkId, {
        connectorFor: () => f.connector,
        invoke: (async () => http(403)) as never,
      }),
    ).toMatchObject({ ok: false });
    expect(await f.read()).toEqual(held);
    expect(await f.deliver(ok)).toMatchObject({ reason: 'not_due', sweepWakes: true });
    expect(await verifyHubspot(f, 'hubspot-companies')).toMatchObject({ ok: true });
    expect(await f.read()).toEqual({ ...held, nextAttemptAt: null });
    for (const id of [upsert, other.id]) {
      const [untouched] = await t.db.tenant(f.ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, id)),
      );
      expect(untouched?.nextAttemptAt).toEqual(held.nextAttemptAt);
    }
    expect(await f.deliver(ok)).toMatchObject({ status: 'sent' });
    expect(await f.read()).toMatchObject({ status: 'sent', attempts: 1, lastError: null });
  });

  it('reserves sweep space for fresh work when verify wakes more than 200 refusals', async () => {
    const f = await fixture('hubspot', 'hubspot', 'member');
    await f.deliver(http(400));
    const held = await f.read();
    await t.db.tenant(f.ws, async (tx) => {
      const members = await tx
        .insert(schema.members)
        .values(Array.from({ length: 205 }, () => ({ id: randomUUID() })))
        .returning({ id: schema.members.id });
      await tx.insert(schema.sinkDeliveries).values(
        members.map((m) => ({
          memberId: m.id,
          eventId: randomUUID(),
          sinkId: f.row.sinkId,
          action: 'redact',
          lastError: held.lastError,
          nextAttemptAt: held.nextAttemptAt,
        })),
      );
    });
    const fresh = await f.upsert();
    expect(await verifyHubspot(f)).toMatchObject({ ok: true });
    const released = await t.db.tenant(f.ws, (tx) =>
      tx
        .select({ nextAttemptAt: schema.sinkDeliveries.nextAttemptAt })
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.action, 'redact')),
    );
    expect(released).toHaveLength(206);
    expect(released.every((row) => row.nextAttemptAt === null)).toBe(true);
    // Old enough for recovery, well before the original daily due time.
    const page = await t.db.tenant(f.ws, (tx) =>
      recoverSinkDeliveries(tx, 200, new Date(Date.now() + 60_000)),
    );
    expect(page).toHaveLength(21);
    expect(page[0]?.id).toBe(fresh);
    expect(page[1]?.id).toBe(f.row.id);
    expect(
      (await t.db.tenant(f.ws, (tx) => listSinkDeliveries(tx, { heldErasures: true }))).total,
    ).toBe(206);
    expect((await t.db.tenant(f.ws, sinkCounts)).heldForReconnect).toMatchObject({
      total: 206,
      erasures: 206,
    });
    expect(await f.deliver(ok)).toMatchObject({ status: 'sent' });
    expect((await t.db.tenant(f.ws, sinkCounts)).heldForReconnect.erasures).toBe(205);
  });

  it('retries the longest-due refusals first, after any a repair released', async () => {
    const f = await fixture('hubspot', 'hubspot', 'member');
    await f.deliver(http(400));
    const held = await f.read();
    const due = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
    const [overdue, released] = await t.db.tenant(f.ws, async (tx) => {
      // The original row is the lowest sequence and the most recently due.
      await tx
        .update(schema.sinkDeliveries)
        .set({ nextAttemptAt: due(1) })
        .where(eq(schema.sinkDeliveries.id, f.row.id));
      const ids: string[] = [];
      for (const nextAttemptAt of [due(90), null]) {
        const [member] = await tx
          .insert(schema.members)
          .values({ id: randomUUID() })
          .returning({ id: schema.members.id });
        const [row] = await tx
          .insert(schema.sinkDeliveries)
          .values({
            memberId: member?.id as string,
            eventId: randomUUID(),
            sinkId: f.row.sinkId,
            action: 'redact',
            lastError: held.lastError,
            nextAttemptAt,
          })
          .returning({ id: schema.sinkDeliveries.id });
        ids.push(row?.id as string);
      }
      return ids;
    });
    const page = await t.db.tenant(f.ws, (tx) =>
      recoverSinkDeliveries(tx, 200, new Date(Date.now() + 60_000)),
    );
    expect(page.map((row) => row.id)).toEqual([released, overdue, f.row.id]);
  });

  it('holds a missing cleanup mapping and keeps it closable after verify wakes it', async () => {
    const f = await fixture('hubspot', 'hubspot', 'member');
    const result = await deliverSink(t.db, f.ws, f.row.id, {
      connectorFor: () => f.connector,
      catalogue: () => {
        throw new UnknownSinkMappingError(privateText, []);
      },
    });
    expect(result).toMatchObject({ status: 'retry_after', seconds: 86400, sweepWakes: true });
    expect(await f.read()).toMatchObject({
      attempts: 0,
      lastError: 'Erasure needs local repair. Restore the sink mapping. Retried daily.',
    });
    const held = await f.read();
    expect(await verifyHubspot(f)).toMatchObject({ ok: true });
    expect(await f.read()).toEqual({ ...held, nextAttemptAt: null });
    expect(
      (await t.db.tenant(f.ws, (tx) => listSinkDeliveries(tx, { heldErasures: true }))).total,
    ).toBe(1);
    expect(
      await t.db.tenant(f.ws, (tx) =>
        closeHeldSinkErasure(tx, f.row.id, {
          actor: { type: 'user', id: 'owner' },
          confirm: true,
          reason: 'TICKET-5',
        }),
      ),
    ).toMatchObject({ status: 'closed' });
    expect(await f.deliver(ok)).toMatchObject({ status: 'noop' });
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
    'distinguishes a Salesforce permission refusal %s from a request rejection',
    async (code) => {
      const f = await fixture('salesforce', 'salesforce', 'member');
      await expect(f.deliver(http(400, [code]))).resolves.toMatchObject({ status: 'retry_after' });
      expect((await f.read()).lastError).toBe(SINK_REFUSED_ERASURE_CREDENTIALS_ERROR);
      const other = await fixture('salesforce', 'salesforce', 'member');
      await expect(other.deliver(http(400, ['REQUIRED_FIELD_MISSING']))).resolves.toMatchObject({
        status: 'retry_after',
        seconds: 86400,
        sweepWakes: true,
      });
    },
  );

  it.each(['hubspot', 'hubspot-companies'])('holds a %s batch rejection', async (mapping) => {
    const f = await fixture(mapping, 'hubspot', mapping === 'hubspot' ? 'member' : 'organisation');
    await expect(
      f.deliver({
        ok: true,
        result: {
          status: 207,
          body: {
            numErrors: 1,
            errors: [{ category: 'VALIDATION_ERROR', message: 'private@example.org' }],
          },
        },
        store: {},
      }),
    ).resolves.toMatchObject({ status: 'retry_after', seconds: 86400, sweepWakes: true });
    expect(await f.read()).toMatchObject({
      status: 'pending',
      attempts: 0,
      lastError: expect.stringContaining('207'),
    });
    expect((await f.read()).lastError).not.toContain('private@example.org');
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
          outcome = hubspotCheck('hubspot');
          await expect(verifySink(t.db, f.ws, f.row.sinkId, runtime)).resolves.toMatchObject({
            ok: true,
          });
          outcome = {
            ok: true,
            result: { status: 200, body: { results: [{ id: '4207' }] } },
            store: {},
          };
        }
        expect(await f.read()).toMatchObject({
          nextAttemptAt: null,
          lastError: release === 'verify' ? SINK_REFUSED_ERASURE_CREDENTIALS_ERROR : null,
        });

        await worker.enqueue(jobs.retry, { workspaceId: f.ws });
        await vi.waitFor(async () => expect((await f.read()).status).toBe('sent'), {
          timeout: 30_000,
          interval: 200,
        });
        expect((await f.read()).lastError).toBeNull();
      } finally {
        await worker.stop();
      }
    },
    90_000,
  );
});
