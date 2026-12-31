/**
 * The read half of the compatibility layer: finding a contact, what the contact
 * object says, and the erasure behind `DELETE /user/{email}`.
 *
 * The lookups are the part worth testing hard, because their model and ours
 * disagree in a way a client can see. They have one contact per email; we have
 * a member made of identities, and two people can legitimately carry the same
 * pushed address until somebody decides. The documented response is an array,
 * so that disagreement is expressible — and this suite is what proves we
 * express it rather than picking one and hoping.
 */
import { link, schema } from '@ocmgr/db';
import { ingest, recomputeProfiles, redactMember } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  linkMeta,
  memberOf,
  seedConnection,
  seedIdentity,
  seedIngestRun,
} from '../../../packages/db/test/harness.js';
import type { Contact } from '../src/compat/contact.js';
import { type ApiHarness, apiHarness, databaseUrl, PUBLIC_URL, post } from './harness.js';

const SOURCE = '/community/v1/source/700/user';
const ACTIVITY = '/community/v1/source/700/activity';

describe.skipIf(databaseUrl() === null)('finding a contact', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
    await h.request(
      SOURCE,
      post({
        id: 'ada',
        fullName: 'Ada Lovelace',
        username: 'ada',
        email: 'Ada@Example.com',
        bio: 'Analytical engines.',
        avatarUrl: 'https://example.com/ada.png',
        companyName: 'Analytical Engines',
        titleAtCompany: 'Countess',
        city: 'London',
        country: 'United Kingdom',
        github: { type: 'handle', value: 'AdaL' },
        twitter: { type: 'handle', value: '@ada' },
        linkedin: { type: 'handle', value: 'in/adalovelace' },
        discord: { type: 'username', username: 'ada', discriminator: 1234 },
        externalProfiles: [{ url: 'https://ada.example' }],
        tags: [
          { type: 'name', name: 'champion' },
          { type: 'name', name: 'speaker' },
        ],
        customFields: [{ id: 12345, value: { type: 'string', value: 'Python' } }],
      }),
    );
    await h.request(
      ACTIVITY,
      post({
        id: 'a1',
        activityType: 'created_post',
        user: { id: 'ada' },
        timestamp: '2026-08-01T00:00:00.000Z',
      }),
    );
    await h.request(
      ACTIVITY,
      post({
        id: 'a2',
        activityType: 'replied',
        user: { id: 'ada' },
        timestamp: '2026-09-01T00:00:00.000Z',
      }),
    );
  });
  afterAll(async () => {
    await h?.close();
  });

  it('renders the documented contact shape, with our own member URL', async () => {
    const [contact] = (await h.json('/community/v1/members?email=ada@example.com')) as Contact[];
    expect(contact).toMatchObject({
      fullName: 'Ada Lovelace',
      bio: 'Analytical engines.',
      avatar: 'https://example.com/ada.png',
      organization: 'Analytical Engines',
      title: 'Countess',
      github: 'AdaL',
      twitter: 'ada',
      linkedin: 'in/adalovelace',
      discord: 'ada#1234',
      location: { city: 'London', country: 'United Kingdom' },
      activities_count: 2,
      segments: [],
    });
    expect(contact?.member_tags.sort()).toEqual(['champion', 'speaker']);
    expect(contact?.custom_fields).toEqual([{ name: '12345', type: 'string', value: 'Python' }]);
    // The field name is theirs; the URL is ours, because pointing it at
    // commonroom.io would be a lie and pointing it nowhere breaks the one link
    // a person actually clicks.
    expect(contact?.common_room_member_url).toBe(`${PUBLIC_URL}/members/${contact?.member_id}`);
    expect(contact?.first_seen).toBe('2026-08-01T00:00:00.000Z');
    expect(contact?.last_active).toBe('2026-09-01T00:00:00.000Z');
  });

  it('matches an address however it was cased or dotted', async () => {
    for (const query of ['ada@example.com', 'ADA@EXAMPLE.COM', 'Ada@Example.com']) {
      const res = await h.request(`/community/v1/members?email=${encodeURIComponent(query)}`);
      expect(res.status, query).toBe(200);
    }
  });

  it('resolves email and social inputs to IDs without returning profile fields', async () => {
    const [contact] = (await h.json('/community/v1/members?email=ada@example.com')) as Contact[];
    expect(contact?.member_id).toEqual(expect.any(String));
    for (const lookup of ['email=ada@example.com', 'github=AdaL']) {
      expect(await h.json(`/community/v1/members/ids?${lookup}`)).toEqual([
        { member_id: contact?.member_id },
      ]);
    }
    expect(await h.json('/community/v1/members/ids?github=missing-fixture')).toEqual([]);
  });

  it('finds a contact by each social, however the caller writes the handle', async () => {
    const cases: [string, string][] = [
      ['github', 'AdaL'],
      ['github', 'adal'],
      ['twitter', '@ada'],
      ['twitter', 'ada'],
      ['linkedin', 'in/adalovelace'],
      ['linkedin', 'adalovelace'],
      ['discord', 'ada#1234'],
    ];
    for (const [key, value] of cases) {
      const res = await h.request(`/community/v1/members?${key}=${encodeURIComponent(value)}`);
      expect(res.status, `${key}=${value}`).toBe(200);
      const [contact] = (await res.json()) as Contact[];
      expect(contact?.fullName, `${key}=${value}`).toBe('Ada Lovelace');
    }
  });

  it('finds numeric GitHub logins across stored spellings and omits account IDs from contacts', async () => {
    const digits = '0012345';
    const cases = [
      { name: 'typed', source: 'discourse', ref: `github-login:${digits}`, isLogin: true },
      { name: 'legacy', source: 'csv', ref: `GitHub:${digits}`, isLogin: true },
      { name: 'ambiguous', source: 'discourse', ref: `github:${digits}`, isLogin: false },
      { name: 'linked', source: 'discourse', ref: `github-id:${digits}`, isLogin: false },
    ] as const;
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      for (const { name, source, ref } of cases) {
        const connectionId = await seedConnection(tx, source);
        const ingestRunId = await seedIngestRun(tx, connectionId);
        await ingest(tx, {
          connectionId,
          ingestRunId,
          activities: [],
          fragments: (
            [
              ['xref', ref],
              ['name', name],
              ['email', `${name}@compat.example`],
            ] as const
          ).map(([field, value]) => ({
            field,
            value,
            source,
            connectionId,
            ingestRunId,
            externalId: name,
            verified: false,
            observedAt: new Date().toISOString(),
          })),
        });
        const accounts = await tx
          .select({ memberId: schema.identities.memberId })
          .from(schema.identities)
          .where(eq(schema.identities.connectionId, connectionId));
        await recomputeProfiles(
          tx,
          accounts.map(({ memberId }) => memberId),
        );
      }
    });
    await h.request(
      SOURCE,
      post({
        id: 'pushed-numeric',
        fullName: 'pushed',
        github: { type: 'handle', value: `https://github.com/${digits}?tab=repositories` },
      }),
    );
    const unrelated = `https://forum.example.org/${digits}`;
    await h.request(
      SOURCE,
      post({
        id: 'unrelated',
        fullName: 'unrelated',
        github: { type: 'handle', value: unrelated },
      }),
    );
    expect(
      (await h.request(`/community/v1/members?github=${encodeURIComponent(unrelated)}`)).status,
    ).toBe(404);
    const contacts = (await h.json(`/community/v1/members?github=@${digits}`)) as Contact[];
    expect(contacts.map((contact) => contact.fullName).sort()).toEqual([
      'legacy',
      'pushed',
      'typed',
    ]);
    expect(contacts.map((contact) => contact.github)).toEqual([digits, digits, digits]);
    for (const { name, isLogin } of cases) {
      const [contact] = (await h.json(
        `/community/v1/members?email=${name}@compat.example`,
      )) as Contact[];
      expect(contact?.fullName).toBe(name);
      expect(contact?.github).toBe(isLogin ? digits : undefined);
    }
    const { data } = await h.json<{
      data: { name: string; profiles: { type: string; value: string }[] }[];
    }>('/api/v2/contacts?cols=profiles&limit=50');
    const profiles = new Map(data.map((contact) => [contact.name, contact.profiles]));
    for (const { name, isLogin } of [
      ...cases,
      { name: 'pushed', isLogin: true },
      { name: 'unrelated', isLogin: false },
    ]) {
      expect(profiles.get(name)).toEqual(isLogin ? [{ type: 'github', value: digits }] : []);
    }
    expect(profiles.get('Ada Lovelace')).toEqual(
      expect.arrayContaining([{ type: 'linkedin', value: 'in/adalovelace' }]),
    );
  });

  it('404s an unknown contact rather than returning an empty array', async () => {
    const res = await h.request('/community/v1/members?email=nobody@example.com');
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ reason: 'not-found' });
  });

  it('insists on exactly one lookup key', async () => {
    expect((await h.request('/community/v1/members')).status).toBe(400);
    expect((await h.request('/community/v1/members?email=a@b.com&github=x')).status).toBe(400);
    expect(
      (await h.request('/community/v1/members?email=ada@example.com&email=b@example.com')).status,
    ).toBe(400);
  });

  it('returns every member carrying the address, which is why the response is an array', async () => {
    const email = 'two@example.com';
    await h.request(SOURCE, post({ id: 'two-a', fullName: 'One Of Two', email }));
    await h.request(SOURCE, post({ id: 'two-b', fullName: 'Two Of Two', email }));
    const contacts = (await h.json(
      `/community/v1/members?email=${encodeURIComponent(email)}`,
    )) as Contact[];
    // Unverified pushed emails do not merge people (ADR 0008), so there really
    // are two contacts here, and saying so is more honest than picking one.
    expect(contacts).toHaveLength(2);
    expect(contacts.map((c) => c.fullName).sort()).toEqual(['One Of Two', 'Two Of Two']);
  });

  it('GET /user/{email} answers with an integer id and the uuid that works', async () => {
    const body = (await h.json('/community/v1/user/ada%40example.com')) as {
      id: number;
      member_id: string;
    }[];
    expect(body).toHaveLength(1);
    expect(Number.isInteger(body[0]?.id)).toBe(true);
    // Stable: the same member is the same number on a second call.
    const again = (await h.json('/community/v1/user/ada%40example.com')) as { id: number }[];
    expect(again[0]?.id).toBe(body[0]?.id);
    const contact = (await h.json('/community/v1/members?email=ada@example.com')) as Contact[];
    expect(body[0]?.member_id).toBe(contact[0]?.member_id);
  });

  it('api-token-status names the workspace and the key', async () => {
    const body = (await h.json('/community/v1/api-token-status')) as {
      jti: string;
      communityId: string;
      communityName: string;
    };
    expect(body.communityId).toBe(h.workspaceId);
    expect(body.communityName).toMatch(/^api-/);
    expect(body.jti).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe.skipIf(databaseUrl() === null)('DELETE /user/{email}', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
    await h.request(
      SOURCE,
      post({ id: 'gone', fullName: 'To Be Forgotten', email: 'gone@example.com', bio: 'Here.' }),
    );
    await h.request(
      ACTIVITY,
      post({
        id: 'g1',
        activityType: 'created_post',
        user: { id: 'gone' },
        content: { type: 'text', value: 'Something they said' },
      }),
    );
  });
  afterAll(async () => {
    await h?.close();
  });

  it('needs the admin scope: a push token cannot erase a community', async () => {
    const res = await h.request('/community/v1/user/gone%40example.com', { method: 'DELETE' });
    expect(res.status).toBe(403);
    const readOnly = await h.request('/community/v1/user/gone%40example.com', {
      method: 'DELETE',
      token: h.readToken,
    });
    expect(readOnly.status).toBe(403);
  });

  it('erases the values and keeps the structure, and says how much', async () => {
    const res = await h.request('/community/v1/user/gone%40example.com', {
      method: 'DELETE',
      token: h.adminToken,
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as {
      status: string;
      members: { member_id: string; observations: number; audit_id: string }[];
    };
    expect(body.status).toBe('success');
    expect(body.members).toHaveLength(1);
    expect(body.members[0]?.observations).toBeGreaterThan(0);

    const memberId = body.members[0]?.member_id as string;
    const state = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const observations = await tx.select().from(schema.observations);
      const events = await tx.select().from(schema.activityEvents);
      const [member] = await tx
        .select()
        .from(schema.members)
        .where(eq(schema.members.id, memberId));
      const tags = await tx.select().from(schema.memberTags);
      const values = await tx.select().from(schema.memberCustomValues);
      return { observations, events, member, attributes: [...tags, ...values] };
    });
    expect(state.observations.every((o) => o.value === null)).toBe(true);
    expect(state.events.every((e) => e.payload === null)).toBe(true);
    expect(state.attributes).toEqual([]);
    // Still a member, still an activity: erasure is not deletion.
    expect(state.member?.status).toBe('active');
    expect(state.events).toHaveLength(1);
    expect(state.events[0]?.type).toBe('created_post');

    // The audit trail outlives the erasure, so it must not name the person
    // the erasure was for: not in the reason, nor anywhere else on the row.
    const audit = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.auditEvents));
    expect(audit.some((row) => row.action === 'member.redacted')).toBe(true);
    expect(JSON.stringify(audit)).not.toContain('gone@example.com');
  });

  it('the contact is gone from every lookup afterwards', async () => {
    expect((await h.request('/community/v1/members?email=gone@example.com')).status).toBe(404);
    expect((await h.request('/community/v1/user/gone%40example.com')).status).toBe(404);
  });

  it('404s an address nobody has pushed', async () => {
    const res = await h.request('/community/v1/user/never%40example.com', {
      method: 'DELETE',
      token: h.adminToken,
    });
    expect(res.status).toBe(404);
  });
});

