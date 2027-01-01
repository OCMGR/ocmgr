import { createDb, schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listReports } from '../src/analytics-reports.js';
import { tagMember } from '../src/labels.js';
import { listRoutingRules } from '../src/routing/rules.js';
import { segmentRefreshState } from '../src/segment-refresh-state.js';
import { listSegments } from '../src/segment-store.js';
import { previewSegment } from '../src/segment-surface.js';
import { addToSegment, createSegment, segmentStatus, updateSegment } from '../src/segments.js';
import { createSink, listSinks } from '../src/sinks/configuration.js';
import { measurePool } from './measure-pool.js';

describe.skipIf(databaseUrl() === null)('redesign B6 segment reads', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  it('adds page details in the existing statement and reads none when omitted', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      for (const name of ['A', 'B', 'C']) await createSegment(tx, { name });
    });
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    for (const limit of [1, 3]) {
      measured.statements.length = 0;
      const plain = await db.tenant(ws, (tx) => listSegments(tx, { limit, details: false }));
      const plainStatements = [...measured.statements];
      expect(plain.segments).toHaveLength(limit);
      for (const segment of plain.segments) {
        expect(segment).not.toHaveProperty('sizeHistory');
        expect(segment).not.toHaveProperty('usedBy');
        expect(segment).not.toHaveProperty('sentence');
      }
      expect(
        plainStatements.some((s) => /generate_series|routing_rules|custom_fields/.test(s.text)),
      ).toBe(false);
      measured.statements.length = 0;
      const full = await db.tenant(ws, (tx) => listSegments(tx, { limit }));
      expect(measured.statements).toHaveLength(plainStatements.length);
      expect(measured.statements.filter((s) => s.text.includes('generate_series'))).toHaveLength(1);
      for (const segment of full.segments) {
        expect(segment.sizeHistory).toHaveLength(1);
        expect(segment.sentence).toBe('Added by hand');
        expect(segment.usedBy).toEqual({ routingRules: 0, sinks: [], reports: 0 });
      }
    }
  });

  it('counts weekly intervals once, excludes staff, caps at 12 Monday UTC points and omits pre-creation weeks', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`set local timezone = 'Pacific/Honolulu'`);
      const connection = await seedConnection(tx);
      const person = await seedIdentity(tx, connection);
      const staff = await seedIdentity(tx, connection);
      await tagMember(tx, { memberId: staff.memberId, tag: 'team' });
      const segment = await createSegment(tx, { name: 'History' });
      const young = await createSegment(tx, { name: 'Young' });
      await tx.execute(sql`
        update segments set created_at = date_trunc('week', now() at time zone 'UTC') at time zone 'UTC' - interval '20 weeks'
        where id = ${segment.id}::uuid
      `);
      // A promotion at Monday is still one person at the preceding week end.
      await tx.execute(sql`
        insert into segment_memberships(segment_id, member_id, entered_at, left_at, kind)
        values (${segment.id}::uuid, ${person.memberId}::uuid,
          date_trunc('week', now() at time zone 'UTC') at time zone 'UTC' - interval '3 weeks',
          date_trunc('week', now() at time zone 'UTC') at time zone 'UTC', 'filter')
      `);
      await tx.execute(sql`
        insert into segment_memberships(segment_id, member_id, entered_at, kind)
        values (${segment.id}::uuid, ${person.memberId}::uuid,
          date_trunc('week', now() at time zone 'UTC') at time zone 'UTC', 'explicit'),
          (${segment.id}::uuid, ${staff.memberId}::uuid,
          date_trunc('week', now() at time zone 'UTC') at time zone 'UTC' - interval '3 weeks', 'filter')
      `);
      const page = await listSegments(tx);
      const row = page.segments.find((s) => s.id === segment.id);
      if (!row) throw new Error('missing segment');
      const status = await segmentStatus(tx, segment.id);
      expect(row).toMatchObject({
        memberCount: 1,
        teamExcluded: 1,
        sentence: 'Added by hand',
        usedBy: { routingRules: 0, sinks: [], reports: 0 },
      });
      expect(row.sizeHistory).toHaveLength(12);
      expect(row.sizeHistory.map((p) => new Date(p.weekStart).getUTCDay())).toEqual(
        Array(12).fill(1),
      );
      expect(row.sizeHistory.slice(-4).map((p) => p.memberCount)).toEqual([1, 1, 1, 1]);
      expect(row.sizeHistory.slice(0, -4).every((p) => p.memberCount === 0)).toBe(true);
      expect(status.sizeHistory).toEqual(row.sizeHistory);
      expect(status.teamExcluded).toBe(1);
      expect(page.segments.find((s) => s.id === young.id)?.sizeHistory).toHaveLength(1);
      expect((await listSegments(tx, { query: 'Young', limit: 1 })).segments).toHaveLength(1);
    });
  });

  it('shares exact reference predicates with all three lists, before pagination, with tenant isolation', async () => {
    const ws = await seedWorkspace(t.system);
    const other = await seedWorkspace(t.system);
    const segmentId = await t.db.tenant(ws, async (tx) => {
      const segment = await createSegment(tx, { name: 'Champions' });
      const slack = await seedConnection(tx, 'slack');
      const [hubspotRow, salesforceRow] = await tx
        .insert(schema.connections)
        .values([
          { kind: 'generic', name: 'HubSpot', config: { connector: 'piece:hubspot' } },
          { kind: 'generic', name: 'Salesforce', config: { connector: 'piece:salesforce' } },
        ])
        .returning({ id: schema.connections.id });
      if (!hubspotRow || !salesforceRow) throw new Error('missing connection');
      const hubspot = hubspotRow.id;
      const salesforce = salesforceRow.id;
      // Accepted UUID casing must also work for already-persisted direct references.
      const uppercase = await createSink(tx, {
        name: 'Uppercase direct',
        connectionId: hubspot,
        mapping: 'hubspot',
        filter: { segmentId: segment.id.toUpperCase() },
      });
      expect(uppercase.filter.segmentId).toBe(segment.id.toUpperCase());
      expect((await listSinks(tx, { segment: segment.id })).sinks.map((s) => s.id)).toEqual([
        uppercase.id,
      ]);
      const ref = { field: 'contact.segments', op: 'none_of', value: [segment.id, segment.id] };
      for (const [name, filter, direct, deleted] of [
        ['A unrelated', { tags: [segment.id] }, false, false],
        ['B direct', { segment: segment.id }, true, false],
        ['C direct', { segment: segment.id }, true, false],
        ['D direct', { segment: segment.id }, true, false],
        ['E archived', { segment: segment.id }, true, true],
      ] as const) {
        await tx.insert(schema.routingRules).values({
          name,
          filter,
          sourceKind: direct ? null : 'github',
          segmentId: direct ? segment.id : null,
          eventTypes: direct ? ['segment.entered'] : [],
          destinationConnectionId: slack,
          destinationChannelId: 'C123',
          enabled: false,
          deletedAt: deleted ? new Date() : null,
        });
      }
      for (const [name, connectionId, filter, deleted] of [
        ['Direct', hubspot, { segmentId: segment.id }, false],
        ['Nested', hubspot, { filter: { any: [ref, { ...ref, value: ['CHAMPIONS'] }] } }, false],
        // Older rows predate canonicalization on save.
        ['Legacy ID', hubspot, { filter: { ...ref, value: [segment.id.toUpperCase()] } }, false],
        ['Legacy name', hubspot, { filter: { ...ref, value: ['\tCHAMPIONS\u00a0'] } }, false],
        ['Other name', hubspot, { filter: { ...ref, value: ['Champions League'] } }, false],
        ['Salesforce', salesforce, { filter: { not: ref } }, false],
        ['Archived', hubspot, { segmentId: segment.id }, true],
        [
          'Unrelated',
          hubspot,
          { filter: { field: 'contact.tags', op: 'any_of', value: [segment.id] } },
          false,
        ],
      ] as const) {
        await tx.insert(schema.sinks).values({
          name,
          connectionId,
          kind: 'crm',
          mapping: 'hubspot',
          filter,
          deletedAt: deleted ? new Date() : null,
        });
      }
      await tx.insert(schema.reports).values([
        { name: 'Exact', sql: 'select 1', params: { 1: segment.id }, createdBy: 'test' },
        {
          name: 'Substring',
          sql: 'select 1',
          params: { 1: `prefix:${segment.id}` },
          createdBy: 'test',
        },
        { name: 'SQL only', sql: `select '${segment.id}'`, createdBy: 'test' },
        {
          name: 'Archived',
          sql: 'select 1',
          params: { 1: segment.id },
          createdBy: 'test',
          deletedAt: new Date(),
        },
      ]);
      const status = await segmentStatus(tx, 'champions');
      expect(status.usedBy).toEqual({
        routingRules: 3,
        sinks: [
          { kind: 'piece:hubspot', label: 'HubSpot', count: 5 },
          { kind: 'piece:salesforce', label: 'Salesforce', count: 1 },
        ],
        reports: 1,
      });
      const rules = await listRoutingRules(tx, { segment: 'CHAMPIONS', limit: 1 });
      expect(rules.total).toBe(3);
      expect(rules.rules[0]?.name).toBe('B direct');
      expect(rules.nextCursor).toBeDefined();
      if (!rules.nextCursor) throw new Error('missing rule cursor');
      expect(
        (await listRoutingRules(tx, { segment: segment.id, cursor: rules.nextCursor })).rules,
      ).toHaveLength(2);
      const sinks = await listSinks(tx, { segment: 'Champions', limit: 1 });
      expect(sinks.sinks).toHaveLength(1);
      if (!sinks.nextCursor) throw new Error('missing sink cursor');
      const rest = await listSinks(tx, { segment: segment.id, cursor: sinks.nextCursor });
      expect([...sinks.sinks, ...rest.sinks].map((s) => s.name).sort()).toEqual([
        'Direct',
        'Legacy ID',
        'Legacy name',
        'Nested',
        'Salesforce',
        'Uppercase direct',
      ]);
      expect((await listReports(tx, { segment: segment.id })).reports.map((r) => r.name)).toEqual([
        'Exact',
      ]);
      expect((await listSegments(tx)).segments[0]?.usedBy).toEqual(status.usedBy);
      return segment.id;
    });
    await t.db.tenant(other, async (tx) => {
      const sameName = await createSegment(tx, { name: 'Champions' });
      expect((await segmentStatus(tx, sameName.id)).usedBy).toEqual({
        routingRules: 0,
        sinks: [],
        reports: 0,
      });
      expect((await listReports(tx, { segment: sameName.id })).reports).toEqual([]);
    });
    for (const read of [listRoutingRules, listSinks, listReports]) {
      await expect(
        t.db.tenant(other, async (tx) => {
          await read(tx, { segment: segmentId });
        }),
      ).rejects.toThrow();
    }
  });

  it('previews community and everyone with the saved sentence, organisation survivorship and no addresses', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const person = await seedIdentity(tx, connection);
      const staff = await seedIdentity(tx, connection);
      await tagMember(tx, { memberId: staff.memberId, tag: 'team' });
      await tx.insert(schema.memberProfiles).values({
        memberId: person.memberId,
        attrs: { name: 'Ada', email: 'private@example.test' },
      });
      const orgs = await tx
        .insert(schema.organisations)
        .values([
          { key: 'github:huge', kind: 'github_org', name: 'Huge', memberCount: 100 },
          { key: 'domain:ada.test', kind: 'email_domain', name: 'Ada Ltd', memberCount: 1 },
        ])
        .returning();
      await tx.insert(schema.organisationMembers).values(
        orgs.map((org) => ({
          organisationId: org.id,
          memberId: person.memberId,
        })),
      );
      const filter = { field: 'contact.identity_count', op: 'gte', value: 1 } as const;
      const segment = await createSegment(tx, { name: 'Accounts', definition: { filter } });
      const status = await segmentStatus(tx, segment.id);
      const preview = await previewSegment(tx, { filter });
      expect(preview).toMatchObject({
        count: 1,
        teamExcluded: 1,
        sentence: 'People with 1 or more linked accounts',
      });
      expect(preview.sentence).toBe(status.sentence);
      expect(preview.count).toBe(status.memberCount);
      expect(preview.sample[0]?.organisation).toMatchObject({
        key: 'domain:ada.test',
        name: 'Ada Ltd',
      });
      expect(JSON.stringify(preview)).not.toContain('private@example.test');
      expect(await previewSegment(tx, { filter }, { team: false })).toEqual(preview);
      const everyone = await previewSegment(tx, { filter }, { team: true });
      expect(everyone.count).toBe(2);
      expect(everyone).not.toHaveProperty('teamExcluded');
      const team = await previewSegment(tx, {
        filter: { field: 'contact.is_team', op: 'is', value: true },
      });
      expect(team).toMatchObject({ count: 0, teamExcluded: 1, sample: [] });
      const explicit = await createSegment(tx, { name: 'Handpicked' });
      await addToSegment(tx, {
        segment: explicit.id,
        memberIds: [person.memberId, staff.memberId],
      });
      expect(await segmentStatus(tx, explicit.id)).toMatchObject({
        memberCount: 1,
        teamExcluded: 1,
        sentence: 'Added by hand',
      });
      const reference = await createSegment(tx, {
        name: 'Reference',
        definition: {
          filter: { field: 'contact.segments', op: 'any_of', value: [explicit.id] },
        },
      });
      await updateSegment(tx, { segment: explicit.id, name: 'Renamed' });
      expect((await segmentStatus(tx, reference.id)).sentence).toContain('Renamed');
      await tx
        .update(schema.segments)
        .set({ refreshQueuedAt: new Date(), evaluatedAt: null, refreshPagesDone: 0 })
        .where(eq(schema.segments.id, segment.id));
      expect((await segmentStatus(tx, segment.id)).refresh).toMatchObject({
        state: 'queued',
        since: expect.any(String),
      });
      await tx
        .update(schema.segments)
        .set({ refreshPagesDone: 1 })
        .where(eq(schema.segments.id, segment.id));
      expect((await listSegments(tx, { query: 'Accounts' })).segments[0]?.refresh).toMatchObject({
        state: 'running',
        since: expect.any(String),
      });
    });
  });
});

it('retains PR #114 progress and leaves unknown or idle state unstated', () => {
  expect(segmentRefreshState({ definition: {}, statuses: [] })).toEqual({
    inProgress: false,
    queuedAt: null,
    pagesDone: 0,
  });
  expect(segmentRefreshState({ definition: { filter: {} }, statuses: [] })).toEqual({
    inProgress: true,
    queuedAt: null,
    pagesDone: 0,
  });
});
