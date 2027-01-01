/**
 * What a pushed user and activity actually become in the graph.
 *
 * The contract test proves the shapes; this proves the semantics, and the
 * semantics are where a compatibility layer usually goes wrong. Four claims,
 * each of which would be a real bug if it broke:
 *
 * - re-posting the same body writes nothing new (a Zapier zap fires twice);
 * - a pushed email is an *unverified* claim, so it cannot silently merge two
 *   people (ADR 0008 — the "dumb upload" complaint the product exists to fix) —
 *   unless the workspace has marked the connection trusted, which is the one
 *   dial that changes it;
 * - message text is discarded on the way in (ADR 0007), while the references in
 *   it are kept;
 * - a tag or custom field the graph cannot model is kept, not dropped.
 */
import { randomBytes } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { exportActivityPages, memberLabels } from '@ocmgr/engine';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mapActivity } from '../src/compat/map.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

// Keep the policy wrapper and bounded response readers; replace network I/O.
vi.mock('@ocmgr/egress', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ocmgr/egress')>();
  return {
    ...actual,
    policyFetch: (...args: Parameters<typeof fetch>) =>
      actual.egressFetch(actual.egressPolicy(), globalThis.fetch)(...args),
  };
});

interface Accepted {
  status: string;
  memberId: string;
  identityId: string;
  identityCreated: boolean;
  observationsWritten: number;
  attributesWritten: number;
  activityId?: string;
  activityCreated?: boolean;
  inbound_event_id: string;
}

const SOURCE = '/community/v1/source/900/user';
const ACTIVITY = '/community/v1/source/900/activity';

