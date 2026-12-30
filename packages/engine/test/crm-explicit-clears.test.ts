/**
 * Explicit CRM clears, read to read (ADR 0045).
 *
 * Every read goes through the real connector mapping, `ingest` and the profile
 * recompute, so what is asserted is the whole path from a provider body to the
 * golden record and the derived organisation.
 */
import { randomBytes } from 'node:crypto';
import type { Connector, WhyRecord } from '@ocmgr/core';
import { link, schema, type TenantTx } from '@ocmgr/db';
import { createPieceConnector, mapHubSpotRecords, pieceMapping } from '@ocmgr/pieces-host';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
import { createConnection, updateConnection } from '../src/connections.js';
import { listCrmAssertions } from '../src/crm.js';
import { rebuildCrmClearPage } from '../src/crm-clear-jobs.js';
import { ingest } from '../src/ingest.js';
import { rebuildKeys } from '../src/keys.js';
import { organisationRelationshipsBeforeSql } from '../src/organisations.js';
import { recomputeProfiles } from '../src/profiles.js';
import { memberProvenance } from '../src/provenance.js';
import { searchMembers } from '../src/query.js';
import { redactMember } from '../src/redact.js';
import {
  createSink,
  deliverSink,
  type SinkRuntime,
  sweepSinkEvents,
  updateSink,
} from '../src/sinks.js';
import { unmergeLink } from '../src/unmerge.js';
import { segmentFilterSql } from '../src/v2-queries.js';

const hubspot = pieceMapping('hubspot');
const iso = (day: number) => `2026-09-${String(day).padStart(2, '0')}T12:00:00.000Z`;
const history = (value: string, day: number) => [{ value, timestamp: iso(day) }];

/** A HubSpot record as the API returns it, with a history behind every property set. */
function contact(id: string, updated: number, properties: Record<string, string | null>) {
  return {
    id,
    updatedAt: iso(updated),
    properties,
    propertiesWithHistory: Object.fromEntries(
      Object.entries(properties).map(([name, value]) => [name, history(value ?? '', updated)]),
    ),
  };
}

