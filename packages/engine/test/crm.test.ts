import { CrmAssertion } from '@ocmgr/core';
import { link, schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  memberOf,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { listCrmAssertions, recordCrmAssertions } from '../src/crm.js';
import { processInbound, recordInbound, replayInbound } from '../src/inbound.js';
import { ingest } from '../src/ingest.js';
import { redactMember } from '../src/redact.js';
import { unmergeLink } from '../src/unmerge.js';

const assertion = (type: 'contact' | 'company', id: string, extra: object = {}) =>
  CrmAssertion.parse({
    source: 'hubspot',
    objectType: type,
    externalId: id,
    sourceUpdatedAt: '2026-09-01T12:00:00.000Z',
    fetchedAt: '2026-09-12T12:00:00.000Z',
    properties:
      type === 'contact' ? { role: 'engineering' } : { domain: 'acme.com', employees: '50' },
    propertySources: {},
    companyIds: type === 'contact' ? ['9'] : [],
    ...extra,
  });
describe.skipIf(databaseUrl() === null)('CRM assertions', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  async function setup() {
    const ws = await seedWorkspace(t.system);
    const data = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'piece:hubspot', hubspotPortalId: '123' } })
        .where(eq(schema.connections.id, connectionId));
      const identity = await seedIdentity(tx, connectionId, { externalId: 'id:1' });
      return { connectionId, identity };
    });
    return { ws, ...data };
  }
  it('checks for stale reads against the latest source update even if fetched earlier', async () => {
    const { ws, connectionId } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const snapshot = (source: string, fetched: string) =>
        assertion('contact', '1', {
          sourceUpdatedAt: `2026-09-01T12:00:${source}Z`,
          fetchedAt: `2026-09-12T12:00:${fetched}Z`,
        });
      await recordCrmAssertions(tx, connectionId, [
        snapshot('01', '04'),
        snapshot('03', '03'),
        snapshot('02', '05'),
      ]);
      expect(await tx.select().from(schema.crmAssertions)).toHaveLength(2);
    });
  });
  it('orders source updates within a database microsecond before collection time', async () => {
    const { ws, connectionId } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const snapshot = (fraction: string, fetched: string) =>
        assertion('contact', '1', {
          sourceUpdatedAt: `2026-09-01T12:00:00.${fraction}Z`,
          fetchedAt: `2026-09-12T12:00:${fetched}Z`,
        });
      const newest = snapshot('0000029', '01');
      await recordCrmAssertions(tx, connectionId, [
        snapshot('000002', '02'),
        newest,
        snapshot('0000021', '03'),
      ]);
      expect(await tx.select().from(schema.crmAssertions)).toHaveLength(2);
      const { records } = await listCrmAssertions(tx, { includeData: true });
      expect(records[0]?.sourceUpdatedAt).toBe(newest.sourceUpdatedAt);
      expect(records[0]?.data?.sourceUpdatedAt).toBe(newest.sourceUpdatedAt);
    });
  });
  it('retains microseconds when accepting CRM updates and refusing stale ones', async () => {
    const { ws, connectionId } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const sourceUpdatedAt = '2026-09-01T12:00:00.000002Z';
      const fetchedAt = '2026-09-12T12:00:00.987654Z';
      await recordCrmAssertions(tx, connectionId, [
        assertion('contact', '1', { sourceUpdatedAt, fetchedAt }),
        assertion('contact', '1', {
          sourceUpdatedAt: '2026-09-01T12:00:00.000001Z',
          fetchedAt: '2026-09-12T12:00:01Z',
        }),
      ]);
      expect(await tx.select().from(schema.crmAssertions)).toHaveLength(1);
      const result = await listCrmAssertions(tx, {});
      expect(result.records[0]).toMatchObject({ sourceUpdatedAt, fetchedAt });
    });
  });
  it('deduplicates JSONB snapshots and keeps companies outside the identity graph and derived counts', async () => {
    const { ws, connectionId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const page = [assertion('contact', '1'), assertion('company', '9')];
      await recordCrmAssertions(tx, connectionId, page);
      await recordCrmAssertions(
        tx,
        connectionId,
        page.map((r) => ({ ...r, fetchedAt: '2026-09-12T13:00:00.000Z' })),
      );
      expect(await tx.select().from(schema.crmAssertions)).toHaveLength(2);
      expect(await tx.select().from(schema.identities)).toHaveLength(1);
      expect(await tx.select().from(schema.organisations)).toHaveLength(0);
      expect(await tx.select().from(schema.activityEvents)).toHaveLength(0);
      const compact = await listCrmAssertions(tx, { memberId: identity.memberId });
      expect(compact.records).toHaveLength(2);
      expect(compact.records[0]).not.toHaveProperty('data');
      const details = await listCrmAssertions(tx, { domain: 'acme.com', includeData: true });
      expect(details.records[0]?.data?.hubspotPortalId).toBe('123');
      expect(details.records[0]?.data?.properties.employees).toBe('50');
      const first = await listCrmAssertions(tx, { limit: 1 });
      expect(first.nextCursor).toBe('1');
      expect(
        (await listCrmAssertions(tx, { limit: 1, cursor: first.nextCursor })).records,
      ).toHaveLength(1);
    });
  });
  it('retains the latest confirmation without duplicating history or exposing it to another workspace', async () => {
    const { ws, connectionId } = await setup(),
      other = await seedWorkspace(t.system);
    const read = (fraction: string, company = '9') =>
      assertion('contact', '1', {
        companyIds: [company],
        fetchedAt: `2026-09-12T12:00:00.${fraction}Z`,
      });
    await t.db.tenant(ws, async (tx) => {
      await recordCrmAssertions(tx, connectionId, [
        read('000001'),
        read('0000021'),
        read('0000029'),
        read('0000027', '8'),
      ]);
      expect(await tx.select().from(schema.crmAssertions)).toHaveLength(1);
      expect(await tx.select().from(schema.crmConfirmations)).toMatchObject([
        { confirmedAt: read('0000029').fetchedAt },
      ]);
      const current = await listCrmAssertions(tx, { includeData: true });
      expect(current.records[0]?.data?.companyIds).toEqual(['9']);
      expect(current.records[0]?.fetchedAt).toBe(read('000001').fetchedAt);
      await recordCrmAssertions(tx, connectionId, [read('000003', '8'), read('000004', '8')]);
      expect(await tx.select().from(schema.crmAssertions)).toHaveLength(2);
      expect(await tx.select().from(schema.crmConfirmations)).toMatchObject([
        { confirmedAt: read('000004').fetchedAt },
      ]);
    });
    expect(await t.db.tenant(other, (tx) => tx.select().from(schema.crmConfirmations))).toEqual([]);
    await expect(t.db.tenant(ws, (tx) => tx.delete(schema.crmConfirmations))).rejects.toThrow();
  });

  it('retains webhook references without copying property values into the transport log', async () => {
    const { ws, connectionId } = await setup();
    await t.db.tenant(ws, async (tx) => {
      await recordInbound(tx, {
        connectionId,
        verified: true,
        raw: Buffer.from(
          JSON.stringify([
            {
              objectId: 1,
              portalId: 123,
              subscriptionType: 'contact.propertyChange',
              propertyName: 'email',
              propertyValue: 'private@example.com',
              extra: 'private detail',
            },
          ]),
        ),
      });
      const [row] = await tx.select().from(schema.inboundEvents);
      expect(row?.rawPayload).toBeNull();
      expect(row?.payload).toEqual([
        { objectId: 1, portalId: 123, subscriptionType: 'contact.propertyChange' },
      ]);
    });
  });
  it('persists hydrated webhook assertions through the erasure fence and deduplicates replay', async () => {
    const { ws, connectionId, identity } = await setup();
    const received = await t.db.tenant(ws, (tx) =>
      recordInbound(tx, {
        connectionId,
        verified: true,
        raw: Buffer.from(
          JSON.stringify([
            { objectId: 1, portalId: 123, subscriptionType: 'contact.propertyChange' },
          ]),
        ),
      }),
    );
    const prepare = async () => ({
      page: {
        fragments: [],
        activities: [],
        crmAssertions: [assertion('contact', '1'), assertion('company', '9')],
      },
    });
    await processInbound(t.db, ws, received.inbound_event_id, prepare);
    expect(
      (await t.db.tenant(ws, (tx) => listCrmAssertions(tx, { memberId: identity.memberId })))
        .records,
    ).toHaveLength(2);
    const replay = await t.db.tenant(ws, (tx) => replayInbound(tx, received.inbound_event_id));
    await processInbound(t.db, ws, replay.inbound_event_id, prepare);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.crmAssertions))).toHaveLength(2);
    await redactMember(t.db, ws, { memberId: identity.memberId, reason: 'test erasure' });
    // The delivery was about the erased contact, so erasure reached it and its
    // replay is refused; a fresh delivery naming the contact meets the fence.
    await expect(
      t.db.tenant(ws, (tx) => replayInbound(tx, received.inbound_event_id)),
    ).rejects.toThrow(/erased on a redaction request/i);
    const fresh = await t.db.tenant(ws, (tx) =>
      recordInbound(tx, {
        connectionId,
        verified: true,
        providerEventId: 'after-erasure',
        raw: Buffer.from(
          JSON.stringify([
            { objectId: 1, portalId: 123, subscriptionType: 'contact.propertyChange' },
          ]),
        ),
      }),
    );
    await processInbound(t.db, ws, fresh.inbound_event_id, prepare);
    const remaining = await t.db.tenant(ws, (tx) => listCrmAssertions(tx, { includeData: true }));
    expect(remaining.records).toHaveLength(1);
    expect(remaining.records[0]?.objectType).toBe('company');
  });
  it('retains an identifiable contact even when all mapped fields are absent', async () => {
    const { ws, connectionId } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const run = await seedIngestRun(tx, connectionId);
      const result = await ingest(tx, {
        connectionId,
        ingestRunId: run,
        fragments: [],
        activities: [],
        crmAssertions: [assertion('contact', '2', { properties: {}, companyIds: [] })],
      });
      expect(result.identitiesCreated).toBe(1);
      expect(
        (await listCrmAssertions(tx, { externalId: '2', includeData: true })).records,
      ).toHaveLength(1);
      expect(result.activityEvents).toBe(0);
    });
  });
  it('preserves changed assertions, rejects stale versions and handles association reversals', async () => {
    const { ws, connectionId } = await setup();
    await t.db.tenant(ws, async (tx) => {
      await recordCrmAssertions(tx, connectionId, [assertion('contact', '1')]);
      await recordCrmAssertions(tx, connectionId, [
        assertion('contact', '1', { companyIds: [], fetchedAt: '2026-09-12T13:00:00.000Z' }),
      ]);
      await recordCrmAssertions(tx, connectionId, [
        assertion('contact', '1', { fetchedAt: '2026-09-12T14:00:00.000Z' }),
      ]);
      expect(await tx.select().from(schema.crmAssertions)).toHaveLength(3);
      await recordCrmAssertions(tx, connectionId, [
        assertion('contact', '1', { sourceUpdatedAt: '2026-08-01T12:00:00.000Z' }),
      ]);
      expect(
        (await listCrmAssertions(tx, { includeData: true })).records[0]?.data?.companyIds,
      ).toEqual(['9']);
    });
  });
  it('preserves sequential digest history when one page repeats object keys', async () => {
    const batched = await setup();
    const sequential = await setup();
    const records = [
      assertion('contact', '1'),
      assertion('company', '1'),
      assertion('contact', '1', { companyIds: [], fetchedAt: '2026-09-12T13:00:00Z' }),
      assertion('company', '1', {
        properties: { domain: 'changed.test' },
        fetchedAt: '2026-09-12T13:00:00Z',
      }),
      assertion('contact', '1', { fetchedAt: '2026-09-12T14:00:00Z' }),
      assertion('contact', '1', {
        sourceUpdatedAt: '2026-08-01T12:00:00Z',
        fetchedAt: '2026-09-12T15:00:00Z',
      }),
      assertion('contact', '999'), // An unknown contact still creates nothing.
    ];
    await t.db.tenant(batched.ws, (tx) => recordCrmAssertions(tx, batched.connectionId, records));
    await t.db.tenant(sequential.ws, async (tx) => {
      for (const record of records)
        await recordCrmAssertions(tx, sequential.connectionId, [record]);
    });
    const history = (ws: string) =>
      t.db.tenant(ws, async (tx) =>
        (await tx.select().from(schema.crmAssertions))
          .map(
            ({ objectType, externalId, digest, data, fetchedAt, sourceUpdatedAt, redactedAt }) => ({
              objectType,
              externalId,
              digest,
              data,
              fetchedAt,
              sourceUpdatedAt,
              redactedAt,
            }),
          )
          .sort((a, b) => a.digest.localeCompare(b.digest)),
      );
    expect(await history(batched.ws)).toEqual(await history(sequential.ws));
    expect(await history(batched.ws)).toHaveLength(5);
  });
  it('reads legacy blanks as null and deduplicates a fresh read without rewriting history', async () => {
    const { ws, connectionId } = await setup();
    const data = { ...assertion('company', '9'), properties: { employees: '', city: '  ' } };
    await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.crmAssertions).values({
        connectionId,
        objectType: data.objectType,
        externalId: data.externalId,
        digest: 'legacy',
        data,
        fetchedAt: new Date(data.fetchedAt),
        sourceUpdatedAt: data.sourceUpdatedAt ? new Date(data.sourceUpdatedAt) : null,
      });
      const properties = { employees: null, city: null };
      const result = await listCrmAssertions(tx, { connectionId, includeData: true });
      expect(result.records[0]?.data?.properties).toEqual(properties);
      await recordCrmAssertions(tx, connectionId, [
        { ...data, properties, fetchedAt: '2026-09-13T12:00:00.000Z' },
      ]);
      expect(await tx.select().from(schema.crmAssertions)).toMatchObject([
        { digest: 'legacy', data },
      ]);
    });
  });
  it('uses the latest UUID tie-break before deduplicating a batched snapshot', async () => {
    const { ws, connectionId } = await setup();
    const lower = assertion('company', '9', { properties: { employees: '10' } });
    const higher = assertion('company', '9', { properties: { employees: '20' } });
    await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.crmAssertions).values(
        [lower, higher].map((data, i) => ({
          id: `00000000-0000-4000-8000-00000000000${i + 1}`,
          connectionId,
          objectType: data.objectType,
          externalId: data.externalId,
          digest: `synthetic-${i}`,
          data,
          fetchedAt: new Date(data.fetchedAt),
          sourceUpdatedAt: data.sourceUpdatedAt ? new Date(data.sourceUpdatedAt) : null,
        })),
      );
      await recordCrmAssertions(tx, connectionId, [assertion('contact', '1'), higher]);
      expect(await tx.select().from(schema.crmAssertions)).toHaveLength(3);
    });
  });
  it('follows a repaired grouping without recreating the removed link', async () => {
    const { ws, connectionId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const second = await seedIdentity(tx, connectionId, { externalId: 'id:2' });
      const { linkId } = await link(tx, identity.id, second.id, linkMeta());
      await recordCrmAssertions(tx, connectionId, [
        assertion('contact', '1'),
        assertion('contact', '2', { companyIds: [] }),
      ]);
      expect(
        (await listCrmAssertions(tx, { memberId: await memberOf(tx, identity.id) })).records,
      ).toHaveLength(2);
      await unmergeLink(tx, linkId, { by: userActor, reason: 'Wrong CRM grouping' });
      await recordCrmAssertions(tx, connectionId, [
        assertion('contact', '1'),
        assertion('contact', '2', { companyIds: [] }),
      ]);
      expect(
        (await listCrmAssertions(tx, { memberId: await memberOf(tx, identity.id) })).records,
      ).toHaveLength(1);
      expect(await tx.select().from(schema.negativeAssertions)).toHaveLength(1);
    });
  });
  it('isolates tenants and makes source facts immutable', async () => {
    const { ws, connectionId } = await setup(),
      other = await seedWorkspace(t.system);
    await t.db.tenant(ws, (tx) =>
      recordCrmAssertions(tx, connectionId, [assertion('company', '9')]),
    );
    expect(
      (await t.db.tenant(other, (tx) => listCrmAssertions(tx, { connectionId }))).records,
    ).toEqual([]);
    await expect(
      t.db.tenant(other, (tx) =>
        recordCrmAssertions(tx, connectionId, [assertion('company', '9')]),
      ),
    ).rejects.toThrow();
    await expect(
      t.db.tenant(ws, (tx) => tx.execute(sql.raw("update crm_assertions set data='{}'::jsonb"))),
    ).rejects.toThrow();
    await expect(
      t.db.tenant(ws, (tx) => tx.execute(sql.raw('delete from crm_assertions'))),
    ).rejects.toThrow();
  });
  it('erases personal snapshots and fences reimport while preserving independent company facts', async () => {
    const { ws, connectionId, identity } = await setup();
    await t.db.tenant(ws, (tx) =>
      recordCrmAssertions(tx, connectionId, [assertion('contact', '1'), assertion('company', '9')]),
    );
    const later = { fetchedAt: '2026-09-13T12:00:00Z' };
    await t.db.tenant(ws, async (tx) => {
      await recordCrmAssertions(tx, connectionId, [
        assertion('contact', '1', later),
        assertion('company', '9', later),
      ]);
      expect(await tx.select().from(schema.crmConfirmations)).toHaveLength(2);
    });
    await redactMember(t.db, ws, { memberId: identity.memberId, reason: 'test erasure' });
    await t.db.tenant(ws, async (tx) => {
      expect(await tx.select().from(schema.crmConfirmations)).toMatchObject([
        { objectType: 'company' },
      ]);
      const run = await seedIngestRun(tx, connectionId);
      const result = await ingest(tx, {
        connectionId,
        ingestRunId: run,
        activities: [],
        fragments: [
          {
            source: 'generic',
            connectionId,
            externalId: 'id:1',
            field: 'title',
            value: 'Must stay erased',
            verified: false,
            observedAt: new Date().toISOString(),
            ingestRunId: run,
          },
        ],
        crmAssertions: [
          assertion('contact', '1', { fetchedAt: new Date().toISOString() }),
          assertion('contact', '1', { archived: true, fetchedAt: new Date().toISOString() }),
        ],
      });
      expect(result.observations).toBe(0);
      expect(result.erasedDropped).toBe(3);
      const rows = await tx.select().from(schema.crmAssertions);
      expect(rows.find((r) => r.objectType === 'contact')?.data).toBeNull();
      expect((await listCrmAssertions(tx, { includeData: true })).records).toHaveLength(1);
    });
  });
});
