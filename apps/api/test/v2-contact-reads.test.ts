import { createApiKey, schema } from '@ocmgr/db';
import { addToSegment, createSegment, likeEscape, tagMember } from '@ocmgr/engine';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type SeededIdentity,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
} from '../../../packages/db/test/harness.js';
import { contactPage } from '../src/v2/contacts.js';
import { prefixed } from '../src/v2/envelope.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('v2 contact and activity reads', () => {
  let h: ApiHarness;
  let vanilla: SeededIdentity;
  let slack: SeededIdentity;
  let slackRun: string;

  beforeAll(async () => {
    h = await apiHarness();
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const vanillaConnection = await seedConnection(tx, 'vanilla');
      await tx
        .update(schema.connections)
        .set({ config: { trustEmailConfirmed: true } })
        .where(eq(schema.connections.id, vanillaConnection));
      const slackConnection = await seedConnection(tx, 'slack');
      vanilla = await seedIdentity(tx, vanillaConnection);
      slack = await seedIdentity(tx, slackConnection);
      const github = await seedIdentity(tx, await seedConnection(tx));
      const vanillaRun = await seedIngestRun(tx, vanillaConnection);
      slackRun = await seedIngestRun(tx, slackConnection);
      await tx.insert(schema.observations).values(
        [
          {
            identityId: vanilla.id,
            ingestRunId: vanillaRun,
            value: 'forum@example.test',
            valueNorm: 'forum@example.test',
          },
          {
            identityId: slack.id,
            ingestRunId: slackRun,
            value: 'export@example.test',
            valueNorm: 'export@example.test',
          },
        ].map((row) => ({
          ...row,
          field: 'email' as const,
          verified: true,
          observedAt: new Date('2026-02-01Z'),
        })),
      );
      await tx.insert(schema.memberProfiles).values([
        { memberId: vanilla.memberId, attrs: { handle: ['Zulu', 'Alpha'] } },
        { memberId: slack.memberId, attrs: { name: 'Ada' } },
        { memberId: github.memberId, attrs: { name: ['Mona', 'Zora'] } },
      ]);
      for (const fraction of ['000001', '000002', '000003']) {
        await tx.insert(schema.activityEvents).values({
          identityId: slack.id,
          connectionId: slackConnection,
          externalId: fraction,
          type: 'message',
          occurredAt: sql`${`2026-02-01T00:00:00.${fraction}Z`}::timestamptz`,
        });
      }
    });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('preserves the original v2 search predicate for public text and ordinary whole emails', async () => {
    const workspace = await seedWorkspace(h.t.system);
    await h.t.db.tenant(workspace, async (tx) => {
      const connection = await seedConnection(tx);
      for (const attrs of [
        { name: 'name%literal' },
        { name: 'name_literal' },
        { name: 'name\\literal' },
        { handle: ['currenthandle'] },
        { name: ['Ada Lovelace', 'Augusta'], handle: 'countess', company: 'Analytical Engines' },
        { email: ['emailonly@legacy.test'] },
        {},
      ]) {
        const identity = await seedIdentity(tx, connection);
        await tx.execute(sql`insert into member_profiles(member_id,attrs,why)
          values (${identity.memberId}::uuid, ${JSON.stringify(attrs)}::jsonb,
            '{"handle":{"considered":[{"value":"formerhandle","lost_on":"priority"}]}}'::jsonb)`);
      }
      for (const query of [
        'n',
        'na',
        '%',
        '_',
        '\\',
        'currenthandle',
        'renthand',
        'Augusta',
        'countess',
        'Engines',
        'Ada Engines',
        'Analyt',
        'emailonly@legacy.test',
        'legacy.test',
        'formerhandle',
      ]) {
        const like = `%${likeEscape(query)}%`;
        const before = (
          await tx.execute<{ id: string }>(sql`select m.id
          from members m left join member_profiles p on p.member_id=m.id
          where m.status='active' and (p.search @@ plainto_tsquery('simple', ${query})
            or p.attrs->>'name' ilike ${like} or p.attrs->>'handle' ilike ${like})
          order by m.id`)
        ).rows.map((r) => prefixed('contact', r.id));
        const page = await contactPage(tx, {
          query,
          limit: 50,
          direction: 'asc',
          offset: 0,
          cols: new Set(),
          wantsRecordCount: true,
          publicUrl: 'https://example.test',
        });
        expect(page.recordCount, query).toBe(before.length);
        expect(page.contacts.map((contact) => contact.id).sort(), query).toEqual(before);
        if (query === 'emailonly@legacy.test') expect(before).toHaveLength(1);
        if (query === 'formerhandle') expect(before).toEqual([]);
      }
    });
  });

  it('matches an email address only whole, like every other member search', async () => {
    const workspace = await seedWorkspace(h.t.system);
    await h.t.db.tenant(workspace, async (tx) => {
      const identity = await seedIdentity(tx, await seedConnection(tx));
      await tx.insert(schema.memberProfiles).values({
        memberId: identity.memberId,
        attrs: {
          name: 'Grace',
          email: ['grace.hopper+news@navy.test', "o'brien@navy.test", 'a_b%z@navy.test'],
        },
      });
      const scalar = await seedIdentity(tx, identity.connectionId);
      await tx.insert(schema.memberProfiles).values({
        memberId: scalar.memberId,
        attrs: { email: 'legacy+whole@navy.test' },
      });
      const found = (query: string) =>
        contactPage(tx, {
          query,
          limit: 1,
          direction: 'asc',
          offset: 0,
          cols: new Set(),
          wantsRecordCount: true,
          publicUrl: 'https://example.test',
        });
      // Fragments the text parser splits out of an address are not a search.
      for (const fragment of [
        'grace.hopper',
        'news@navy.test',
        'brien@navy.test',
        'navy.test',
        'whole@navy.test',
        '%@navy.test',
        'a_b%@navy.test',
        'Grace news@navy.test',
      ])
        expect(await found(fragment), fragment).toEqual({
          contacts: [],
          recordCount: 0,
          hasMore: false,
        });
      for (const query of [
        ' GRACE.HOPPER+NEWS@navy.test ',
        "O'BRIEN@NAVY.TEST",
        'a_b%z@navy.test',
        'grace',
        'LEGACY+WHOLE@NAVY.TEST',
      ]) {
        const page = await found(query);
        expect(page.recordCount, query).toBe(1);
        expect(page.hasMore, query).toBe(false);
        expect(
          page.contacts.map((contact) => contact.id),
          query,
        ).toEqual([
          prefixed('contact', query.startsWith('LEGACY') ? scalar.memberId : identity.memberId),
        ]);
      }
    });
  });

  it('paginates and counts public search matches including staff, excluding email-only fragments', async () => {
    const workspace = await seedWorkspace(h.t.system);
    const key = await h.t.db.tenant(workspace, async (tx) => {
      const connection = await seedConnection(tx);
      for (const name of ['Harbor Ada', 'Harbor Grace', 'Harbor Zed', 'Other']) {
        const identity = await seedIdentity(tx, connection);
        await tx.insert(schema.memberProfiles).values({
          memberId: identity.memberId,
          attrs: { name, email: ['harbor+private@navy.test'] },
        });
        // V2 lists all contacts, including staff; only headline community counts exclude them.
        if (name === 'Harbor Zed')
          await tagMember(tx, { memberId: identity.memberId, tag: 'team' });
      }
      return createApiKey(tx, {
        name: 'search-reader',
        scopes: ['read'],
        createdBy: { type: 'user' },
      });
    });
    type Page = {
      data: { id: string; name: string }[];
      meta: { recordCount: number; nextCursor: string | null };
    };
    for (const direction of ['asc', 'desc']) {
      const path = `/api/v2/contacts?query=Harbor&cols=recordCount&sort=name&direction=${direction}&limit=2`;
      const first = await h.json<Page>(path, { token: key.token });
      expect(first.data).toHaveLength(2);
      expect(first.meta).toMatchObject({ recordCount: 3, nextCursor: expect.any(String) });
      const last = await h.json<Page>(`${path}&cursor=${first.meta.nextCursor}`, {
        token: key.token,
      });
      expect(last.data).toHaveLength(1);
      expect(last.meta).toEqual({ recordCount: 3, nextCursor: null });
      const expected = ['Harbor Ada', 'Harbor Grace', 'Harbor Zed'];
      if (direction === 'desc') expected.reverse();
      expect([...first.data, ...last.data].map((contact) => contact.name)).toEqual(expected);
      expect(new Set([...first.data, ...last.data].map((contact) => contact.id)).size).toBe(3);
    }
  });

  it('applies organisation membership before counting, paginating or intersecting with a segment', async () => {
    const { org, segment } = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const [org] = await tx
        .insert(schema.organisations)
        .values({ key: 'domain:company.test', name: 'Company', kind: 'email_domain' })
        .returning();
      if (!org) throw new Error('missing organisation');
      const members = await tx.select({ id: schema.members.id }).from(schema.members);
      await tx.insert(schema.organisationMembers).values(
        members.map(({ id }) => ({
          organisationId: org.id,
          memberId: id,
          erasurePending: id !== slack.memberId && id !== vanilla.memberId,
        })),
      );
      const segment = await createSegment(tx, { name: 'Selected' });
      await addToSegment(tx, { segment: segment.id, memberIds: [slack.memberId] });
      return { org, segment };
    });
    type Page = {
      data: { name: string }[];
      meta: { recordCount: number; nextCursor: string | null };
    };
    const list = (organizationId: string, query: Record<string, string> = {}) =>
      h.json<Page>(
        `/api/v2/contacts?${new URLSearchParams({ organizationId, cols: 'recordCount', limit: '1', sort: 'name', ...query })}`,
      );
    for (const ref of [org.id, `o_${org.id}`, org.key.toUpperCase(), `o_${org.key}`]) {
      const first = await list(ref);
      expect(first.data.map((row) => row.name)).toEqual(['Ada']);
      expect(first.meta).toMatchObject({ recordCount: 2, nextCursor: expect.any(String) });
      const last = await list(ref, { cursor: first.meta.nextCursor as string });
      expect(last).toMatchObject({
        data: [{ name: 'Zulu' }],
        meta: { recordCount: 2, nextCursor: null },
      });
    }
    expect(await list(org.key, { segmentId: `s_${segment.id}` })).toMatchObject({
      data: [{ name: 'Ada' }],
      meta: { recordCount: 1, nextCursor: null },
    });
    expect(await list('domain:missing.test')).toMatchObject({
      data: [],
      meta: { recordCount: 0, nextCursor: null },
    });
  });

  it.each(['contacts', 'activities'])(
    'declines lightFilter on %s before returning any rows',
    async (kind) => {
      const path = `/api/v2/${kind}?lightFilter=`;
      for (const malformed of ['', '{', 'null', '{"type":"and","clauses":[]}']) {
        const response = await h.request(path + encodeURIComponent(malformed));
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          success: false,
          error: { code: 'invalid_parameters' },
        });
      }
      const clause =
        kind === 'contacts'
          ? { type: 'stringFilter', field: 'fullName', params: { op: 'eq', value: 'Nobody' } }
          : {
              type: 'stringListFilter',
              field: 'activityType',
              params: { op: 'any', value: ['SlackPost'] },
            };
      const response = await h.request(
        path + encodeURIComponent(JSON.stringify({ type: 'and', clauses: [clause] })),
      );
      expect(response.status).toBe(501);
      expect(await response.json()).toMatchObject({ success: false, reason: 'not-implemented' });
    },
  );

  it('sorts the rendered contact names and handles across page boundaries', async () => {
    type Page = { data: { name: string }[]; meta: { nextCursor: string | null } };
    for (const [direction, expected] of [
      ['asc', ['Ada', 'Mona', 'Zulu']],
      ['desc', ['Zulu', 'Mona', 'Ada']],
    ] as const) {
      const url = `/api/v2/contacts?sort=name&direction=${direction}&limit=2`;
      const first = await h.json<Page>(url);
      const last = await h.json<Page>(`${url}&cursor=${first.meta.nextCursor}`);
      expect([...first.data, ...last.data].map((row) => row.name)).toEqual(expected);
      expect(last.meta.nextCursor).toBeNull();
    }
  });

  it('withholds email from read scope and coalesces write-scope reveals', async () => {
    const list = '/api/v2/contacts?cols=primaryEmail';
    const one = `/api/v2/contacts/c_${vanilla.memberId}?cols=primaryEmail`;
    for (const url of [list, one]) {
      const result = await h.json(url, { token: h.readToken });
      expect(JSON.stringify(result)).not.toContain('forum@example.test');
      expect(JSON.stringify(result)).toContain('"primaryEmail":null');
    }
    const page = await h.json<{ data: { primaryEmail: string | null }[] }>(list);
    expect(page.data.map((row) => row.primaryEmail)).toContain('forum@example.test');
    await h.json(one);
    expect(await h.json(one, { token: h.adminToken })).toMatchObject({
      data: { primaryEmail: 'forum@example.test' },
    });
    const audit = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.emails_revealed')),
    );
    expect(audit).toHaveLength(2);
    expect(audit[0]?.subjects).toMatchObject({
      memberIds: expect.arrayContaining([vanilla.memberId]),
    });
    expect(audit[0]?.after).toMatchObject({ surface: 'rest' });
  });

  it('uses current source verification on lists and single contacts, including after opting in', async () => {
    const single = async (id: string) =>
      (
        await h.json<{ data: { primaryEmail: string | null } }>(
          `/api/v2/contacts/c_${id}?cols=primaryEmail`,
        )
      ).data.primaryEmail;
    expect(await single(vanilla.memberId)).toBe('forum@example.test');
    expect(await single(slack.memberId)).toBe('export@example.test');
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      await tx
        .update(schema.connections)
        .set({ config: { trustEmailConfirmed: false } })
        .where(eq(schema.connections.id, vanilla.connectionId));
      await tx.insert(schema.observations).values({
        identityId: slack.id,
        ingestRunId: slackRun,
        field: 'email',
        value: 'export@example.test',
        valueNorm: 'export@example.test',
        verified: false,
        observedAt: new Date('2026-02-02Z'),
      });
    });
    const page = await h.json<{ data: { primaryEmail: string | null }[] }>(
      '/api/v2/contacts?cols=primaryEmail',
    );
    expect(page.data.map((row) => row.primaryEmail)).toEqual([null, null, null]);
    expect(await single(vanilla.memberId)).toBeNull();
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      await tx
        .insert(schema.workspaceSettings)
        .values({ privacy: { v2UnverifiedEmails: true } })
        .onConflictDoUpdate({
          target: schema.workspaceSettings.workspaceId,
          set: { privacy: { v2UnverifiedEmails: true } },
        });
      const connectionId = await seedConnection(tx);
      const identity = await tx
        .insert(schema.identities)
        .values({
          connectionId,
          sourceKind: 'github',
          externalId: 'other',
          memberId: vanilla.memberId,
        })
        .returning({ id: schema.identities.id });
      if (!identity[0]) throw new Error('missing linked identity');
      await tx.insert(schema.observations).values({
        identityId: identity[0].id,
        ingestRunId: await seedIngestRun(tx, connectionId),
        field: 'email',
        value: 'trusted@example.test',
        valueNorm: 'trusted@example.test',
        verified: true,
        observedAt: new Date('2026-01-01Z'),
      });
    });
    expect(await single(slack.memberId)).toBe('export@example.test');
    expect(await single(vanilla.memberId)).toBe('trusted@example.test');
  });

  it('retains inclusive microsecond activity bounds, validates days and accepts legacy dates', async () => {
    type Activity = { id: string; activityTime: string; type: string };
    const activities = async (startDate: string, endDate: string) =>
      h.json<{
        data: Activity[];
        meta: { recordCount: number };
      }>(`/api/v2/activities?${new URLSearchParams({ startDate, endDate, cols: 'recordCount' })}`);
    const full = await activities('February 1, 2026', '2026-02-02');
    expect(full.data.map((row) => row.activityTime)).toEqual(
      ['000001', '000002', '000003'].map((us) => `2026-02-01T00:00:00.${us}Z`),
    );
    const event = full.data[1];
    if (!event) throw new Error('missing middle activity');
    expect((await activities(event.activityTime, event.activityTime)).data).toEqual([event]);
    expect(
      (await activities('2026-02-01T00:00:00.0000011Z', '2026-02-01T00:00:00.0000029Z')).data,
    ).toEqual([event]);
    expect((await h.json<{ data: Activity }>(`/api/v2/activities/${event.id}`)).data).toEqual(
      event,
    );
    const contact = await h.json<{ data: { recentActivities: Activity[] } }>(
      `/api/v2/contacts/c_${slack.memberId}?cols=recentActivities`,
    );
    expect(contact.data.recentActivities).toEqual([...full.data].reverse());
    const middle = await activities(
      '+002026-02-01T01:00:00.000002+01:00',
      '2026-02-01T00:00:00.000002Z',
    );
    expect(middle.data).toEqual([full.data[1]]);
    expect(middle.meta.recordCount).toBe(1);
    for (const field of ['startDate', 'endDate']) {
      expect((await h.request(`/api/v2/activities?${field}=2026-02-30T00:00:00Z`)).status).toBe(
        400,
      );
    }
  });
});