describe.skipIf(databaseUrl() === null)('explicit CRM clears', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `crmclears:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function setup(mode: 'retract' | 'retain' | null = 'retract') {
    const ws = await seedWorkspace(t.system);
    const connectionId = await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx, 'generic');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'piece:hubspot', ...(mode ? { crmClears: mode } : {}) } })
        .where(eq(schema.connections.id, id));
      return id;
    });
    return { ws, connectionId };
  }

  /** One provider read, end to end. Returns the member of the first contact. */
  async function read(
    ws: string,
    connectionId: string,
    row: unknown,
    fetchedDay = 28,
  ): Promise<string> {
    const page = mapHubSpotRecords(hubspot, 'contact', row, {
      connectionId,
      ingestRunId: 'run',
      config: { enabled: true },
      credentials: {},
      now: () => iso(fetchedDay),
    });
    return t.db.tenant(ws, async (tx) => {
      const run = await seedIngestRun(tx, connectionId);
      const applied = await ingest(tx, {
        connectionId,
        ingestRunId: run,
        fragments: page.fragments.map((f) => ({ ...f, ingestRunId: run })),
        activities: [],
        crmAssertions: page.crmAssertions,
      });
      await rebuildKeys(tx, applied.touchedIdentityIds);
      const members = await tx
        .select({ id: schema.identities.memberId })
        .from(schema.identities)
        .where(
          sql`${schema.identities.id} = any(${sql.param(applied.touchedIdentityIds)}::uuid[])`,
        );
      await recomputeProfiles(tx, [...new Set(members.map((m) => m.id))]);
      return members[0]?.id as string;
    });
  }

  /** What the worker would do with whatever a settings change left it. */
  const drainRebuild = async (ws: string) => {
    while ((await t.db.tenant(ws, (tx) => rebuildCrmClearPage(tx))).more);
  };
  const profile = async (ws: string, memberId: string) =>
    t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select()
        .from(schema.memberProfiles)
        .where(eq(schema.memberProfiles.memberId, memberId));
      return { attrs: row?.attrs ?? {}, why: (row?.why ?? {}) as Record<string, WhyRecord> };
    });
  const organisationKeys = async (ws: string, memberId: string) =>
    t.db.tenant(ws, async (tx) => {
      const { rows } = await tx.execute<{ key: string }>(sql`
        select o.key from organisations o join organisation_members om on om.organisation_id = o.id
        where om.member_id = ${memberId}::uuid order by 1`);
      return rows.map((r) => r.key);
    });
  const counts = async (ws: string) =>
    t.db.tenant(ws, async (tx) => ({
      observations: (await tx.select().from(schema.observations)).length,
      snapshots: (await tx.select().from(schema.crmAssertions)).length,
      states: (await tx.select().from(schema.crmFieldStates)).length,
      updates: (await tx.execute(sql`select 1 from outbound_events where topic = 'member.updated'`))
        .rows.length,
      dissolved: (
        await tx.execute(sql`select 1 from outbound_events where topic = 'organisation.dissolved'`)
      ).rows.length,
    }));

  const ADA = {
    email: 'ada@acme.io',
    firstname: 'Ada',
    lastname: 'Lovelace',
    jobtitle: 'Engineer',
    company: 'Acme',
    city: 'London',
    hs_linkedin_url: 'https://www.linkedin.com/in/ada',
  };

  const titleChange = (title: string, fraction: string) => {
    const updatedAt = `2026-09-11T10:00:00.${fraction}Z`;
    return {
      id: '1',
      updatedAt,
      properties: { jobtitle: title },
      propertiesWithHistory: { jobtitle: [{ value: title, timestamp: updatedAt }] },
    };
  };

  it('keeps a clear between two values in the same millisecond across reads and replays', async () => {
    const { ws, connectionId } = await setup();
    const member = await read(ws, connectionId, titleChange('Engineer', '000001'), 12);
    await read(ws, connectionId, titleChange('', '000003'), 13);
    await read(ws, connectionId, titleChange('Manager', '000002'), 14);
    expect((await profile(ws, member)).attrs.title).toBeUndefined();
    await read(ws, connectionId, titleChange('VP', '000004'), 15);
    expect((await profile(ws, member)).attrs.title).toBe('VP');
    const before = await counts(ws);
    await read(ws, connectionId, titleChange('', '000003'), 16);
    expect((await profile(ws, member)).attrs.title).toBe('VP');
    expect(await counts(ws)).toEqual(before);
    // Restore the original value. Its millisecond replay key already exists,
    // and the new read carries more than PostgreSQL's six fractional digits.
    await read(ws, connectionId, titleChange('', '000005'), 17);
    await read(ws, connectionId, titleChange('Engineer', '0000067'), 18);
    expect((await profile(ws, member)).attrs.title).toBe('Engineer');
    const restored = await counts(ws);
    await read(ws, connectionId, titleChange('Engineer', '0000067'), 19);
    expect(await counts(ws)).toEqual(restored);
  });

  it('allows a restore at the clear time but honours a clear one microsecond later', async () => {
    const { ws, connectionId } = await setup();
    const member = await read(ws, connectionId, titleChange('Engineer', '000001'), 12);
    await read(ws, connectionId, titleChange('', '000007'), 20);
    await read(ws, connectionId, titleChange('Engineer', '000007'), 21);
    expect((await profile(ws, member)).attrs.title).toBe('Engineer');
    await read(ws, connectionId, titleChange('', '000008'), 22);
    expect((await profile(ws, member)).attrs.title).toBeUndefined();
  });

  it('keeps a delayed title from before a clear out of the profile within one microsecond', async () => {
    const { ws, connectionId } = await setup();
    const member = await read(ws, connectionId, titleChange('Engineer', '000001'), 12);
    await read(ws, connectionId, titleChange('', '0000029'), 13);
    await read(ws, connectionId, titleChange('Manager', '0000021'), 14);
    expect((await profile(ws, member)).attrs.title).toBeUndefined();
  });

  it('an explicit null and an explicit blank both stop the value showing, with history intact', async () => {
    const { ws, connectionId } = await setup();
    const member = await read(ws, connectionId, contact('1', 1, ADA));
    expect((await profile(ws, member)).attrs).toMatchObject({
      email: ['ada@acme.io'],
      title: 'Engineer',
      location_city: 'London',
    });
    expect(await organisationKeys(ws, member)).toEqual(['domain:acme.io']);
    const observed = (await counts(ws)).observations;
    await read(ws, connectionId, {
      ...contact('1', 2, { ...ADA, email: null, jobtitle: '' }),
      propertiesWithHistory: {
        email: [...history('ada@acme.io', 1), ...history('', 2)],
        jobtitle: [...history('Engineer', 1), ...history('', 2)],
      },
    });
    const { attrs, why } = await profile(ws, member);
    expect(attrs.email).toBeUndefined();
    expect(attrs.title).toBeUndefined();
    expect(attrs.location_city).toBe('London');
    expect(why.email).toMatchObject({ rule: 'source_cleared', value: [] });
    expect(why.email?.considered[0]).toMatchObject({
      value: 'ada@acme.io',
      lost_on: 'source_cleared',
    });
    expect(await organisationKeys(ws, member)).toEqual([]);
    // Append-only: nothing erased, nothing rewritten, keys and links untouched.
    expect((await counts(ws)).observations).toBe(observed);
    await t.db.tenant(ws, async (tx) => {
      const obs = await tx
        .select()
        .from(schema.observations)
        .where(eq(schema.observations.field, 'email'));
      expect(obs.map((o) => [o.value, o.redactedAt])).toEqual([['ada@acme.io', null]]);
      expect(
        (await tx.select().from(schema.identityKeys)).some((k) => k.value === 'ada@acme.io'),
      ).toBe(true);
    });
    // Asking what was already true then reads the history, as it stands.
    const before = await t.db.tenant(ws, (tx) =>
      tx.execute<{ key: string }>(organisationRelationshipsBeforeSql(iso(3))),
    );
    expect(before.rows.map((r) => r.key)).toEqual(['domain:acme.io']);
    const provenance = await t.db.tenant(ws, (tx) => memberProvenance(tx, member));
    expect(provenance.rows.find((r) => r.field === 'email')).toEqual({
      field: 'email',
      value: [],
      sentence: 'Cleared in HubSpot; history kept',
    });
  });

  it.each([
    ['omitted', { email: undefined }],
    ['invalid', { email: 'not an address' }],
  ])('a %s email is not a clear', async (_name, change) => {
    const { ws, connectionId } = await setup();
    const member = await read(ws, connectionId, contact('1', 1, ADA));
    const { email: _email, ...rest } = ADA;
    await read(ws, connectionId, {
      ...contact('1', 2, change.email === undefined ? rest : { ...ADA, email: change.email }),
    });
    expect((await profile(ws, member)).attrs.email).toEqual(['ada@acme.io']);
    expect(await organisationKeys(ws, member)).toEqual(['domain:acme.io']);
    expect((await counts(ws)).states).toBe(0);
  });

  it('a property that never held a value and an archived record retract nothing', async () => {
    const { ws, connectionId } = await setup();
    const member = await read(ws, connectionId, contact('1', 1, ADA));
    await read(ws, connectionId, {
      ...contact('1', 2, ADA),
      properties: { ...ADA, jobtitle: null },
      propertiesWithHistory: { email: history('ada@acme.io', 1) },
    });
    expect((await profile(ws, member)).attrs.title).toBe('Engineer');
    await read(ws, connectionId, {
      id: '1',
      updatedAt: iso(3),
      archived: true,
      properties: { email: null },
    });
    expect((await profile(ws, member)).attrs.email).toEqual(['ada@acme.io']);
    expect((await counts(ws)).states).toBe(0);
  });

  it('a delayed old read cannot resurrect a cleared value, and a later value restores it', async () => {
    const { ws, connectionId } = await setup();
    const member = await read(ws, connectionId, contact('1', 1, ADA));
    const clear = contact('1', 5, { ...ADA, jobtitle: null });
    await read(ws, connectionId, clear);
    expect((await profile(ws, member)).attrs.title).toBeUndefined();
    // The very read that set it, replayed, and an older one with a value never seen.
    await read(ws, connectionId, contact('1', 1, ADA));
    await read(ws, connectionId, contact('1', 3, { ...ADA, jobtitle: 'Intern' }));
    const stale = await profile(ws, member);
    expect(stale.attrs.title).toBeUndefined();
    expect(stale.why.title?.rule).toBe('source_cleared');
    // The same value as before the clear: deduplication must not leave it behind.
    await read(ws, connectionId, contact('1', 6, ADA));
    const restored = await profile(ws, member);
    expect(restored.attrs.title).toBe('Engineer');
    expect(restored.why.title?.rule).not.toBe('source_cleared');
    // A newer value after that is ordinary history, and a replay of the clear loses.
    await read(ws, connectionId, clear);
    expect((await profile(ws, member)).attrs.title).toBe('Engineer');
  });

  it.each(['retract', 'retain'] as const)(
    'keeps a confirmed title when an intermediate change arrives late (%s)',
    async (mode) => {
      const { ws, connectionId } = await setup(mode);
      const member = await read(ws, connectionId, contact('1', 1, { jobtitle: 'Analyst' }), 11);
      await read(ws, connectionId, contact('1', 3, { jobtitle: 'Analyst' }), 12);
      await read(ws, connectionId, contact('1', 2, { jobtitle: 'Editor' }), 13);
      expect((await profile(ws, member)).attrs.title).toBe('Analyst');
      expect((await counts(ws)).snapshots).toBe(2);
    },
  );

  it.each(['retract', 'retain'] as const)(
    'distinguishes a return to a title from a replay in the same millisecond (%s)',
    async (mode) => {
      const { ws, connectionId } = await setup(mode);
      const member = await read(ws, connectionId, titleChange('Analyst', '000081'), 11);
      await read(ws, connectionId, titleChange('Editor', '000082'), 12);
      const restored = titleChange('Analyst', '000083');
      await read(ws, connectionId, restored, 13);
      expect((await profile(ws, member)).attrs.title).toBe('Analyst');
      const before = await counts(ws);
      await read(ws, connectionId, restored, 14);
      expect(await counts(ws)).toEqual(before);
    },
  );

  it('orders delayed title reads by collection time when the source time ties', async () => {
    const { ws, connectionId } = await setup();
    const original = contact('1', 1, { jobtitle: 'Analyst' });
    const member = await read(ws, connectionId, original, 11);
    await read(ws, connectionId, original, 13);
    await read(ws, connectionId, contact('1', 1, { jobtitle: 'Editor' }), 12);
    expect((await profile(ws, member)).attrs.title).toBe('Analyst');
    expect((await counts(ws)).observations).toBe(1);
    expect((await counts(ws)).snapshots).toBe(1);
  });

  it('records a confirmed clear even when the earlier unavailable property was also null', async () => {
    const { ws, connectionId } = await setup();
    const member = await read(ws, connectionId, contact('1', 1, { jobtitle: 'Analyst' }), 11);
    const blank = { id: '1', updatedAt: iso(2), properties: { jobtitle: null } };
    await read(ws, connectionId, { ...blank, propertiesWithHistory: {} }, 12);
    expect((await profile(ws, member)).attrs.title).toBe('Analyst');
    await read(ws, connectionId, blank, 13);
    await read(ws, connectionId, blank, 14);
    expect((await profile(ws, member)).attrs.title).toBeUndefined();
    const latest = await t.db.tenant(ws, (tx) => listCrmAssertions(tx, { includeData: true }));
    expect(latest.records[0]?.data?.fieldStates?.title?.state).toBe('CLEARED');
    expect((await counts(ws)).snapshots).toBe(3);
  });

  it('uses collection time for both profiles and snapshots when the provider omits the clock', async () => {
    const { ws, connectionId } = await setup();
    const member = await read(ws, connectionId, contact('1', 1, { jobtitle: 'Analyst' }), 11);
    await read(ws, connectionId, { id: '1', properties: { jobtitle: 'Editor' } }, 12);
    await read(ws, connectionId, contact('1', 5, { jobtitle: 'Older' }), 13);
    expect((await profile(ws, member)).attrs.title).toBe('Editor');
    const latest = await t.db.tenant(ws, (tx) => listCrmAssertions(tx, { includeData: true }));
    expect(latest.records[0]?.data?.properties.title).toBe('Editor');
  });

  it('keeps a confirmed clear when a value with the same source time arrives late', async () => {
    const { ws, connectionId } = await setup();
    const member = await read(ws, connectionId, contact('1', 1, { jobtitle: 'Analyst' }), 11);
    const clear = contact('1', 2, { jobtitle: '' });
    await read(ws, connectionId, clear, 12);
    await read(ws, connectionId, clear, 14);
    await read(ws, connectionId, contact('1', 2, { jobtitle: 'Editor' }), 13);
    expect((await profile(ws, member)).attrs.title).toBeUndefined();
  });

  it.each(['retract', 'retain'] as const)(
    'accepts a delayed title when the newer read held only a placeholder (%s)',
    async (mode) => {
      const { ws, connectionId } = await setup(mode);
      const member = await read(ws, connectionId, contact('1', 1, { jobtitle: 'Analyst' }), 11);
      await read(ws, connectionId, contact('1', 3, { jobtitle: 'N/A' }), 12);
      await read(ws, connectionId, contact('1', 2, { jobtitle: 'Editor' }), 13);
      expect((await profile(ws, member)).attrs.title).toBe('Editor');
    },
  );

  it('a single-valued field set back to the value it had is current again', async () => {
    const { ws, connectionId } = await setup();
    const member = await read(ws, connectionId, contact('1', 1, ADA));
    await read(ws, connectionId, contact('1', 2, { ...ADA, jobtitle: null }));
    const before = (await counts(ws)).observations;
    await read(ws, connectionId, contact('1', 3, ADA));
    expect((await profile(ws, member)).attrs.title).toBe('Engineer');
    // One appended sighting, after the clear. A repeat of that read adds no more.
    expect((await counts(ws)).observations).toBe(before + 1);
    await read(ws, connectionId, contact('1', 3, ADA), 29);
    await read(ws, connectionId, contact('1', 4, ADA));
    expect((await counts(ws)).observations).toBe(before + 1);
  });

  it('a clear that arrives before the older read that gave it something to retract still holds', async () => {
    const { ws, connectionId } = await setup();
    const member = await read(ws, connectionId, contact('1', 5, { ...ADA, jobtitle: null }));
    expect((await profile(ws, member)).attrs.title).toBeUndefined();
    expect((await counts(ws)).states).toBe(0);
    await read(ws, connectionId, contact('1', 3, ADA));
    expect((await profile(ws, member)).attrs.title).toBeUndefined();
  });

  it('repeated clears make no duplicate snapshot, row or event', async () => {
    const { ws, connectionId } = await setup();
    await read(ws, connectionId, contact('1', 1, ADA));
    const clear = contact('1', 2, { ...ADA, email: null });
    await read(ws, connectionId, clear);
    const after = await counts(ws);
    await read(ws, connectionId, clear, 29);
    await read(ws, connectionId, clear, 30);
    expect(await counts(ws)).toEqual(after);
    expect(after.dissolved).toBe(1);
  });

  it('another source keeps its value and a manual override keeps precedence', async () => {
    const { ws, connectionId } = await setup();
    const first = await read(ws, connectionId, contact('1', 1, ADA));
    // Another source's account linked to the same person, holding the same address.
    const member = await t.db.tenant(ws, async (tx) => {
      const second = await seedConnection(tx, 'generic');
      const run = await seedIngestRun(tx, second);
      const identity = await seedIdentity(tx, second, { externalId: 'other' });
      await tx.insert(schema.observations).values([
        {
          identityId: identity.id,
          field: 'email',
          value: 'ada@acme.io',
          valueNorm: 'ada@acme.io',
          verified: false,
          observedAt: new Date(iso(1)),
          ingestRunId: run,
        },
        {
          identityId: identity.id,
          field: 'title',
          value: 'Staff engineer',
          valueNorm: 'staff engineer',
          verified: false,
          observedAt: new Date(iso(1)),
          ingestRunId: run,
        },
      ]);
      const [hub] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.memberId, first));
      await link(tx, hub?.id as string, identity.id, linkMeta());
      const owner = await memberOf(tx, identity.id);
      await tx.insert(schema.profileOverrides).values({
        memberId: owner,
        field: 'location_city',
        value: 'Paris',
        actorType: 'user',
        actorId: 'u1',
      });
      await recomputeProfiles(tx, [owner]);
      return owner;
    });
    await read(
      ws,
      connectionId,
      contact('1', 2, { ...ADA, email: null, jobtitle: null, city: null }),
    );
    const { attrs, why } = await profile(ws, member);
    expect(attrs.email).toEqual(['ada@acme.io']);
    expect(attrs.title).toBe('Staff engineer');
    expect(attrs.location_city).toBe('Paris');
    expect(why.location_city?.rule).toBe('override');
    expect(why.email?.considered.map((c) => c.lost_on)).toEqual(['won', 'source_cleared']);
    // The other source still derives the organisation.
    expect(await organisationKeys(ws, member)).toEqual(['domain:acme.io']);
    expect((await counts(ws)).dissolved).toBe(0);
    const provenance = await t.db.tenant(ws, (tx) => memberProvenance(tx, member));
    expect(provenance.rows.find((r) => r.field === 'email')?.sentence).toContain(
      'another source cleared it',
    );
  });

  it('a split takes the clear with the identity, and creates no new match or split', async () => {
    const { ws, connectionId } = await setup();
    const first = await read(ws, connectionId, contact('1', 1, ADA));
    const { hub, otherId, linkId, member } = await t.db.tenant(ws, async (tx) => {
      const second = await seedConnection(tx, 'generic');
      const run = await seedIngestRun(tx, second);
      const identity = await seedIdentity(tx, second, { externalId: 'other' });
      await tx.insert(schema.observations).values({
        identityId: identity.id,
        field: 'title',
        value: 'Staff engineer',
        valueNorm: 'staff engineer',
        verified: false,
        observedAt: new Date(iso(1)),
        ingestRunId: run,
      });
      const [row] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.memberId, first));
      const made = await link(tx, row?.id as string, identity.id, linkMeta());
      const owner = await memberOf(tx, identity.id);
      await recomputeProfiles(tx, [owner]);
      return { hub: row?.id as string, otherId: identity.id, linkId: made.linkId, member: owner };
    });
    await read(ws, connectionId, contact('1', 2, { ...ADA, jobtitle: null }));
    expect((await profile(ws, member)).attrs.title).toBe('Staff engineer');
    const links = async () =>
      t.db.tenant(ws, async (tx) => (await tx.select().from(schema.links)).length);
    const before = await links();
    await read(ws, connectionId, contact('1', 3, { ...ADA, jobtitle: null }));
    expect(await links()).toBe(before);
    await t.db.tenant(ws, async (tx) => {
      await unmergeLink(tx, linkId, { by: userActor, reason: 'not the same person' });
    });
    const owners = await t.db.tenant(ws, (tx) =>
      tx
        .select({ id: schema.identities.id, memberId: schema.identities.memberId })
        .from(schema.identities),
    );
    const hubOwner = owners.find((o) => o.id === hub)?.memberId as string;
    const otherOwner = owners.find((o) => o.id === otherId)?.memberId as string;
    expect(hubOwner).not.toBe(otherOwner);
    expect((await profile(ws, hubOwner)).attrs.title).toBeUndefined();
    expect((await profile(ws, hubOwner)).why.title?.rule).toBe('source_cleared');
    expect((await profile(ws, otherOwner)).attrs.title).toBe('Staff engineer');
  });

  it('the last corporate address cleared dissolves the organisation once, reaches a sink that is off, and returns stably', async () => {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:hubspot',
          config: { connector: 'piece:hubspot', crmClears: 'retract' },
          credentials: { access_token: 'ht-test' },
        },
        createPieceConnector(hubspot, {}) as unknown as Connector,
      ),
    );
    const connectionId = connection.id;
    const sink = await t.db.tenant(ws, async (tx) => {
      const made = await createSink(tx, {
        name: 'Companies',
        connectionId,
        mapping: 'hubspot-companies',
      });
      await tx
        .update(schema.sinks)
        .set({ verifiedAt: new Date() })
        .where(eq(schema.sinks.id, made.id));
      await updateSink(tx, made.id, { enabled: true });
      return made;
    });
    const member = await read(ws, connectionId, contact('1', 1, ADA));
    const piece = {
      calls: [] as unknown[],
      invoke: (async (_m: unknown, invocation: { propsValue?: Record<string, unknown> }) => {
        piece.calls.push((invocation.propsValue?.body as { data?: unknown })?.data);
        return {
          ok: true,
          result: { status: 200, body: { results: [{ id: '9001' }] } },
          store: {},
        };
      }) as unknown as NonNullable<SinkRuntime['invoke']>,
    };
    const runtime = {
      connectorFor: () => createPieceConnector(hubspot, {}) as unknown as Connector,
      invoke: piece.invoke,
    } as SinkRuntime;
    const created = await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
    for (const row of created) await deliverSink(t.db, ws, row.deliveryId, runtime);
    expect(created.length).toBeGreaterThan(0);
    await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: false }));

    await read(ws, connectionId, contact('1', 2, { ...ADA, email: null }));
    expect(await organisationKeys(ws, member)).toEqual([]);
    expect((await counts(ws)).dissolved).toBe(1);
    const swept = await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
    expect(swept.map((row) => row.action)).toEqual(['dissolve']);
    const sent = await deliverSink(t.db, ws, swept[0]?.deliveryId as string, runtime);
    expect(sent.status).toBe('sent');
    expect(JSON.stringify(piece.calls.at(-1))).toContain('"ocmgr_members":0');
    // No second dissolution on a repeat, and a value set again brings the same key back.
    await read(ws, connectionId, contact('1', 2, { ...ADA, email: null }), 29);
    expect((await counts(ws)).dissolved).toBe(1);
    await read(ws, connectionId, contact('1', 3, ADA));
    expect(await organisationKeys(ws, member)).toEqual(['domain:acme.io']);
    await read(ws, connectionId, contact('1', 4, ADA));
    expect((await counts(ws)).dissolved).toBe(1);
  });

  it('a remaining member keeps the organisation alive', async () => {
    const { ws, connectionId } = await setup();
    const first = await read(ws, connectionId, contact('1', 1, ADA));
    const second = await read(
      ws,
      connectionId,
      contact('2', 1, { email: 'grace@acme.io', firstname: 'Grace', lastname: 'Hopper' }),
    );
    await read(ws, connectionId, contact('1', 2, { ...ADA, email: null }));
    expect(await organisationKeys(ws, first)).toEqual([]);
    expect(await organisationKeys(ws, second)).toEqual(['domain:acme.io']);
    expect((await counts(ws)).dissolved).toBe(0);
  });

  it.each(['retain', null] as const)(
    'with the setting %s nothing changes: same record, same snapshots, no state',
    async (mode) => {
      const { ws, connectionId } = await setup(mode);
      const member = await read(ws, connectionId, contact('1', 1, ADA));
      await read(ws, connectionId, contact('1', 2, { ...ADA, email: null, jobtitle: '' }));
      const { attrs, why } = await profile(ws, member);
      expect(attrs.email).toEqual(['ada@acme.io']);
      expect(attrs.title).toBe('Engineer');
      expect(JSON.stringify(why)).not.toContain('source_cleared');
      expect(await organisationKeys(ws, member)).toEqual(['domain:acme.io']);
      expect((await counts(ws)).states).toBe(0);
      await t.db.tenant(ws, async (tx) => {
        for (const row of await tx.select().from(schema.crmAssertions))
          expect(row.data).not.toHaveProperty('fieldStates');
        const { records } = await listCrmAssertions(tx, { includeData: true });
        expect(records[0]?.data?.properties.email).toBeNull();
      });
    },
  );

  it('turning the setting off puts values back through the update path, and leaves sinks verified', async () => {
    const ws = await seedWorkspace(t.system);
    const connector = createPieceConnector(hubspot, {}) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:hubspot',
          config: { connector: 'piece:hubspot', crmClears: 'retract' },
          credentials: { access_token: 'ht-test' },
        },
        connector,
      ),
    );
    const member = await read(ws, connection.id, contact('1', 1, ADA));
    await read(ws, connection.id, contact('1', 2, { ...ADA, email: null }));
    expect(await organisationKeys(ws, member)).toEqual([]);
    const sink = await t.db.tenant(ws, async (tx) => {
      const made = await createSink(tx, {
        name: 'Companies',
        connectionId: connection.id,
        mapping: 'hubspot-companies',
      });
      await tx
        .update(schema.sinks)
        .set({ verifiedAt: new Date() })
        .where(eq(schema.sinks.id, made.id));
      return made;
    });
    const verified = async () =>
      t.db.tenant(ws, async (tx) => {
        const [row] = await tx.select().from(schema.sinks).where(eq(schema.sinks.id, sink.id));
        return row?.verifiedAt;
      });
    await t.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId: connection.id,
        connectorFor: () => connector,
        config: { crmClears: 'retain' },
      }),
    );
    await drainRebuild(ws);
    expect((await profile(ws, member)).attrs.email).toEqual(['ada@acme.io']);
    expect(await organisationKeys(ws, member)).toEqual(['domain:acme.io']);
    expect(await verified()).toBeTruthy();
    await t.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId: connection.id,
        connectorFor: () => connector,
        config: { crmClears: 'retract' },
      }),
    );
    // Back on, with nothing recorded: the blank reapplies at the next read.
    expect((await profile(ws, member)).attrs.email).toEqual(['ada@acme.io']);
    await read(ws, connection.id, contact('1', 2, { ...ADA, email: null }), 29);
    expect((await profile(ws, member)).attrs.email).toBeUndefined();
    await expect(
      t.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: connection.id,
          connectorFor: () => connector,
          config: { crmClears: 'erase' },
        }),
      ),
    ).rejects.toThrow();
  });

  /** A real HubSpot connection, opted in, and one way to change its setting. */
  async function hubspotConnection() {
    const ws = await seedWorkspace(t.system);
    const connector = createPieceConnector(hubspot, {}) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:hubspot',
          config: { connector: 'piece:hubspot', crmClears: 'retract' },
          credentials: { access_token: 'ht-test' },
        },
        connector,
      ),
    );
    const setMode = (crmClears: 'retain' | 'retract') =>
      t.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: connection.id,
          connectorFor: () => connector,
          config: { crmClears },
        }),
      );
    return { ws, connectionId: connection.id, setMode };
  }

  it('a value set again while the setting was off stays when it is turned back on', async () => {
    const { ws, connectionId, setMode } = await hubspotConnection();
    const member = await read(ws, connectionId, contact('1', 1, ADA));
    await read(ws, connectionId, contact('1', 2, { ...ADA, email: null }));
    expect((await profile(ws, member)).attrs.email).toBeUndefined();
    await setMode('retain');
    await drainRebuild(ws);
    expect(await organisationKeys(ws, member)).toEqual(['domain:acme.io']);
    // HubSpot holds the address again, and deduplication adds no observation for it.
    await read(ws, connectionId, contact('1', 5, ADA));
    const dissolved = (await counts(ws)).dissolved;
    await setMode('retract');
    await drainRebuild(ws);
    expect((await profile(ws, member)).attrs.email).toEqual(['ada@acme.io']);
    expect(await organisationKeys(ws, member)).toEqual(['domain:acme.io']);
    expect((await counts(ws)).dissolved).toBe(dissolved);
    // And the setting is live again: a new clear takes effect at its read.
    await read(ws, connectionId, contact('1', 6, { ...ADA, email: null }));
    expect((await profile(ws, member)).attrs.email).toBeUndefined();
  });

  it('member search misses a cleared address; the name still finds them', async () => {
    const { ws, connectionId } = await setup();
    const member = await read(ws, connectionId, contact('1', 1, ADA));
    const search = (q: string) =>
      t.db.tenant(ws, async (tx) =>
        (await searchMembers(tx, { query: q })).members.map((m) => m.memberId),
      );
    expect(await search('ada@acme.io')).toEqual([member]);
    await read(ws, connectionId, contact('1', 2, { ...ADA, email: null }));
    expect(await search('ada@acme.io')).toEqual([]);
    expect(await search('Lovelace')).toEqual([member]);
  });

  it('a composite row is not labelled cleared for the half that still has a value', async () => {
    const { ws, connectionId } = await setup();
    const place = { ...ADA, country: 'United Kingdom' };
    const member = await read(ws, connectionId, contact('1', 1, place));
    await read(ws, connectionId, contact('1', 2, { ...place, city: null }));
    const { rows } = await t.db.tenant(ws, (tx) => memberProvenance(tx, member));
    const location = rows.find((r) => r.field === 'location');
    expect(location?.value).toEqual(['United Kingdom']);
    expect(location?.sentence).not.toContain('Cleared');
    await read(ws, connectionId, contact('1', 3, { ...place, city: null, country: null }));
    const after = await t.db.tenant(ws, (tx) => memberProvenance(tx, member));
    expect(after.rows.find((r) => r.field === 'location')).toEqual({
      field: 'location',
      value: [],
      sentence: 'Cleared in HubSpot; history kept',
    });
  });

  it('changing the setting leaves the connection verified', async () => {
    const { ws, connectionId, setMode } = await hubspotConnection();
    const verifiedAt = new Date('2026-09-01T00:00:00.000Z');
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ lastVerifyAt: verifiedAt, lastVerifyOk: true })
        .where(eq(schema.connections.id, connectionId)),
    );
    const verification = () =>
      t.db.tenant(ws, async (tx) => {
        const [row] = await tx
          .select({ at: schema.connections.lastVerifyAt, ok: schema.connections.lastVerifyOk })
          .from(schema.connections)
          .where(eq(schema.connections.id, connectionId));
        return row;
      });
    await setMode('retain');
    expect(await verification()).toEqual({ at: verifiedAt, ok: true });
    await setMode('retract');
    expect(await verification()).toEqual({ at: verifiedAt, ok: true });
  });

  it('segment email tests and the version 2 read see the same current evidence', async () => {
    const { ws, connectionId } = await setup();
    const member = await read(ws, connectionId, contact('1', 1, ADA));
    await read(ws, connectionId, contact('1', 2, { ...ADA, email: null }));
    await t.db.tenant(ws, async (tx) => {
      const where = await segmentFilterSql(tx, {
        filter: { field: 'contact.has_email', op: 'is', value: true },
      } as never);
      const { rows } = await tx.execute(
        sql`select m.id from members m where m.id = ${member}::uuid and ${where}`,
      );
      expect(rows).toEqual([]);
    });
  });

  it('erasure removes the state and a later read cannot bring it back', async () => {
    const { ws, connectionId } = await setup();
    const member = await read(ws, connectionId, contact('1', 1, ADA));
    await read(ws, connectionId, contact('1', 2, { ...ADA, email: null }));
    expect((await counts(ws)).states).toBe(1);
    await redactMember(t.db, ws, { memberId: member, reason: 'test erasure' });
    expect((await counts(ws)).states).toBe(0);
    await read(ws, connectionId, contact('1', 3, { ...ADA, email: null })).catch(() => undefined);
    expect((await counts(ws)).states).toBe(0);
  });

  it('keeps one workspace’s state out of another', async () => {
    const a = await setup();
    const b = await setup();
    await read(a.ws, a.connectionId, contact('1', 1, ADA));
    await read(a.ws, a.connectionId, contact('1', 2, { ...ADA, email: null }));
    expect((await counts(a.ws)).states).toBe(1);
    expect((await counts(b.ws)).states).toBe(0);
    await expect(
      t.db.tenant(b.ws, (tx: TenantTx) =>
        tx
          .select()
          .from(schema.crmFieldStates)
          .where(and(eq(schema.crmFieldStates.connectionId, a.connectionId))),
      ),
    ).resolves.toEqual([]);
  });
});
