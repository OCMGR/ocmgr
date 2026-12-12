import type { SegmentFilter } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
/**
 * `/v1/segments`: the filter language and the materialised membership, at the
 * addresses a client actually calls.
 *
 * The engine has its own suites for both halves — the compiler in
 * `packages/engine/test/segment-filter.test.ts`, the diff in
 * `segment-membership.test.ts`. This is the third edge: that the five surfaces
 * answer, parse their input with the tool's own schema, and agree with each
 * other. These agreements could fail while both engine suites stay green:
 *
 * - `fields` is per workspace, so a custom field defined by an import has to
 *   appear in it; a route that returned the closed vocabulary alone would look
 *   right in every fixture and be wrong on every real install.
 * - `preview` and `status` must produce the same number for the same filter.
 *   Two counts of one segment that disagree is the failure ADR 0025 is written
 *   around, and the surface is where it would show.
 * - A cyclic filter has to be refused at the call that tried to save it, with
 *   the code a client can branch on.
 * - History is a feed and pages newest first.
 * - An explicit refresh must complete even beyond the save-time inline bound
 *   and without a worker.
 */
import { materialiseSegment, refreshSegmentPage, tagMember, untagMember } from '@ocmgr/engine';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { toBuilderRoot, toFilter } from '../../web/src/lib/segment-filter.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

const SOURCE = '/community/v1/source/9101/user';

interface FieldsBody {
  fields: {
    id: string;
    group: string;
    type: string;
    operators: string[];
    description: string;
    example: Record<string, unknown>;
  }[];
}

interface PreviewBody {
  sentence: string;
  teamExcluded?: number;
  count: number;
  sample: { memberId: string; name?: string }[];
}

interface StatusBody {
  id: string;
  name: string;
  memberCount: number;
  filterCount: number;
  explicitCount: number;
  evaluatedAt?: string;
  enteredLast7d: number;
  leftLast7d: number;
}

interface HistoryBody {
  totals: { entered: number; left: number };
  segmentId: string;
  transitions: {
    memberId: string;
    name?: string;
    kind: string;
    direction: 'entered' | 'left';
    at: string;
  }[];
  limit: number;
  nextCursor?: string;
}

interface ErrorBody {
  error: { code: string; message: string; hint?: string };
}

/** Everyone with a verified address, which the two pushed contacts both have. */
const REACHABLE = { field: 'contact.has_email', op: 'is', value: true };