describe.skipIf(databaseUrl() === null)('path parameters are decoded once', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('a tag whose name carries a percent sign is found, not a 500', async () => {
    const created = await h.request(
      '/community/v1/tags',
      post({ name: '100% champion', entityTypes: ['contact'] }),
    );
    expect(created.status, await created.clone().text()).toBe(201);
    const res = await h.request(`/community/v1/tags/${encodeURIComponent('100% champion')}`);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(((await res.json()) as { name: string }).name).toBe('100% champion');
  });

  it('an address with a percent sign is a 404 when unknown, not a 500', async () => {
    const res = await h.request(`/community/v1/user/${encodeURIComponent('a%b@example.com')}`);
    expect(res.status, await res.clone().text()).toBe(404);
  });
});

describe.skipIf(databaseUrl() === null)('an erased person whose account moved', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('adds nothing to the count of the contact who holds the account now', async () => {
    const at = new Date('2026-08-01T00:00:00.000Z');
    const later = new Date('2026-09-01T00:00:00.000Z');
    const { erased, holder } = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const [first, second] = [
        await seedConnection(tx, 'github'),
        await seedConnection(tx, 'github'),
      ];
      // One GitHub account read by two connections, the second time merged into somebody else.
      const original = await seedIdentity(tx, first, { externalId: '100' });
      const twin = await seedIdentity(tx, second, { externalId: '100' });
      const other = await seedIdentity(tx, second, { externalId: '200' });
      await tx.insert(schema.observations).values({
        workspaceId: h.workspaceId,
        identityId: other.id,
        field: 'email',
        value: 'holder@example.com',
        valueNorm: 'holder@example.com',
        verified: true,
        observedAt: at,
        ingestRunId: await seedIngestRun(tx, second),
      });
      await link(tx, twin.id, other.id, linkMeta({ confidence: 0.99 }));
      await tx.insert(schema.activityEvents).values(
        [
          { identityId: twin.id, externalId: 'theirs', occurredAt: later },
          { identityId: other.id, externalId: 'mine', occurredAt: at },
        ].map((row) => ({
          ...row,
          workspaceId: h.workspaceId,
          connectionId: second,
          type: 'issue',
          payload: { title: 'T' },
        })),
      );
      await recomputeProfiles(tx, 'all');
      return { erased: original.memberId, holder: await memberOf(tx, other.id) };
    });
    const contact = async () => {
      const response = await h.request('/community/v1/members?email=holder@example.com');
      const [found] = (await response.json()) as Contact[];
      expect(found?.member_id).toBe(holder);
      return [found?.activities_count, found?.last_active];
    };
    expect(await contact()).toEqual([2, later.toISOString()]);
    await redactMember(h.t.db, h.workspaceId, { memberId: erased, reason: 'asked' });
    expect(await contact()).toEqual([1, at.toISOString()]);
  });
});