it('reads a timestamp with no zone as UTC, wherever the server runs', () => {
  const zone = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    const at = (timestamp: string) =>
      mapActivity({ id: 'event', activityType: 'replied', user: { id: 'author' }, timestamp }, {
        connection: { id: 'connection', sourceId: 'source', trusted: false, storeText: false },
        ingestRunId: 'run',
        observedAt: '2026-01-01T00:00:00.000Z',
      } as Parameters<typeof mapActivity>[1]).activity.occurredAt;
    expect(at('2026-07-01T12:00:00')).toBe('2026-07-01T12:00:00.000Z');
    expect(at('2026-07-01 12:00')).toBe('2026-07-01T12:00:00.000Z');
    expect(at('2026-07-01T12:00:00.123456+02:00')).toBe('2026-07-01T10:00:00.123456Z');
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

it('keeps complete HTTP references from message and title without prose or bare handles', () => {
  const article = 'Https://example.test/docs/topic_(overview)/4';
  const author = "https://example.test/docs/O'Brien/6";
  const { activity } = mapActivity(
    {
      id: 'refs',
      activityType: 'replied',
      user: { id: 'author' },
      content: { type: 'text', value: `Read <${article}> or follow github.com/author` },
      activityTitle: { type: 'text', value: `See (${author}) and ${article}.` },
    },
    {
      connection: {
        id: 'connection',
        sourceId: 'source',
        trusted: false,
        storeText: false,
        created: false,
      },
      ingestRunId: 'run',
      observedAt: '2026-01-01T00:00:00.000Z',
    },
  );
  expect(activity.payload).toMatchObject({ references: [article, author] });
});

it.each([
  ['Docs:https://example.test/x', 'https://example.test/x'],
  ['one,https://example.test/x two', 'https://example.test/x'],
  ['<p>HTTPS://example.test/x</p>', 'HTTPS://example.test/x'],
  ['資料https://example.test/x', 'https://example.test/x'],
  ['https://archive.test/web/https://example.test/x', undefined],
  ['https://example.test/login?next=https://example.test/x', undefined],
])('keeps a link written against other text (%s)', (value, link) => {
  const { activity } = mapActivity(
    { id: 'glued', activityType: 'replied', user: { id: 'author' }, content: { value } },
    {
      connection: {
        id: 'connection',
        sourceId: 'source',
        trusted: false,
        storeText: false,
        created: false,
      },
      ingestRunId: 'run',
      observedAt: '2026-01-01T00:00:00.000Z',
    },
  );
  // A link inside another link stays part of it.
  expect(activity.payload.references).toEqual([link ?? value]);
});

it('maps compatibility words transiently even with legacy storeText enabled', () => {
  const words = randomBytes(40).toString('hex');
  const mapped = mapActivity(
    {
      id: 'event',
      activityType: 'replied',
      user: { id: 'author' },
      content: { type: 'text', value: words },
    },
    {
      connection: {
        id: 'connection',
        sourceId: 'source',
        trusted: false,
        storeText: true,
        created: false,
      },
      ingestRunId: 'run',
      observedAt: '2026-09-24T12:00:00.000Z',
    },
  );
  expect(mapped.activity.body === words).toBe(true);
  const durable = JSON.stringify({ ...mapped, activity: { ...mapped.activity, body: undefined } });
  for (let i = 0; i <= words.length - 12; i++)
    expect(durable.includes(words.slice(i, i + 12))).toBe(false);
});

describe.skipIf(databaseUrl() === null)('pushing a user', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('creates the connection on first use, as a generic source that is not trusted', async () => {
    await h.request(SOURCE, post({ id: 'u1', fullName: 'Grace Hopper' }));
    const connections = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.connections),
    );
    expect(connections).toHaveLength(1);
    expect(connections[0]).toMatchObject({ kind: 'generic', name: 'commonroom-compat:900' });
    expect(connections[0]?.config).toMatchObject({
      connector: 'commonroom-compat',
      sourceId: '900',
      trusted: false,
      storeText: false,
    });

    // A second source id is a second connection; a repeat is not.
    await h.request('/community/v1/source/901/user', post({ id: 'u1', fullName: 'Grace Hopper' }));
    await h.request(SOURCE, post({ id: 'u2', fullName: 'Someone Else' }));
    const after = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.connections));
    expect(after.map((c) => c.name).sort()).toEqual([
      'commonroom-compat:900',
      'commonroom-compat:901',
    ]);
  });

  it('attributes pushes by the compatibility source ID when connections share a display name', async () => {
    const sourceId = 'shared-label';
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.insert(schema.connections).values({
        kind: 'generic',
        name: `commonroom-compat:${sourceId}`,
        config: { connector: 'generic', trusted: true },
      }),
    );
    const response = await h.request(
      `/community/v1/source/${sourceId}/user`,
      post({ id: 'same-label-user', email: 'same-label@example.test' }),
    );
    expect(response.status).toBe(202);
    const { identityId } = (await response.json()) as Accepted;
    const observations = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select({
          config: schema.connections.config,
          field: schema.observations.field,
          verified: schema.observations.verified,
        })
        .from(schema.observations)
        .innerJoin(schema.identities, eq(schema.identities.id, schema.observations.identityId))
        .innerJoin(schema.connections, eq(schema.connections.id, schema.identities.connectionId))
        .where(eq(schema.observations.identityId, identityId)),
    );
    expect(observations).toContainEqual({
      config: { connector: 'commonroom-compat', sourceId, trusted: false, storeText: false },
      field: 'email',
      verified: false,
    });
  });

  it('maps every documented field, and holds what the graph cannot model', async () => {
    const res = await h.request(
      SOURCE,
      post({
        id: 'full-1',
        fullName: 'Ada Lovelace',
        username: 'ada',
        email: 'ada@example.com',
        avatarUrl: 'https://example.com/ada.png',
        bio: 'Analytical engines.',
        linkedin: { type: 'handle', value: 'in/adalovelace' },
        github: { type: 'handle', value: 'https://github.com/AdaL' },
        twitter: { type: 'handle', value: '@ada' },
        discord: { type: 'username', username: 'ada', discriminator: 1234 },
        externalProfiles: [{ url: 'https://ada.example', name: 'Homepage' }],
        companyName: 'Analytical Engines',
        companyDomain: 'engines.example',
        titleAtCompany: 'Countess',
        roleAtCompany: 'Engineering',
        city: 'London',
        country: 'United Kingdom',
        region: 'Greater London',
        rawLocation: 'London, UK',
        tags: [{ type: 'name', name: 'champion' }],
        customFields: [{ id: 12345, value: { type: 'string', value: 'Python' } }],
      }),
    );
    expect(res.status).toBe(202);
    const body = (await res.json()) as Accepted;

    const observations = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select({
          field: schema.observations.field,
          value: schema.observations.value,
          verified: schema.observations.verified,
        })
        .from(schema.observations)
        .where(eq(schema.observations.identityId, body.identityId)),
    );
    const by = (field: string) => observations.filter((o) => o.field === field).map((o) => o.value);
    expect(by('name')).toEqual(['Ada Lovelace']);
    expect(by('handle')).toEqual(['ada']);
    expect(by('email')).toEqual(['ada@example.com']);
    expect(by('avatar_url')).toEqual(['https://example.com/ada.png']);
    expect(by('bio')).toEqual(['Analytical engines.']);
    expect(by('company')).toEqual(['Analytical Engines']);
    expect(by('title')).toEqual(['Countess']);
    expect(by('location_city')).toEqual(['London']);
    expect(by('location_country')).toEqual(['United Kingdom']);
    expect(by('url')).toEqual(['https://ada.example']);
    // Canonical refs, whatever form the caller sent: a bare handle, an @, and a
    // pasted profile URL all land on the same string the matcher compares.
    expect(by('xref').sort()).toEqual([
      'discord:ada#1234',
      'github:AdaL',
      'linkedin:adalovelace',
      'twitter:ada',
    ]);

    // Tags and custom fields belong to the member rather than the identity
    // (ADR 0023). The four profile fields the graph cannot model are custom
    // fields marked as the compatibility layer's own.
    const labels = await h.t.db.tenant(h.workspaceId, (tx) => memberLabels(tx, [body.memberId]));
    const mine = labels.get(body.memberId);
    expect(mine?.tags.map((t) => t.name)).toEqual(['champion']);
    expect((mine?.customFields ?? []).map((f) => `${f.key}=${f.value ?? ''}`).sort()).toEqual([
      '12345=Python',
      'companyDomain=engines.example',
      'rawLocation=London, UK',
      'region=Greater London',
      'roleAtCompany=Engineering',
    ]);
  });

  it('is idempotent: the same body twice writes nothing new', async () => {
    const body = { id: 'repeat-1', fullName: 'Repeat Me', email: 'repeat@example.com' };
    const first = (await (await h.request(SOURCE, post(body))).json()) as Accepted;
    const second = (await (await h.request(SOURCE, post(body))).json()) as Accepted;
    expect(second.identityId).toBe(first.identityId);
    expect(second.memberId).toBe(first.memberId);
    expect(first.observationsWritten).toBeGreaterThan(0);
    expect(second.observationsWritten).toBe(0);
    expect(second.identityCreated).toBe(false);
  });

  it('an edit back to an earlier body is still the latest value', async () => {
    // "Add or Edit User": a title changed and then changed back. The third
    // body is byte-identical to the first, and the receipt deduplicates on
    // that — but the value it asserts is the newest one, not the oldest.
    const engineer = { id: 'flip-1', fullName: 'Flip Flop', titleAtCompany: 'Engineer' };
    await h.request(SOURCE, post(engineer));
    await new Promise((r) => setTimeout(r, 5));
    await h.request(SOURCE, post({ ...engineer, titleAtCompany: 'Manager' }));
    await new Promise((r) => setTimeout(r, 5));
    const third = await h.request(SOURCE, post(engineer));
    expect(third.status).toBe(202);
    const body = (await third.json()) as Accepted;
    const [latest] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select({ value: schema.observations.value })
        .from(schema.observations)
        .where(
          sql`${schema.observations.identityId} = ${body.identityId} and ${schema.observations.field} = 'title'`,
        )
        .orderBy(sql`${schema.observations.observedAt} desc, ${schema.observations.createdAt} desc`)
        .limit(1),
    );
    expect(latest?.value).toBe('Engineer');
  });

  it('a pushed email is an unverified claim, so it cannot merge two people by itself', async () => {
    const email = 'shared@example.com';
    const a = (await (
      await h.request(SOURCE, post({ id: 'share-a', fullName: 'A Person', email }))
    ).json()) as Accepted;
    const b = (await (
      await h.request(SOURCE, post({ id: 'share-b', fullName: 'B Person', email }))
    ).json()) as Accepted;
    // Two identities, two members, no link. ADR 0008: only a *verified* email
    // auto-links, and a caller saying so is not proof.
    expect(b.memberId).not.toBe(a.memberId);
    const verified = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select({ verified: schema.observations.verified })
        .from(schema.observations)
        .where(
          sql`${schema.observations.field} = 'email' and ${schema.observations.value} = ${email}`,
        ),
    );
    expect(verified.map((v) => v.verified)).toEqual([false, false]);
    const links = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.links));
    expect(links).toEqual([]);
  });

  it('a trusted connection writes verified emails — the one dial that changes it', async () => {
    await h.request('/community/v1/source/950/user', post({ id: 't0', email: 'seed@example.com' }));
    const [connection] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.connections)
        .where(eq(schema.connections.name, 'commonroom-compat:950')),
    );
    const updated = await h.request(`/v1/connections/${connection?.id}`, {
      ...post({ config: { trusted: true } }),
      method: 'PATCH',
      token: h.adminToken,
    });
    expect(updated.status, await updated.clone().text()).toBe(200);
    expect(await updated.json()).toMatchObject({
      config: { connector: 'commonroom-compat', sourceId: '950', trusted: true, storeText: false },
    });
    const res = await h.request(
      '/community/v1/source/950/user',
      post({ id: 't1', fullName: 'Trusted', email: 'trusted@example.com' }),
    );
    const body = (await res.json()) as Accepted;
    const rows = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select({ verified: schema.observations.verified })
        .from(schema.observations)
        .where(
          sql`${schema.observations.identityId} = ${body.identityId} and ${schema.observations.field} = 'email'`,
        ),
    );
    expect(rows.map((r) => r.verified)).toEqual([true]);
  });

  it('does not extend that trust to a shared mailbox', async () => {
    // `trusted` says the caller's backend proved a *person* owns this login.
    // `support@` is a function several people answer, so the address is kept
    // and the claim is not: it stays unverified, on the same connection that
    // just wrote a verified one, and it links nobody.
    const res = await h.request(
      '/community/v1/source/950/user',
      post({ id: 't2', fullName: 'Support Desk', email: 'support@example.com' }),
    );
    const body = (await res.json()) as Accepted;
    const rows = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select({ value: schema.observations.value, verified: schema.observations.verified })
        .from(schema.observations)
        .where(
          sql`${schema.observations.identityId} = ${body.identityId} and ${schema.observations.field} = 'email'`,
        ),
    );
    expect(rows).toEqual([{ value: 'support@example.com', verified: false }]);
  });

  it('refuses a body with an id and nothing else to record', async () => {
    const res = await h.request(SOURCE, post({ id: 'empty-1' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ reason: 'invalid-request-body' });
  });
});