describe.skipIf(databaseUrl() === null)('/v1/segments', () => {
  let h: ApiHarness;

  beforeAll(async () => {
    h = await apiHarness();
    // Two people and a custom field, through the push surface, so the workspace
    // looks like one somebody has actually loaded.
    await h.request(
      SOURCE,
      post({
        id: 'ada',
        fullName: 'Ada Lovelace',
        email: 'ada@engines.example',
        customFields: [{ id: 'region', value: { type: 'string', value: 'EMEA' } }],
      }),
    );
    await h.request(
      SOURCE,
      post({ id: 'grace', fullName: 'Grace Hopper', email: 'grace@navy.example' }),
    );
  });

  afterAll(async () => {
    await h?.close();
  });

  it('excludes lifecycle events from the contributions filter', async () => {
    const types = ['signed_up', 'signed_in', 'user_created', 'activated', 'joined', 'reaction'];
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connection = await seedConnection(tx);
      for (const type of types) {
        const member = await seedIdentity(tx, connection);
        await tx.insert(schema.activityEvents).values({
          connectionId: connection,
          identityId: member.id,
          externalId: `lifecycle-${type}`,
          type,
          occurredAt: new Date(),
        });
      }
    });
    const result = await h.json<PreviewBody>(
      '/v1/segments/preview',
      post({
        filter: {
          field: 'activity.count',
          op: 'gte',
          value: 1,
          where: { types, is_contribution: true },
        },
      }),
    );
    expect(result.count).toBe(1);
  });

  it('returns a null tag id when removing an organisation tag that does not exist', async () => {
    const organisation = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const [row] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:tag-parity.example',
          kind: 'email_domain',
          name: 'Tag parity',
        })
        .returning();
      if (!row) throw new Error('organisation missing');
      return row;
    });
    expect(
      await h.json(
        `/v1/organisations/${organisation.id}/tags/remove`,
        post({ tag: 'missing-tag' }),
      ),
    ).toMatchObject({ tagId: null, removed: false });
  });

  it('appends a status atomically, accepts plain-date snoozes, and reports reuse', async () => {
    const automatic = { key: 'active', label: 'Active', tone: 'healthy', filter: REACHABLE };
    const segment = await h.json<StatusBody>(
      '/v1/segments',
      post({ name: 'Append status', filter: REACHABLE, statuses: [automatic] }),
    );
    expect((await h.request('/v1/segments', post({ name: 'Append status' }))).status).toBe(200);
    for (const key of ['invited', 'done']) {
      const response = await h.request(`/v1/segments/${segment.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          append_status: { key, label: key, tone: 'accent' },
        }),
      });
      expect(response.status).toBe(200);
    }
    const current = await h.json<{ statuses: unknown[] }>(`/v1/segments/${segment.id}`);
    expect(current.statuses).toHaveLength(3);
    expect(current.statuses[0]).toEqual(automatic);
    expect(
      (
        await h.request(`/v1/segments/${segment.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            append_status: { key: 'done', label: 'Duplicate', tone: 'accent' },
          }),
        })
      ).status,
    ).toBe(400);
    const member = (await h.json<PreviewBody>('/v1/segments/preview', post({ filter: REACHABLE })))
      .sample[0]?.memberId;
    expect(
      await h.json(
        `/v1/segments/${segment.id}/members/${member}/status`,
        post({ snooze_until: '2027-01-01' }),
      ),
    ).toMatchObject({ snoozedUntil: '2027-01-01T00:00:00.000Z' });
    await h.request(
      '/v1/notes',
      post({
        targetType: 'segment',
        targetId: segment.id,
        body: 'A note',
        requestId: 'segment-note-count',
      }),
    );
    expect(await h.json(`/v1/segments/${segment.id}`)).toMatchObject({ noteCount: 1 });
    expect(await h.json(`/v1/notes?targetType=segment&targetId=${segment.id}`)).toMatchObject({
      total: 1,
    });
    const oversized = await h.request(
      '/v1/tags/example/members',
      post({ member_ids: Array(10_001).fill('invalid') }),
    );
    expect(oversized.status).toBe(400);
    expect((await oversized.text()).length).toBeLessThan(2000);
  });

  it('identifies organisation-only fields and rejects unprefixed organisation keys', async () => {
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.insert(schema.customFields).values({
        key: 'api_company_tier',
        name: 'API company tier',
        subject: 'organisation',
        valueType: 'int',
      }),
    );
    const fields = await h.json<{ fields: { key: string; entityTypes: string[] }[] }>(
      '/v1/custom-fields',
    );
    expect(fields.fields.find((f) => f.key === 'api_company_tier')?.entityTypes).toEqual([
      'organization',
    ]);
    for (const [field, value, expected] of [
      ['contact.custom.api_company_tier', 'gold', 'organisation-only'],
      ['organisation.key', ['example.com'], 'domain:'],
    ] as const) {
      const response = await h.request(
        '/v1/segments/preview',
        post({
          filter: {
            field,
            op: field === 'organisation.key' ? 'any_of' : 'is',
            value,
          },
        }),
      );
      expect(response.status).toBe(400);
      expect(await response.text()).toContain(expected);
    }
  });

  it('offers and applies bounded past and future windows for custom dates', async () => {
    const pushed = await h.request(
      SOURCE,
      post({
        id: 'ada',
        // Supply an identity fragment as well as the member-level custom value.
        fullName: 'Ada Lovelace',
        customFields: [
          {
            id: 'renewal_api',
            value: { type: 'date', value: new Date(Date.now() + 5 * 86400_000).toISOString() },
          },
        ],
      }),
    );
    expect(pushed.status, await pushed.clone().text()).toBe(202);
    const stored = (await pushed.json()) as { memberId: string };
    expect(stored).toMatchObject({ identityCreated: false, attributesWritten: 1 });
    const fields = await h.json<FieldsBody>('/v1/segments/fields');
    expect(fields.fields.find((f) => f.id === 'contact.custom.renewal_api')?.operators).toContain(
      'within_next',
    );
    for (const [op, count] of [
      ['within_last', 0],
      ['not_within_last', 1],
      ['within_next', 1],
    ] as const) {
      const preview = await h.json<PreviewBody>(
        '/v1/segments/preview',
        post({
          filter: {
            field: 'contact.custom.renewal_api',
            op,
            value: { days: 30 },
          },
        }),
      );
      expect(preview.count).toBe(count);
      expect(preview.sample.map((member) => member.memberId)).toEqual(
        count === 0 ? [] : [stored.memberId],
      );
    }
  });

  it('keeps membership and manual status when either reason still holds', async () => {
    const preview = await h.json<PreviewBody>('/v1/segments/preview', post({ filter: REACHABLE }));
    const memberId = preview.sample[0]?.memberId;
    const segment = await h.json<StatusBody>(
      '/v1/segments',
      post({ name: 'Both reasons', filter: REACHABLE }),
    );
    const statusPath = `/v1/segments/${segment.id}/members/${memberId}/status`;
    const before = await h.json<Record<string, unknown>>(statusPath, post({ status: 'invited' }));
    await h.request(`/v1/segments/${segment.id}/members`, post({ member_ids: [memberId] }));
    expect(await h.json(statusPath)).toMatchObject({ ...before, kind: 'both' });
    await h.request(`/v1/segments/${segment.id}/members/remove`, post({ member_ids: [memberId] }));
    expect(await h.json(statusPath)).toEqual(before);
    expect(await h.json(`/v1/segments/${segment.id}`)).toMatchObject({
      enteredLast7d: segment.enteredLast7d,
      leftLast7d: segment.leftLast7d,
    });
    const manual = await h.json<{ id: string }>('/v1/segments', post({ name: 'Explicit events' }));
    for (let repeat = 0; repeat < 2; repeat++)
      await h.request(`/v1/segments/${manual.id}/members`, post({ member_ids: [memberId] }));
    await h.request(`/v1/segments/${manual.id}/members/remove`, post({ member_ids: [memberId] }));
    const events = await h.t.db.tenant(
      h.workspaceId,
      async (tx) =>
        (
          await tx.execute<{ topic: string; kind: string }>(sql`
      select topic, payload->>'kind' as kind from outbound_events
      where payload->>'segment_id' = ${manual.id} and topic like 'segment.%' order by topic
    `)
        ).rows,
    );
    expect(events).toEqual([
      { topic: 'segment.member_entered', kind: 'explicit' },
      { topic: 'segment.member_left', kind: 'explicit' },
    ]);
  });

  it('returns the authenticated creator through create, list and status without accepting an owner override', async () => {
    const created = await h.json<{ id: string; owner: { kind: string; id: string; name: string } }>(
      '/v1/segments',
      post({ name: 'REST owner' }),
    );
    expect(created.owner).toMatchObject({ kind: 'api_key', name: 'rw' });
    expect(created.owner.id.replaceAll('-', '')).toBe(h.token.split('_')[2]);
    expect(created.owner.name).not.toContain('@');
    const listed = await h.json<{ segments: { owner: unknown }[] }>(
      '/v1/segments?query=REST%20owner',
    );
    expect(listed.segments[0]?.owner).toEqual(created.owner);
    const status = await h.json<{ owner: unknown }>(`/v1/segments/${created.id}`);
    expect(status.owner).toEqual(created.owner);
    expect(
      (await h.request('/v1/segments', post({ name: 'Forged', owner: created.owner }))).status,
    ).toBe(400);
  });

  it('round-trips renamed filter references through REST and the web builder', async () => {
    const tag = await h.json<{ id: string }>('/v1/tags', post({ name: 'Before rename' }));
    const filter: SegmentFilter = {
      all: [{ field: 'contact.tags', op: 'any_of', value: ['Before rename'] }],
    };
    const created = await h.json<{ id: string }>(
      '/v1/segments',
      post({ name: 'Builder references', definition: { filter } }),
    );
    expect(
      (
        await h.request(`/v1/tags/${tag.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ name: 'After rename' }),
        })
      ).status,
    ).toBe(200);
    const read = await h.json<{
      definition: { filter: SegmentFilter };
      referenceLabels: Record<string, string>;
    }>(`/v1/segments/${created.id}`);
    expect(read.referenceLabels).toEqual({ [tag.id]: 'After rename' });
    const rebuilt = toFilter(toBuilderRoot(read.definition.filter));
    expect(rebuilt).toEqual({
      all: [{ field: 'contact.tags', op: 'any_of', value: [tag.id] }],
    });
    const updated = await h.json<{ definition: { filter: SegmentFilter } }>(
      `/v1/segments/${created.id}`,
      { method: 'PATCH', body: JSON.stringify({ definition: { filter: rebuilt } }) },
    );
    expect(updated.definition.filter).toEqual(rebuilt);
  });

  it('returns the B6 read fields and accepts segment filters on each Used by list', async () => {
    const created = await h.json<{ id: string }>('/v1/segments', post({ name: 'B6 audience' }));
    const status = await h.json<Record<string, unknown>>(`/v1/segments/${created.id}`);
    expect(status).toMatchObject({
      sentence: 'Added by hand',
      teamExcluded: 0,
      usedBy: { routingRules: 0, sinks: [], reports: 0 },
      sizeHistory: [{ weekStart: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), memberCount: 0 }],
    });
    for (const route of ['routing-rules', 'sinks', 'reports']) {
      expect((await h.request(`/v1/${route}?segment=${created.id}`)).status).toBe(200);
      expect((await h.request(`/v1/${route}?segment=missing-b6-audience`)).status, route).toBe(404);
    }
    const list = await h.json<{ segments: Record<string, unknown>[] }>('/v1/segments?query=B6');
    expect(list.segments[0]).toMatchObject({
      sentence: status.sentence,
      sizeHistory: status.sizeHistory,
      usedBy: status.usedBy,
    });
  });

  describe('GET /v1/segments/fields', () => {
    it('is the closed vocabulary plus this workspace’s own custom fields', async () => {
      const body = await h.json<FieldsBody>('/v1/segments/fields');
      const byId = new Map(body.fields.map((f) => [f.id, f]));

      // The closed half, with the shape a filter builder renders from.
      const tags = byId.get('contact.tags');
      expect(tags?.type).toBe('list');
      expect(tags?.operators).toContain('any_of');
      expect(tags?.description.length).toBeGreaterThan(0);
      expect(tags?.example).toMatchObject({ field: 'contact.tags' });

      /*
       * The open half. `region` was defined by the push above and nothing in
       * `SEGMENT_FIELDS` knows about it — this is the assertion that the route
       * asks the *transaction* rather than returning the constant.
       */
      const custom = body.fields.filter((f) => f.id.startsWith('contact.custom.'));
      expect(custom.map((f) => f.id)).toContain('contact.custom.region');
      // …and the template stays, so an agent seeing no concrete fields still
      // learns the shape exists.
      expect(custom.map((f) => f.id)).toContain('contact.custom.<field>');
    });

    it('narrows to one group, and every field in the answer is in it', async () => {
      const body = await h.json<FieldsBody>('/v1/segments/fields?group=activity');
      expect(body.fields.length).toBeGreaterThan(0);
      expect(new Set(body.fields.map((f) => f.group))).toEqual(new Set(['activity']));
      expect(body.fields.map((f) => f.id)).toContain('activity.count');
    });

    it('is a read: a read-only key reaches it', async () => {
      const res = await h.request('/v1/segments/fields', { token: h.readToken });
      expect(res.status).toBe(200);
    });
  });

  describe('POST /v1/segments/preview', () => {
    it('includes staff only when explicitly requested', async () => {
      const before = await h.json<PreviewBody>('/v1/segments/preview', post({ filter: REACHABLE }));
      const memberId = before.sample[0]?.memberId;
      if (memberId === undefined) throw new Error('missing preview member');
      await h.t.db.tenant(h.workspaceId, (tx) => tagMember(tx, { memberId, tag: 'team' }));
      try {
        const community = await h.json<PreviewBody>(
          '/v1/segments/preview',
          post({ filter: REACHABLE }),
        );
        const everyone = await h.json<PreviewBody>(
          '/v1/segments/preview',
          post({ filter: REACHABLE, team: true }),
        );
        expect(community.count).toBe(before.count - 1);
        expect(community.teamExcluded).toBe(1);
        expect(everyone).not.toHaveProperty('teamExcluded');
        expect(community.sentence).toEqual(expect.any(String));
        expect(everyone.count).toBe(before.count);
        expect(everyone.sample.map((m) => m.memberId)).toContain(memberId);
        expect(community.sample.map((m) => m.memberId)).not.toContain(memberId);
      } finally {
        await h.t.db.tenant(h.workspaceId, (tx) => untagMember(tx, { memberId, tag: 'team' }));
      }
    });
    it('counts what the saved segment then reports', async () => {
      const preview = await h.json<PreviewBody>(
        '/v1/segments/preview',
        post({ filter: REACHABLE }),
      );
      expect(preview.count).toBeGreaterThan(0);
      expect(preview.sample.length).toBeLessThanOrEqual(10);
      expect(preview.sample.length).toBe(Math.min(preview.count, 10));

      const created = await h.request(
        '/v1/segments',
        post({ name: 'Reachable', definition: { filter: REACHABLE } }),
      );
      expect(created.status, await created.clone().text()).toBe(201);
      const id = ((await created.json()) as { id: string }).id;

      /*
       * The whole point of one compiler: the number a filter builder showed
       * while somebody was typing and the number the segment reports once it is
       * saved are the same number, from the same predicate, one materialised
       * and one not.
       */
      const status = await h.json<StatusBody>(`/v1/segments/${id}`);
      expect(status.memberCount).toBe(preview.count);
      expect(status.evaluatedAt).toBeDefined();

      /*
       * …and the list says it too, without a call per segment.
       *
       * `GET /v1/segments` includes membership counts so the web table and
       * agents need no `segment_status` call per row. The counts come from the
       * same materialised table, which is why they are the same numbers.
       * `filterCount` is the only one that stays on `status`.
       */
      const listed = await h.json<{ segments: (StatusBody & { filterCount?: number })[] }>(
        '/v1/segments',
      );
      const row = listed.segments.find((seg) => seg.id === id);
      expect(row).toBeDefined();
      expect(row?.memberCount).toBe(status.memberCount);
      expect(row?.enteredLast7d).toBe(status.enteredLast7d);
      expect(row?.leftLast7d).toBe(status.leftLast7d);
      expect(row?.evaluatedAt).toBe(status.evaluatedAt);
      expect(row?.filterCount).toBeUndefined();
    });

    it('returns no addresses, whatever the filter asked about', async () => {
      const preview = await h.json<PreviewBody>(
        '/v1/segments/preview',
        post({
          filter: { all: [{ field: 'contact.name', op: 'starts_with', value: 'Ada' }, REACHABLE] },
        }),
      );
      expect(preview.count).toBe(1);
      expect(preview.sample[0]?.name).toBe('Ada Lovelace');
      // The projection is `search_members`', which carries no addresses at all.
      expect(JSON.stringify(preview.sample)).not.toContain('@');
    });

    it('names the path of a filter it cannot parse, rather than matching nobody', async () => {
      const res = await h.request(
        '/v1/segments/preview',
        post({ filter: { all: [REACHABLE, { field: 'contact.compnay', op: 'contians' }] } }),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as ErrorBody;
      expect(body.error.code).toBe('USAGE');
      // The coordinate is the point: six conditions and one is wrong.
      expect(body.error.message).toContain('all[1]');
    });

    it('refuses a body that is not a filter at all', async () => {
      const res = await h.request('/v1/segments/preview', post({}));
      expect(res.status).toBe(400);
      expect(((await res.json()) as ErrorBody).error.code).toBe('USAGE');
    });
  });

  describe('PATCH /v1/segments/{id}', () => {
    it('renames without touching the membership, and rewrites the filter with it', async () => {
      const created = await h.request(
        '/v1/segments',
        post({ name: 'Everyone reachable', definition: { filter: REACHABLE } }),
      );
      const id = ((await created.json()) as { id: string }).id;
      const before = await h.json<StatusBody>(`/v1/segments/${id}`);

      const renamed = await h.request(`/v1/segments/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: 'Reachable people', description: 'anyone we could email' }),
      });
      expect(renamed.status, await renamed.clone().text()).toBe(200);
      expect(((await renamed.json()) as { name: string }).name).toBe('Reachable people');
      const afterRename = await h.json<StatusBody>(`/v1/segments/${id}`);
      expect(afterRename.memberCount).toBe(before.memberCount);

      // A definition that actually moved re-walks, and this one selects nobody.
      const narrowed = await h.request(`/v1/segments/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          definition: {
            filter: { field: 'contact.email_domain', op: 'is', value: 'nobody.example' },
          },
        }),
      });
      expect(narrowed.status).toBe(200);
      expect((await h.json<StatusBody>(`/v1/segments/${id}`)).memberCount).toBe(0);
    });

    it('refuses a filter that would make the segment contain itself', async () => {
      const created = await h.request(
        '/v1/segments',
        post({ name: 'Ouroboros', definition: { filter: REACHABLE } }),
      );
      const id = ((await created.json()) as { id: string }).id;
      const res = await h.request(`/v1/segments/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          definition: {
            filter: { field: 'contact.segments', op: 'any_of', value: ['Ouroboros'] },
          },
        }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as ErrorBody;
      expect(body.error.code).toBe('USAGE');
      expect(body.error.message).toMatch(/Ouroboros/);
      // And the refusal happened before the write: the old filter is still there.
      expect((await h.json<StatusBody>(`/v1/segments/${id}`)).memberCount).toBeGreaterThan(0);
    });

    it('needs the write scope', async () => {
      const res = await h.request('/v1/segments/Ouroboros', {
        method: 'PATCH',
        token: h.readToken,
        body: JSON.stringify({ description: 'no' }),
      });
      expect(res.status).toBe(403);
    });
  });

  describe('GET /v1/segments/{id}/history', () => {
    it('is newest first, names the people, and pages', async () => {
      const created = await h.request(
        '/v1/segments',
        post({ name: 'Movers', definition: { filter: REACHABLE } }),
      );
      const id = ((await created.json()) as { id: string }).id;

      const all = await h.json<HistoryBody>(`/v1/segments/${id}/history`);
      expect(all.segmentId).toBe(id);
      expect(all.transitions.length).toBeGreaterThan(1);
      expect(all.transitions.every((t) => t.direction === 'entered')).toBe(true);
      // A feed of uuids is not a feed anybody reads.
      expect(all.transitions.some((t) => t.name !== undefined)).toBe(true);
      const times = all.transitions.map((t) => Date.parse(t.at));
      expect(times).toEqual([...times].sort((a, b) => b - a));

      const firstPage = await h.json<HistoryBody>(`/v1/segments/${id}/history?limit=1`);
      expect(firstPage.transitions).toHaveLength(1);
      expect(firstPage.limit).toBe(1);
      expect(firstPage.nextCursor).toBeDefined();
      expect(firstPage.totals).toEqual({ entered: all.transitions.length, left: 0 });
      const leftOnly = await h.json<HistoryBody>(
        `/v1/segments/${id}/history?direction=left&include=title,organisation&limit=1`,
      );
      expect(leftOnly.transitions).toEqual([]);
      expect(leftOnly.totals).toEqual(firstPage.totals);
      expect((await h.request(`/v1/segments/${id}/history?direction=invalid`)).status).toBe(400);
      expect((await h.request(`/v1/segments/${id}/history?include=emails`)).status).toBe(400);

      const second = await h.json<HistoryBody>(
        `/v1/segments/${id}/history?limit=1&cursor=${encodeURIComponent(firstPage.nextCursor as string)}`,
      );
      expect(second.transitions[0]?.memberId).not.toBe(firstPage.transitions[0]?.memberId);

      // `since` in the future is empty rather than everything.
      const future = new Date(Date.now() + 60_000).toISOString();
      const none = await h.json<HistoryBody>(
        `/v1/segments/${id}/history?since=${encodeURIComponent(future)}`,
      );
      expect(none.transitions).toEqual([]);
    });

    it('404s a segment nobody named', async () => {
      const res = await h.request('/v1/segments/nothing-like-this/history');
      expect(res.status).toBe(404);
      expect(((await res.json()) as ErrorBody).error.code).toBe('NOT_FOUND');
    });
  });

  describe('POST /v1/segments/{id}/refresh', () => {
    it('walks a small community and reports what moved', async () => {
      const created = await h.request(
        '/v1/segments',
        post({ name: 'Walkable', definition: { filter: REACHABLE } }),
      );
      const id = ((await created.json()) as { id: string }).id;
      const res = await h.request(`/v1/segments/${id}/refresh`, post({}));
      expect(res.status, await res.clone().text()).toBe(200);
      const body = (await res.json()) as {
        segmentId: string;
        status: string;
        memberCount: number;
        entered: number;
        left: number;
      };
      expect(body.segmentId).toBe(id);
      expect(body.status).toBe('walked');
      expect(body.memberCount).toBeGreaterThan(0);
      // Idempotent: everybody who still matches already has an open row.
      expect([body.entered, body.left]).toEqual([0, 0]);
    });

    it('takes a POST with no body at all, as curl sends it', async () => {
      const created = await h.request(
        '/v1/segments',
        post({ name: 'Bodiless refresh', definition: { filter: REACHABLE } }),
      );
      const id = ((await created.json()) as { id: string }).id;
      const res = await h.request(`/v1/segments/${id}/refresh`, { method: 'POST' });
      expect(res.status, await res.clone().text()).toBe(200);
      // A write that needs a body still refuses its absence, as the caller's mistake.
      const tag = await h.request('/v1/tags', { method: 'POST' });
      expect(tag.status).toBe(400);
      expect(await tag.json()).toMatchObject({ error: { code: 'USAGE' } });
    });

    it('completes an explicit refresh beyond the inline bound without a worker', async () => {
      // A second workspace, so the two thousand bare members do not slow every
      // other case in this file down.
      const big = await apiHarness();
      try {
        const created = await big.request(
          '/v1/segments',
          post({ name: 'Crowd', definition: { filter: REACHABLE } }),
        );
        const id = ((await created.json()) as { id: string }).id;

        /*
         * Past `INLINE_MEMBER_LIMIT` (2,000). Bare member rows: the bound is on
         * how many people a single statement would have to re-check, and it is
         * `count(*) from members` that is asked, so nothing about them needs to
         * be realistic for this to be the case under test.
         */
        await big.t.db.tenant(big.workspaceId, (tx) =>
          tx.execute(sql`
            insert into members (id) select gen_random_uuid() from generate_series(1, 2100)
          `),
        );

        await big.t.db.tenant(big.workspaceId, (tx) => materialiseSegment(tx, id));
        expect(await big.json(`/v1/segments/${id}`)).toMatchObject({
          refresh: {
            inProgress: true,
            queuedAt: expect.any(String),
            pagesDone: 0,
          },
        });
        await big.t.db.tenant(big.workspaceId, (tx) => refreshSegmentPage(tx, id));
        const partial = await big.json<StatusBody>(`/v1/segments/${id}`);
        expect(partial).toMatchObject({ refresh: { inProgress: true, pagesDone: 1 } });
        expect(partial.evaluatedAt).toBeUndefined();

        const res = await big.request(`/v1/segments/${id}/refresh`, post({}));
        expect(res.status, await res.clone().text()).toBe(200);
        const body = (await res.json()) as { status: string; memberCount?: number };
        expect(body.status).toBe('walked');
        expect(body.memberCount).toBe(0);
        const status = await big.json<StatusBody>(`/v1/segments/${id}`);
        expect(status.evaluatedAt).toEqual(expect.any(String));
        expect(status).toMatchObject({
          refresh: { inProgress: false, queuedAt: null, pagesDone: 2 },
        });
      } finally {
        await big.close();
      }
    });

    it('needs the write scope', async () => {
      const res = await h.request('/v1/segments/Walkable/refresh', {
        ...post({}),
        token: h.readToken,
      });
      expect(res.status).toBe(403);
    });
  });

  describe('the routes above /segments/{id}', () => {
    /**
     * `fields` and `preview` are literal path segments sharing a prefix with a
     * parameter route. Registered the wrong way round, `GET /v1/segments/fields`
     * is a lookup for a segment called "fields" and 404s — which looks like a
     * missing route and is a routing-order bug.
     */
    it('are not read as a segment named "fields" or "preview"', async () => {
      expect((await h.request('/v1/segments/fields')).status).toBe(200);
      expect((await h.request('/v1/segments/preview', post({ filter: REACHABLE }))).status).toBe(
        200,
      );
    });
  });
});
