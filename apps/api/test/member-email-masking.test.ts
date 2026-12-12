import { schema } from '@ocmgr/db';
import { exportReviewHtml, ingest, recomputeProfiles, recordCrmAssertions } from '@ocmgr/engine';
import { directContext, GetMemberOutput, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity, seedIngestRun } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('member email privacy', () => {
  let h: ApiHarness;
  let id: string;
  const email = 'grace.hopper@navy.mil';
  const internationalEmail = 'grace@例子.公司';
  const fields = 'profile,urls,masked_emails,provenance,custom';
  beforeAll(async () => {
    h = await apiHarness();
    const member = await h.json<{ memberId: string }>(
      '/community/v1/source/21/user',
      post({ id: `primary_email:${email}`, fullName: email, email, companyName: 'Navy' }),
    );
    id = member.memberId;
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .update(schema.memberProfiles)
        .set({
          attrs: sql`${schema.memberProfiles.attrs} || ${JSON.stringify({ handle: email, title: email, commit_email: [internationalEmail], bio: `Contact ${email}`, url: `mailto:${email}` })}::jsonb`,
        })
        .where(eq(schema.memberProfiles.memberId, id)),
    );
    await h.json(`/v1/members/${id}/custom-fields`, post({ field: 'contact_email', value: email }));
  });
  afterAll(async () => {
    await h?.close();
  });

  it('masks every review card field, the HTML review export and activity actor facts', async () => {
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const ingestRunId = await seedIngestRun(tx, connectionId);
      await ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: (
          [
            'name',
            'handle',
            'title',
            'bio',
            'company',
            'profile_url',
            'avatar_url',
            'location_city',
          ] as const
        ).map((field) => ({
          source: 'github' as const,
          connectionId,
          ingestRunId,
          externalId: 'privacy',
          verified: false,
          field,
          value: field.endsWith('_url') ? `https://example.com/${email}` : email,
          observedAt: new Date().toISOString(),
        })),
        activities: [
          {
            source: 'github',
            connectionId,
            ingestRunId,
            externalId: 'privacy-activity',
            identityExternalId: 'privacy',
            type: 'issue',
            occurredAt: new Date().toISOString(),
            payload: {},
          },
        ],
      });
      const [identity] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.connectionId, connectionId));
      if (!identity) throw new Error('Missing seeded identity');
      await recomputeProfiles(tx, [identity.memberId]);
      const other = await seedIdentity(tx, connectionId);
      const [aIdentityId, bIdentityId] = [identity.id, other.id].sort() as [string, string];
      await tx
        .insert(schema.reviewItems)
        .values({ aIdentityId, bIdentityId, score: 0.8, logit: 1.4, breakdown: {} });
    });
    for (const path of ['/v1/review', '/v1/activity?include=actor']) {
      const result = await h.json(path, { token: h.readToken });
      expect(JSON.stringify(result)).toContain('g***@navy.mil');
      expect(JSON.stringify(result)).not.toContain(email);
    }
    const html = await h.t.db.tenant(h.workspaceId, (tx) => exportReviewHtml(tx));
    expect(JSON.stringify(html)).not.toContain(email);
    expect((await h.request('/v1/review?unmask=emails', { token: h.readToken })).status).toBe(403);
    expect(JSON.stringify(await h.json('/v1/review?unmask=emails'))).toContain(email);
  });

  it('masks Unicode addresses outside email fields without changing stored values', async () => {
    const unicode = '用户@例子.公司';
    const result = await h.json<{ memberId: string }>(
      '/community/v1/source/22/user',
      post({ id: 'unicode', fullName: unicode, email: internationalEmail }),
    );
    await h.json(
      `/v1/members/${result.memberId}/custom-fields`,
      post({ field: 'contact', value: unicode }),
    );
    await h.json(
      `/v1/members/${result.memberId}/fragments`,
      post({
        source: 'manual',
        field: 'bio',
        value: `Contact ${unicode} or ${internationalEmail}`,
      }),
    );
    await h.json(
      `/v1/members/${result.memberId}/fragments`,
      post({ source: 'manual', field: 'url', value: `mailto:${unicode}` }),
    );
    const masked = await h.json(`/v1/members/${result.memberId}?fields=${fields}`, {
      token: h.readToken,
    });
    expect(JSON.stringify(masked)).not.toContain(unicode);
    expect(JSON.stringify(masked)).not.toContain(internationalEmail);
    expect(JSON.stringify(masked)).toContain('用***@例子.公司');
    const revealed = await h.json(`/v1/members/${result.memberId}?fields=${fields},emails`);
    expect(JSON.stringify(revealed)).toContain(unicode);
  });

  it('masks CRM facts and enforces explicit reveal in the shared handler', async () => {
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'piece:hubspot' } })
        .where(eq(schema.connections.id, connectionId));
      await seedIdentity(tx, connectionId, { externalId: 'id:123' });
      await recordCrmAssertions(tx, connectionId, [
        {
          source: 'hubspot',
          objectType: 'contact',
          externalId: '123',
          fetchedAt: new Date().toISOString(),
          sourceUpdatedAt: null,
          archived: false,
          properties: { email, bio: internationalEmail },
          propertySources: { email: { property: 'email', updatedAt: null, sourceType: email } },
          companyIds: [],
          missingProperties: [],
        },
      ]);
    });
    const url = '/v1/crm?includeData=true';
    for (const token of [h.readToken, h.token]) {
      const result = JSON.stringify(await h.json(url, { token }));
      expect(result).toContain('g***@navy.mil');
      expect(result).not.toContain(email);
      expect(result).not.toContain(internationalEmail);
    }
    expect((await h.request(`${url}&unmask=emails`, { token: h.readToken })).status).toBe(403);
    expect(JSON.stringify(await h.json(`${url}&unmask=emails`))).toContain(email);
    const ctx = directContext({ db: h.t.db, workspaceId: h.workspaceId, writeEnabled: false });
    expect(() =>
      TOOL_DEFINITIONS.list_crm_assertions.handler(ctx, {
        includeData: true,
        limit: 25,
        unmask: 'emails',
      }),
    ).toThrow('write scope');
  });

  it('masks the entire web projection, including profile, provenance and account labels', async () => {
    for (const token of [h.readToken, h.token]) {
      const response = await h.request(`/v1/members/${id}?fields=${fields}`, { token });
      expect(response.status).toBe(200);
      const data = GetMemberOutput.parse(await response.json());
      expect(data.emails).toEqual(['g***@navy.mil', 'g***@例子.公司']);
      expect(data.profile?.email).toEqual(['g***@navy.mil']);
      expect(data.provenance?.find((row) => row.field === 'email')?.value).toEqual([
        'g***@navy.mil',
      ]);
      expect(data.identities[0]?.externalId).toContain('g***@navy.mil');
      expect(data.customFields?.[0]?.value).toBe('g***@navy.mil');
      expect(data.urls).toContain('mailto:g***@navy.mil');
      expect(JSON.stringify(data)).not.toContain(email);
      expect(JSON.stringify(data)).not.toContain(internationalEmail);
    }
    const compact = await h.json<Record<string, unknown>>(`/v1/members/${id}`);
    expect(compact.emails).toBeUndefined();
    expect(JSON.stringify(compact)).not.toContain(email);
  });

  it('refuses a read-only reveal and permits write scope on the same endpoint', async () => {
    const url = `/v1/members/${id}?fields=emails,profile,provenance`;
    const refused = await h.request(url, { token: h.readToken });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    for (const token of [h.token, h.adminToken]) {
      const result = await h.json<{ emails: string[]; profile: { email: string[] } }>(url, {
        token,
      });
      expect(result.emails).toEqual([email, internationalEmail]);
      expect(result.profile.email).toEqual([email]);
    }
    // Asking for profile/provenance alone must not bypass the scope check.
    const profile = await h.json(`/v1/members/${id}?fields=profile,provenance`, {
      token: h.readToken,
    });
    expect(JSON.stringify(profile)).not.toContain(email);
  });

  it('enforces the same gate in the MCP handler before tenant work', () => {
    const ctx = directContext({ db: h.t.db, workspaceId: h.workspaceId, writeEnabled: false });
    expect(() => TOOL_DEFINITIONS.get_member.handler(ctx, { id, fields: ['emails'] })).toThrow(
      'write scope',
    );
  });

  it('masks organisation key people and keeps explicit exports whole', async () => {
    const member = await h.json<{ organisations: { id: string }[] }>(`/v1/members/${id}`);
    expect(member.organisations.length).toBeGreaterThan(0);
    const organisation = await h.json<{
      people: { name: string; handle: string; title: string }[];
    }>(`/v1/organisations/${member.organisations[0]?.id}`);
    expect(organisation.people[0]).toMatchObject({
      name: 'g***@navy.mil',
      handle: 'g***@navy.mil',
      title: 'g***@navy.mil',
    });
    expect(JSON.stringify(organisation.people)).not.toContain(email);
    expect((await h.request('/v1/export?format=json', { token: h.readToken })).status).toBe(403);
    const exported = await h.json('/v1/export?format=json');
    expect(JSON.stringify(exported)).toContain(email);
  });

  it('masks email-shaped member names in list and merge pickers', async () => {
    const page = await h.json('/v1/members?include=accounts,title');
    expect(JSON.stringify(page)).not.toContain(email);
    expect(JSON.stringify(page)).toContain('g***@navy.mil');
  });
});