describe.skipIf(databaseUrl() === null)('pushing an activity', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('keeps the submitted receipt body and the exact instant of a compatibility activity', async () => {
    const input = {
      id: 'act-precise',
      activityType: 'replied',
      user: { id: 'poster-precise' },
      timestamp: '2026-09-01T13:00:00.123456+01:00',
    };
    const response = await h.request(ACTIVITY, post(input));
    expect(response.status).toBe(202);
    const accepted = (await response.json()) as Accepted;
    const [receipt] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, accepted.inbound_event_id)),
    );
    expect(receipt?.payload).toMatchObject({ timestamp: input.timestamp });
    const [event] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select({
          exact: sql<boolean>`${schema.activityEvents.occurredAt} = '2026-09-01T12:00:00.123456Z'::timestamptz`,
        })
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.id, accepted.activityId as string)),
    );
    expect(event?.exact).toBe(true);
    expect(await (await h.request(ACTIVITY, post(input))).json()).toMatchObject({
      inbound_event_id: accepted.inbound_event_id,
    });
  });

  it('records the event and upserts its user in one call', async () => {
    const res = await h.request(
      ACTIVITY,
      post({
        id: 'act-1',
        activityType: 'created_post',
        user: { id: 'poster-1', fullName: 'Poster', email: 'poster@example.com' },
        timestamp: '2026-09-01T12:00:00.000Z',
        url: 'https://example.com/post/1',
        subSource: { type: 'name', name: 'announcements' },
        parentActivity: { id: 'act-0', activityType: 'created_post' },
      }),
    );
    expect(res.status).toBe(202);
    const body = (await res.json()) as Accepted;
    expect(body.activityCreated).toBe(true);
    const [event] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.id, body.activityId as string)),
    );
    expect(event).toMatchObject({ type: 'created_post', ref: 'https://example.com/post/1' });
    expect(event?.occurredAt.toISOString()).toBe('2026-09-01T12:00:00.000Z');
    expect(event?.payload).toMatchObject({
      compat: 'commonroom',
      subSource: 'announcements',
      parentActivity: { id: 'act-0', activityType: 'created_post' },
    });
  });

  /*
   * Common Room's push API has no field that says an activity is
   * happening now, so a compatibility push is history for the tag routing
   * gate — a `push` run, never a `webhook` one — and is billed as movement
   * all the same (packages/db/test/usage.test.ts).
   */
  it('records a compatibility push as a push run, history for tag routing', async () => {
    const res = await h.request(
      ACTIVITY,
      post({
        id: 'act-history',
        activityType: 'replied',
        user: { id: 'poster-1' },
        timestamp: '2025-01-01T12:00:00.000Z',
      }),
    );
    expect(res.status).toBe(202);
    const body = (await res.json()) as Accepted;
    const runs = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select({ kind: schema.ingestRuns.kind })
        .from(schema.activityEvents)
        .innerJoin(schema.ingestRuns, eq(schema.ingestRuns.id, schema.activityEvents.ingestRunId))
        .where(eq(schema.activityEvents.id, body.activityId as string)),
    );
    expect(runs).toEqual([{ kind: 'push' }]);
  });

  it.each([
    { id: 'lowercase', url: 'https://example.test/post/1', name: 'announcements' },
    { id: 'both', url: 'HTTPS://example.test/Post?Key=Value', name: 'café' },
    { id: 'link', url: 'hTtP://example.test/Thread', name: undefined },
    { id: 'channel', url: undefined, name: '#support' },
  ])('keeps links and channels distinct across activity reads ($id)', async ({ id, url, name }) => {
    const { memberId, activityId } = await h.json<Accepted>(
      ACTIVITY,
      post({
        id,
        activityType: 'created_post',
        user: { id: `location-${id}` },
        url,
        subSource: name ? { name } : undefined,
      }),
    );
    const cols = 'url,subSourceNames';
    const path = `/api/v2/activities/a_${activityId}`;
    const { data } = await h.json<{ data: { url?: string; subSourceNames: string[] } }>(
      `${path}?cols=${cols}`,
    );
    expect(data.url).toBe(url);
    expect(data.subSourceNames).toEqual(name ? [name] : []);
    const list = await h.json<{ data: unknown[] }>(
      `/api/v2/activities?contactId=c_${memberId}&cols=${cols}`,
    );
    expect(list.data).toEqual([data]);
    const contact = await h.json<{ data: { recentActivities: unknown[] } }>(
      `/api/v2/contacts/c_${memberId}?cols=recentActivities,${cols}`,
    );
    expect(contact.data.recentActivities).toEqual([data]);
    const detail = await h.json<{ data: unknown }>(`${path}?cols=url`);
    expect(detail.data).not.toHaveProperty('subSourceNames');
    const channels = await h.json<{ data: unknown }>(`${path}?cols=subSourceNames`);
    expect(channels.data).toMatchObject({ subSourceNames: data.subSourceNames });
    expect(channels.data).not.toHaveProperty('url');
    const exported = [];
    for await (const page of exportActivityPages((fn) => h.t.db.tenant(h.workspaceId, fn), {
      memberId,
    }))
      exported.push(...page);
    expect(exported.map((event) => event.url)).toEqual([url]);
  });

  it('returns every channel stored with migrated Common Room activity', async () => {
    const { memberId, activityId } = await h.json<Accepted>(
      ACTIVITY,
      post({ id: 'migrated', activityType: 'created_post', user: { id: 'migrated-author' } }),
    );
    const set = (ref: string | null, channels: string[]) =>
      h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .update(schema.activityEvents)
          .set({ ref, payload: { ownership: 'commonroom-contact', sub_sources: channels } })
          .where(eq(schema.activityEvents.id, activityId as string)),
      );
    const cols = 'url,subSourceNames';
    for (const [ref, channels] of [
      ['https://example.test/post/2', ['announcements', 'help']],
      ['https://example.test/post/2', []],
      [null, ['help']],
    ] as const) {
      await set(ref, [...channels]);
      const { data } = await h.json<{ data: { subSourceNames: string[] } }>(
        `/api/v2/activities/a_${activityId}?cols=${cols}`,
      );
      expect(data.subSourceNames).toEqual(channels);
      const contact = await h.json<{ data: { recentActivities: unknown[] } }>(
        `/api/v2/contacts/c_${memberId}?cols=recentActivities,${cols}`,
      );
      expect(contact.data.recentActivities).toEqual([data]);
    }
  });

  it('keeps the references in a message and discards the words (ADR 0007)', async () => {
    const res = await h.request(
      ACTIVITY,
      post({
        id: 'act-text',
        activityType: 'replied',
        user: { id: 'poster-1' },
        content: {
          type: 'text',
          value: 'I disagree, see https://example.com/thread and https://example.com/rfc',
        },
        activityTitle: { type: 'text', value: 'A strongly worded reply' },
      }),
    );
    const body = (await res.json()) as Accepted;
    const [event] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.id, body.activityId as string)),
    );
    const payload = event?.payload as Record<string, unknown>;
    expect(payload.references).toEqual(['https://example.com/thread', 'https://example.com/rfc']);
    expect(payload.content).toBeUndefined();
    expect(payload.contentMetadata).toEqual({ type: 'text', length: 70 });
    expect(payload.activityTitle).toEqual({ type: 'text', length: 23 });
    // The whole row, serialised: none of the words survive anywhere in it.
    expect(JSON.stringify(event).includes('disagree')).toBe(false);
    expect(JSON.stringify(event).includes('strongly worded')).toBe(false);
  });

  it('is idempotent on (activityType, id), as their dedupe rule documents', async () => {
    const body = {
      id: 'act-dupe',
      activityType: 'logged_in',
      user: { id: 'poster-1' },
    };
    const first = (await (await h.request(ACTIVITY, post(body))).json()) as Accepted;
    const second = (await (await h.request(ACTIVITY, post(body))).json()) as Accepted;
    expect(second.activityId).toBe(first.activityId);
    expect(first.activityCreated).toBe(true);
    expect(second.activityCreated).toBe(false);

    // The same id under a different type is a different activity, there as here.
    const other = (await (
      await h.request(ACTIVITY, post({ ...body, activityType: 'replied' }))
    ).json()) as Accepted;
    expect(other.activityId).not.toBe(first.activityId);
  });

  it('answers a repeated activity id that names another person by id alone', async () => {
    const push = (user: string) =>
      h.request(ACTIVITY, post({ id: 'reused-id', activityType: 'replied', user: { id: user } }));
    const first = (await (await push('reused-first')).json()) as Accepted;
    const response = await push('reused-second');
    expect(response.status).toBe(202);
    const second = (await response.json()) as Accepted;
    expect(second).toMatchObject({ activityId: first.activityId, activityCreated: false });
    expect(second.memberId).not.toBe(first.memberId);
  });

  it('accepts an activityType nobody has seen before, and then lists it', async () => {
    await h.request(
      ACTIVITY,
      post({ id: 'act-custom', activityType: 'signed_the_charter', user: { id: 'poster-1' } }),
    );
    const types = (await h.json('/community/v1/activityTypes')) as {
      id: string;
      displayName: string;
    }[];
    expect(types).toContainEqual({ id: 'signed_the_charter', displayName: 'Signed the charter' });
    // The seed is still there beside it.
    expect(types.map((t) => t.id)).toContain('started_training');
  });

  it('refuses an activityType that is not an id at all', async () => {
    const res = await h.request(
      ACTIVITY,
      post({ id: 'act-bad', activityType: 'Not An Id!', user: { id: 'poster-1' } }),
    );
    expect(res.status).toBe(400);
  });
});

describe.skipIf(databaseUrl() === null)('tone on a pushed activity (ADR 0038)', () => {
  let h: ApiHarness;
  let keys: string | undefined;
  beforeAll(async () => {
    keys = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `tone:${randomBytes(32).toString('base64')}`;
    h = await apiHarness();
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await h?.close();
    if (keys === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = keys;
  });

  it('answers 202 without waiting on a judgment provider that hangs', async () => {
    vi.stubEnv('TYPESAFE_API_KEY', 'test-key');
    vi.stubEnv('OCMGR_JUDGMENT_CAP_CALLS', '5');
    let reached!: () => void;
    const providerReached = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let stop!: (error: Error) => void;
    let calls = 0;
    vi.stubGlobal('fetch', (_url: unknown, init?: { signal?: AbortSignal }) => {
      calls += 1;
      if (calls > 1) return Promise.reject(new TypeError('fetch failed'));
      reached();
      return new Promise((_resolve, reject) => {
        stop = reject;
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });
    const started = Date.now();
    const res = await h.request(
      ACTIVITY,
      post({
        id: 'act-tone',
        activityType: 'replied',
        user: { id: 'tone-author' },
        content: { type: 'text', value: randomBytes(30).toString('hex') },
      }),
    );
    expect(res.status).toBe(202);
    // A provider that never answers would hold an awaited request for its whole
    // timeout-and-retry budget (≥ 12 s); the detached pass holds nothing.
    expect(Date.now() - started).toBeLessThan(3_000);
    await providerReached;
    stop(new TypeError('fetch failed'));
    // Wait for the detached pass to give up and drop its event locks, so the
    // harness can close a pool with nothing leased.
    for (let i = 0; i < 100; i++) {
      const held = await h.t.superuser.query<{ n: number }>(
        `select count(*)::int as n from pg_locks where locktype = 'advisory'
           and database = (select oid from pg_database where datname = current_database())`,
      );
      if (held.rows[0]?.n === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const rows = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.activityTone));
    expect(rows).toHaveLength(0);
  }, 20_000);
});
