/**
 * Community parity (ADR 0036), at the addresses a client calls.
 *
 * The engine suite (`packages/engine/test/community-parity.test.ts`) proves
 * the queries; this proves the three surfaces agree on them. REST is driven
 * through Hono's `fetch`, MCP through the tool list the MCP server is built
 * from (`TOOLS_BY_NAME`, parsed with the tool's own Zod input exactly as the
 * server parses it), and the CLI has its own suite in
 * `packages/cli/test/community-parity-cli.test.ts`.
 */
import { schema } from '@ocmgr/db';
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

const SOURCE = '/community/v1/source/9301/user';

interface MembersBody {
  members: { memberId: string; name?: string }[];
  total: number;
  sort: string;
}
interface PreviewBody {
  count: number;
}
interface ErrorBody {
  error: { code: string; message: string };
}

const COMMUNITY = { field: 'contact.has_email', op: 'is', value: true };

describe.skipIf(databaseUrl() === null)('community parity over /v1 and MCP', () => {
  let h: ApiHarness;
  let segmentId: string;

  /** An MCP tool, called the way the MCP server calls it. */
  const tool = async <T>(name: string, input: unknown, admin = false): Promise<T> => {
    const definition = TOOLS_BY_NAME.get(name);
    if (definition === undefined) throw new Error(`no tool ${name}`);
    const ctx = directContext({
      db: h.t.db,
      workspaceId: h.workspaceId,
      writeEnabled: true,
      adminEnabled: admin,
      actor: { type: 'api', id: 'mcp-test' },
    });
    return (await definition.handler(ctx, definition.input.parse(input))) as T;
  };

  it('names each account’s connection, and filters members by one connection (F-members-14)', async () => {
    const person = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const [row] = await tx.select().from(schema.identities).limit(1);
      if (!row) throw new Error('missing member');
      const [connection] = await tx
        .select({ name: schema.connections.name })
        .from(schema.connections)
        .where(eq(schema.connections.id, row.connectionId));
      return { ...row, connectionName: connection?.name as string };
    });
    const member = await h.json<{ identities: { identityId: string; connectionName?: string }[] }>(
      `/v1/members/${person.memberId}`,
    );
    expect(member.identities.find((i) => i.identityId === person.id)?.connectionName).toBe(
      person.connectionName,
    );
    const listed = await h.json<{
      members: { memberId: string; accounts?: { connectionName?: string }[] }[];
      total: number;
    }>(`/v1/members?connection=${person.connectionId}&include=accounts&limit=200`);
    expect(listed.members.map((m) => m.memberId)).toContain(person.memberId);
    expect(listed.members[0]?.accounts?.[0]?.connectionName).toBe(person.connectionName);
    const none = await h.json<{ total: number }>(`/v1/members?connection=${crypto.randomUUID()}`);
    expect(none.total).toBe(0);
    expect((await h.request('/v1/members?connection=not-an-id')).status).toBe(400);
    expect(
      await tool<{ total: number }>('search_members', {
        filters: { connection: person.connectionId },
      }),
    ).toMatchObject({ total: listed.total });
  });

  it('untags names containing slashes by id and by encoded name across REST and MCP', async () => {
    const eventId = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const [person] = await tx.select().from(schema.identities).limit(1);
      if (!person) throw new Error('missing member');
      const connection = person.connectionId;
      const [event] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: connection,
          identityId: person.id,
          externalId: 'slash-tag',
          type: 'issue',
          occurredAt: new Date(),
        })
        .returning();
      return event?.id as string;
    });
    for (const mode of ['id', 'name', 'mcp']) {
      const tag = await h.json<{ tagId: string }>(
        `/v1/activity/${eventId}/tags`,
        post({ tag: 'feedback/docs' }),
      );
      if (mode === 'mcp') {
        expect(await tool('untag_activity', { event_id: eventId, tag: tag.tagId })).toMatchObject({
          changed: true,
        });
      } else {
        const token = mode === 'id' ? tag.tagId : encodeURIComponent('feedback/docs');
        const response = await h.request(`/v1/activity/${eventId}/tags/${token}`, {
          method: 'DELETE',
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ tagId: tag.tagId, changed: true });
      }
      expect(await h.json('/v1/activity?tags=feedback%2Fdocs')).toMatchObject({ events: [] });
    }
  });

  beforeAll(async () => {
    h = await apiHarness();
    for (const [id, fullName, email] of [
      ['ada', 'Ada Lovelace', 'ada@engines.example'],
      ['grace', 'Grace Hopper', 'grace@navy.example'],
      ['alan', 'Alan Turing', 'alan@bletchley.example'],
    ] as const) {
      await h.request(SOURCE, post({ id, fullName, email }));
    }
    const created = await h.json<{ id: string }>(
      '/v1/segments',
      post({
        name: 'Engineers',
        definition: { filter: { field: 'contact.name', op: 'contains', value: 'Ada' } },
      }),
    );
    segmentId = created.id;
    const grace = await h.json<MembersBody>('/v1/members?query=Grace');
    await h.request(
      `/v1/segments/${segmentId}/members`,
      post({ member_ids: [grace.members[0]?.memberId] }),
    );
  });

  afterAll(async () => {
    await h?.close();
  });

  describe('search_members with `segment`', () => {
    it('returns exactly the segment’s members on REST and MCP, by id or by name', async () => {
      const status = await h.json<{ memberCount: number }>(`/v1/segments/${segmentId}`);
      const rest = await h.json<MembersBody>(`/v1/members?segment=${segmentId}`);
      const byName = await h.json<MembersBody>('/v1/members?segment=engineers');
      const mcp = await tool<MembersBody>('search_members', { segment: segmentId });
      const names = (b: MembersBody) => b.members.map((m) => m.name).sort();
      expect(names(rest)).toEqual(['Ada Lovelace', 'Grace Hopper']);
      expect(names(byName)).toEqual(names(rest));
      expect(names(mcp)).toEqual(names(rest));
      expect(rest.total).toBe(status.memberCount);
    });

    it('narrows the export to the same people', async () => {
      const body = await h.json<{ members: number; content: string }>(
        `/v1/export?format=csv&segment=${segmentId}`,
      );
      expect(body.members).toBe(2);
      expect(body.content).toContain('Ada Lovelace');
      expect(body.content).not.toContain('Alan Turing');
      const mcp = await tool<{ members: number }>('export_members', {
        filter: { segment: segmentId },
      });
      expect(mcp.members).toBe(2);
    });

    it('answers NOT_FOUND for a segment the workspace does not have', async () => {
      const res = await h.request('/v1/members?segment=nobody-made-this');
      expect(res.status).toBe(404);
    });
  });

  describe('search_members with `filter`', () => {
    it('matches preview_segment for the same tree, as JSON and as base64url', async () => {
      const preview = await h.json<PreviewBody>(
        '/v1/segments/preview',
        post({ filter: COMMUNITY }),
      );
      const json = await h.json<MembersBody>(
        `/v1/members?filter=${encodeURIComponent(JSON.stringify(COMMUNITY))}`,
      );
      const b64 = await h.json<MembersBody>(
        `/v1/members?filter=${Buffer.from(JSON.stringify(COMMUNITY)).toString('base64url')}`,
      );
      const mcp = await tool<MembersBody>('search_members', { filter: COMMUNITY });
      expect(json.total).toBe(preview.count);
      expect(b64.total).toBe(preview.count);
      expect(mcp.total).toBe(preview.count);
      const exported = await h.json<{ members: number }>(
        `/v1/export?format=json&filter=${encodeURIComponent(JSON.stringify(COMMUNITY))}`,
      );
      expect(exported.members).toBe(preview.count);
    });

    it('refuses an invalid tree with the path, on both surfaces', async () => {
      const bad = { all: [COMMUNITY, { field: 'contact.name', op: 'between', value: [1, 2] }] };
      const res = await h.request(`/v1/members?filter=${encodeURIComponent(JSON.stringify(bad))}`);
      expect(res.status).toBe(400);
      const body = (await res.json()) as ErrorBody;
      expect(body.error.code).toBe('USAGE');
      expect(body.error.message).toMatch(/all\[1\]\.op/);
      await expect(tool('search_members', { filter: bad })).rejects.toThrow(/all\[1\]\.op/);
    });

    it('accepts a padded base64url tree and rejects incomplete padding', async () => {
      const encoded = Buffer.from(JSON.stringify(COMMUNITY)).toString('base64url');
      expect((await h.request(`/v1/members?filter=${encoded}==`)).status).toBe(200);
      expect((await h.request(`/v1/members?filter=${encoded}=`)).status).toBe(400);
    });

    it('refuses a trailing base64url digit that the decoder would silently discard', async () => {
      // Complete the last three-byte group with JSON whitespace.
      const json = JSON.stringify(COMMUNITY);
      const encoded = Buffer.from(json.padEnd(Math.ceil(json.length / 3) * 3)).toString(
        'base64url',
      );
      const res = await h.request(`/v1/export?filter=${encoded}A`);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        error: { code: 'USAGE', message: expect.stringContaining('filter') },
      });
    });

    it('refuses a base64url tree with invalid UTF-8 instead of silently changing the filter', async () => {
      const filter = Buffer.concat([
        Buffer.from('{"field":"contact.name","op":"contains","value":"'),
        Buffer.of(0xff),
        Buffer.from('"}'),
      ]).toString('base64url');
      const res = await h.request(`/v1/members?filter=${filter}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        error: { code: 'USAGE', message: expect.stringContaining('filter') },
      });
    });

    it('refuses a parameter that is not a tree at all, naming it', async () => {
      const res = await h.request('/v1/members?filter=not%20json');
      expect(res.status).toBe(400);
      expect(((await res.json()) as ErrorBody).error.message).toMatch(/filter/);
    });
  });

  it('sorts newest first with `first_seen`', async () => {
    const body = await h.json<MembersBody>('/v1/members?sort=first_seen');
    expect(body.sort).toBe('first_seen');
    expect(body.members.length).toBe(3);
  });

  describe('list_organisations: staff out by default (decision 7)', () => {
    interface OrgsBody {
      organisations: { key: string; members: number }[];
      total: number;
    }
    beforeAll(async () => {
      for (const [id, fullName, email] of [
        ['cara', 'Cara Customer', 'cara@acme.io'],
        ['stu', 'Stu Staff', 'stu@acme.io'],
        ['owen', 'Owen Ours', 'owen@ourco.io'],
      ] as const) {
        await h.request(SOURCE, post({ id, fullName, email }));
      }
      // Stu and Owen are on our team: the reserved tag says so. (A pushed
      // address is not verified, so a team domain would not reach them.)
      for (const name of ['Stu', 'Owen']) {
        const found = await h.json<MembersBody>(`/v1/members?query=${name}`);
        const response = await h.request(`/v1/members/${found.members[0]?.memberId}/tags`, {
          ...post({ tag: 'team' }),
          token: h.adminToken,
        });
        expect(response.ok).toBe(true);
      }
    });

    it('excludes staff by default and includes them with team=true, on REST and MCP', async () => {
      const byKey = (b: OrgsBody) => new Map(b.organisations.map((o) => [o.key, o.members]));
      const community = await h.json<OrgsBody>('/v1/organisations?min_members=0');
      const everybody = await h.json<OrgsBody>('/v1/organisations?team=true&min_members=0');
      expect(byKey(community).get('domain:acme.io')).toBe(1);
      expect(byKey(community).has('domain:ourco.io')).toBe(false);
      expect(byKey(everybody).get('domain:acme.io')).toBe(2);
      expect(byKey(everybody).get('domain:ourco.io')).toBe(1);
      expect(everybody.total).toBe(community.total + 1);
      const mcp = await tool<OrgsBody>('list_organisations', { filters: { min_members: 0 } });
      expect(byKey(mcp)).toEqual(byKey(community));
      const mcpAll = await tool<OrgsBody>('list_organisations', {
        filters: { team: true, min_members: 0 },
      });
      expect(byKey(mcpAll)).toEqual(byKey(everybody));
      const exported = await h.json<{ organisations: number }>(
        '/v1/export/organisations?format=json&min_members=0',
      );
      expect(exported.organisations).toBe(community.total);
    });

    it('scopes list_activity by organisation', async () => {
      const res = await h.request('/v1/activity?organisation=domain%3Aacme.io');
      expect(res.status).toBe(200);
    });

    it('takes an organisation as a note subject', async () => {
      const org = await h.json<{ id: string }>('/v1/organisations/domain%3Aacme.io');
      const created = await h.json<{ targetType: string; targetId: string }>(
        '/v1/notes',
        post({
          targetType: 'organisation',
          targetId: org.id,
          body: 'Renewal in March.',
          requestId: 'org-note-1',
        }),
      );
      expect(created).toMatchObject({ targetType: 'organisation', targetId: org.id });
      const listed = await h.json<{ notes: { body: string }[] }>(
        `/v1/notes?targetType=organisation&targetId=${org.id}`,
      );
      expect(listed.notes.map((n) => n.body)).toEqual(['Renewal in March.']);
      const mcp = await tool<{ notes: { body: string }[] }>('list_notes', {
        targetType: 'organisation',
        targetId: org.id,
      });
      expect(mcp.notes).toHaveLength(1);
    });
  });

  describe('bulk and triage (decisions 4 and 5)', () => {
    it('refuses empty bulk filters while keeping explicit all and narrow selections', async () => {
      for (const path of ['/v1/tags/preview/members', `/v1/segments/${segmentId}/members`]) {
        for (const filter of [
          { query: '  ' },
          { company: '' },
          { organisation: ' ' },
          { segment: ' ' },
          { segment_status: '  ' },
          { segment: segmentId, segment_status: '  ' },
          { tags: [] },
          { tags: [' '] },
          {},
          { show_snoozed: true },
          { team: false },
          { team: false, show_snoozed: true },
        ]) {
          const res = await h.request(path, post({ filter, dry_run: true }));
          expect(await res.json(), JSON.stringify({ path, filter })).toMatchObject({
            error: { code: 'USAGE' },
          });
          expect(res.status).toBe(400);
        }
        const all = await h.json<{ selected: number }>(path, post({ all: true, dry_run: true }));
        expect(all.selected).toBeGreaterThan(1);
        expect(
          await h.json(path, post({ filter: { query: 'Grace Hopper' }, dry_run: true })),
        ).toMatchObject({ selected: 1, dryRun: true });
        expect(
          await h.json(
            path,
            post({ filter: { query: 'Grace Hopper', team: false }, dry_run: true }),
          ),
        ).toMatchObject({ selected: 1, dryRun: true });
      }
    });

    it('reads a JSON null body as no body', async () => {
      expect((await h.request(`/v1/segments/${segmentId}/refresh`, post(null))).status).toBe(200);
    });

    it('refuses a discarded preview on a path-only POST', async () => {
      for (const flag of ['dry_run', 'dryRun']) {
        const res = await h.request(`/v1/segments/${segmentId}/refresh`, post({ [flag]: true }));
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({
          error: { code: 'USAGE', message: expect.stringContaining(flag) },
        });
      }
    });

    it('refuses a preview wrapped in an array before a path-only POST can run', async () => {
      const res = await h.request(`/v1/segments/${segmentId}/refresh`, post([{ dry_run: true }]));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: 'USAGE' } });
    });

    it.each(['dry_run=', 'dry_run=false&dry_run=true'])(
      'refuses ambiguous DELETE preview flags %s',
      async (query) => {
        const res = await h.request(`/v1/tags/${crypto.randomUUID()}?${query}`, {
          method: 'DELETE',
        });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({
          error: { code: 'USAGE', message: expect.stringContaining('dry_run') },
        });
      },
    );

    it('rejects invalid UTF-8 before storing a silently changed tag name', async () => {
      const tags = () =>
        h.t.db.tenant(h.workspaceId, (tx) =>
          tx.select({ id: schema.tags.id }).from(schema.tags).orderBy(schema.tags.id),
        );
      const before = await tags();
      const body = Buffer.concat([
        Buffer.from('{"name":"bad-name-'),
        Buffer.from([0xff]),
        Buffer.from('"}'),
      ]);
      const res = await h.request('/v1/tags', { method: 'POST', body });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        error: { code: 'USAGE', message: expect.stringContaining('UTF-8') },
      });
      expect(await tags()).toEqual(before);
    });

    it('refuses a discarded preview in a DELETE body and preserves the tag', async () => {
      const tag = await h.json<{ id: string }>('/v1/tags', post({ name: 'preview-delete' }));
      const path = `/v1/tags/${tag.id}`;
      for (const body of [
        { dry_run: true },
        [{ dry_run: true }],
        JSON.stringify({ dry_run: true }),
      ]) {
        const res = await h.request(path, { ...post(body), method: 'DELETE' });
        expect(await res.json()).toMatchObject({ error: { code: 'USAGE' } });
        expect(res.status).toBe(400);
      }
      expect(await h.json(`${path}?dry_run=true`, { method: 'DELETE' })).toMatchObject({
        dryRun: true,
        id: tag.id,
      });
      expect(await h.json(`${path}/delete`, post({ dry_run: true }))).toMatchObject({
        dryRun: true,
        id: tag.id,
      });
      expect(await h.json(path, { method: 'DELETE' })).toMatchObject({ dryRun: false, id: tag.id });
    });

    it('tag_members tags a set on REST and MCP, one audit row per member', async () => {
      const all = await h.json<MembersBody>('/v1/members?limit=3');
      const ids = all.members.map((m) => m.memberId);
      const rest = await h.json<{ changed: number; auditIds: string[] }>(
        '/v1/tags/cohort/members',
        post({ member_ids: ids }),
      );
      expect(rest.changed).toBe(ids.length);
      expect(rest.auditIds).toHaveLength(ids.length);
      const tagged = await h.json<MembersBody>('/v1/members?tag=cohort&limit=50');
      expect(tagged.total).toBe(ids.length);
      // `tags` is the name /openapi.json documents and must apply the filter.
      const documented = await h.json<MembersBody>('/v1/members?tags=cohort&limit=50');
      expect(documented.total).toBe(ids.length);
      const exported = await h.json<{ members: number }>('/v1/export?tags=cohort&format=json');
      expect(exported.members).toBe(ids.length);
      const off = await tool<{ changed: number; action: string }>('tag_members', {
        member_ids: ids.slice(0, 1),
        tag: 'cohort',
        remove: true,
      });
      expect(off).toMatchObject({ changed: 1, action: 'removed' });
    });

    it('refuses more than 10,000 tag or segment additions before resolving members', async () => {
      const ids = Array.from({ length: 10_001 }, () => crypto.randomUUID());
      for (const path of ['/v1/tags/cohort/members', `/v1/segments/${segmentId}/members`]) {
        const res = await h.request(path, post({ member_ids: ids }));
        expect(res.status).toBe(400);
        const body = (await res.json()) as ErrorBody;
        expect(body.error.code).toBe('USAGE');
        expect(body.error.message).toMatch(/10000/);
      }
    });

    it('still refuses 501 segment removals with the count', async () => {
      const ids = Array.from({ length: 501 }, () => crypto.randomUUID());
      const res = await h.request(
        `/v1/segments/${segmentId}/members/remove`,
        post({ member_ids: ids }),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as ErrorBody;
      expect(body.error.code).toBe('USAGE');
      expect(body.error.message).toMatch(/501/);
    });

    it('list_activity takes needs_reply and title on REST and MCP', async () => {
      const replies = await h.request('/v1/activity?needs_reply=true&include=totals');
      expect(replies.status).toBe(200);
      const titled = await h.json<{ events: unknown[] }>('/v1/activity?title=nothing-has-this');
      expect(titled.events).toEqual([]);
      const mcp = await tool<{ events: unknown[] }>('list_activity', {
        filters: { needs_reply: true, title: 'x', team: true },
      });
      expect(mcp.events).toEqual([]);
    });

    it.each([
      ['/v1/export', 'member_ids'],
      ['/v1/export/organisations', 'organisation_ids'],
    ])('rejects an empty selection instead of exporting every row from %s', async (path, field) => {
      for (const query of [`${field}=`, `${field}=%20,%20&${field}=,&download=1`]) {
        const response = await h.request(`${path}?format=json&${query}`);
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          error: { code: 'USAGE', message: expect.stringContaining(field) },
        });
      }
    });

    it('export_members takes an explicit selection', async () => {
      const all = await h.json<MembersBody>('/v1/members?limit=2');
      const ids = all.members.map((m) => m.memberId);
      const body = await h.json<{ members: number }>(
        `/v1/export?format=json&member_ids=${ids.join(',')}`,
      );
      expect(body.members).toBe(2);
      const repeated = new URLSearchParams({ format: 'json' });
      for (const id of ids) repeated.append('member_ids', id);
      expect(await h.json(`/v1/export?${repeated}`)).toMatchObject({ members: 2 });
    });
  });
  describe('statuses, segment routing, custom fields and tags (decisions 6, 9, 10)', () => {
    const patch = (body: unknown) => ({ method: 'PATCH', body: JSON.stringify(body) });
    const STATUSES = [
      { key: 'to-contact', label: 'To contact', tone: 'accent' },
      { key: 'done', label: 'Done', tone: 'healthy' },
    ];

    it('keeps a status vocabulary on the segment and refuses a label outside it', async () => {
      const updated = await h.json<{ statuses: { label: string; tone: string }[] }>(
        `/v1/segments/${segmentId}`,
        patch({ statuses: STATUSES }),
      );
      expect(updated.statuses).toEqual(STATUSES);
      const listed = await tool<{ segments: { id: string; statuses: unknown[] }[] }>(
        'list_segments',
        {},
      );
      expect(listed.segments.find((x) => x.id === segmentId)?.statuses).toEqual(STATUSES);

      const ada = await h.json<MembersBody>('/v1/members?query=Ada');
      const adaId = ada.members[0]?.memberId as string;
      const refused = await h.request(
        `/v1/segments/${segmentId}/members/${adaId}/status`,
        post({ status: 'Somewhere else' }),
      );
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as ErrorBody).error.message).toMatch(/to-contact/);
      await expect(
        tool('set_segment_member_status', { segment: segmentId, memberId: adaId, status: 'Nope' }),
      ).rejects.toThrow(/to-contact/);

      // Ada is in by the filter, not the explicit list: her status still sticks.
      const set = await h.json<{ status: string }>(
        `/v1/segments/${segmentId}/members/${adaId}/status`,
        post({ status: 'to-contact' }),
      );
      expect(set.status).toBe('to-contact');
      const read = await h.json<{ status: string }>(
        `/v1/segments/${segmentId}/members/${adaId}/status`,
      );
      expect(read.status).toBe('to-contact');
    });

    it('sets a status on several at once, and search narrows by it', async () => {
      const members = await h.json<MembersBody>(`/v1/members?segment=${segmentId}`);
      const ids = members.members.map((m) => m.memberId);
      const bulk = await h.json<{ changed: number; memberIds: string[] }>(
        `/v1/segments/${segmentId}/members/status`,
        post({ memberIds: ids, status: 'done' }),
      );
      expect(bulk.memberIds.sort()).toEqual([...ids].sort());
      expect(bulk.changed).toBe(ids.length);
      const done = await h.json<MembersBody>(
        `/v1/members?segment=${segmentId}&segment_status=done&include=status`,
      );
      expect(done.total).toBe(ids.length);
      const mcp = await tool<{ total: number; members: { segmentStatus?: string }[] }>(
        'search_members',
        { segment: segmentId, segment_status: 'done', include: ['status'] },
      );
      expect(mcp.total).toBe(ids.length);
      expect(mcp.members.every((m) => m.segmentStatus === 'done')).toBe(true);
    });

    it('narrows an export by segment_status, the way the table does', async () => {
      // One of them back to "to contact": the export for "done" must leave her out.
      const members = await h.json<MembersBody>(`/v1/members?segment=${segmentId}`);
      const [first, ...rest] = members.members.map((m) => m.memberId);
      await h.request(
        `/v1/segments/${segmentId}/members/${first}/status`,
        post({ status: 'to-contact' }),
      );
      const rows = await h.json<{ members: number }>(
        `/v1/export?format=json&segment=${segmentId}&segment_status=done`,
      );
      expect(rows.members).toBe(rest.length);
      const mcp = await tool<{ members: number }>('export_members', {
        format: 'json',
        filter: { segment: segmentId, segment_status: 'to-contact' },
      });
      expect(mcp.members).toBe(1);
    });

    it('refuses a ninth status and an unknown tone', async () => {
      const nine = Array.from({ length: 9 }, (_, i) => ({
        key: `s${i}`,
        label: `S${i}`,
        tone: 'muted',
      }));
      const res = await h.request(`/v1/segments/${segmentId}`, patch({ statuses: nine }));
      expect(res.status).toBe(400);
      const tone = await h.request(
        `/v1/segments/${segmentId}`,
        patch({ statuses: [{ key: 'hot', label: 'Hot', tone: 'sentiment' }] }),
      );
      expect(tone.status).toBe(400);
    });

    it('creates a segment routing rule over REST, with no source', async () => {
      const connectionId = await h.t.db.tenant(h.workspaceId, async (tx) => {
        const id = await seedConnection(tx, 'slack');
        await tx
          .update(schema.connections)
          .set({ config: { connector: 'slack' } })
          .where(eq(schema.connections.id, id));
        return id;
      });
      const rule = await h.json<{
        source?: string;
        eventTypes: string[];
        filter: { segment?: string };
        segment?: { id: string; name: string };
      }>('/v1/routing-rules', {
        method: 'POST',
        token: h.adminToken,
        body: JSON.stringify({
          name: 'Engineers → #community',
          event_types: ['segment.entered'],
          filter: { segment: segmentId },
          destination_connection_id: connectionId,
          destination_channel_id: 'C0COMMUNITY',
          enabled: false,
        }),
      });
      expect(rule.source).toBeUndefined();
      expect(rule.eventTypes).toEqual(['segment.entered']);
      expect(rule.segment).toMatchObject({ id: segmentId, name: 'Engineers' });

      const mixed = await h.request('/v1/routing-rules', {
        method: 'POST',
        token: h.adminToken,
        body: JSON.stringify({
          name: 'Both',
          source: 'github',
          event_types: ['segment.entered'],
          filter: { segment: segmentId },
          destination_connection_id: connectionId,
          destination_channel_id: 'C0COMMUNITY',
          enabled: false,
        }),
      });
      expect(mixed.status).toBe(400);
      const listed = await h.json<{ rules: { segment?: { id: string } }[] }>('/v1/routing-rules', {
        token: h.adminToken,
      });
      expect(listed.rules.some((r) => r.segment?.id === segmentId)).toBe(true);
    });

    it('returns custom fields on the table with include=custom', async () => {
      const ada = await h.json<MembersBody>('/v1/members?query=Ada');
      const adaId = ada.members[0]?.memberId as string;
      await h.json(
        `/v1/members/${adaId}/custom-fields`,
        post({ field: 'plan', value: 'Enterprise' }),
      );
      const body = await h.json<{ members: { customFields?: Record<string, string> }[] }>(
        '/v1/members?query=Ada&include=custom',
      );
      expect(body.members[0]?.customFields).toMatchObject({ plan: 'Enterprise' });
    });

    it('renames a tag and describes it, and refuses to rename team', async () => {
      await h.json('/v1/tags', post({ name: 'speakr' }));
      const renamed = await h.json<{ name: string; description?: string | null }>(
        '/v1/tags/speakr',
        patch({ name: 'speaker', description: 'Gave a talk' }),
      );
      expect(renamed).toMatchObject({ name: 'speaker', description: 'Gave a talk' });
      const mcp = await tool<{ name: string }>('update_tag', {
        tag: 'speaker',
        description: 'Gave a talk at a meetup',
      });
      expect(mcp.name).toBe('speaker');
      // The reserved tag answers CONFLICT for renames as well as deletion.
      const team = await h.request('/v1/tags/team', {
        ...patch({ name: 'staff' }),
        token: h.adminToken,
      });
      expect(team.status).toBe(409);
      const into = await h.request('/v1/tags/speaker', {
        ...patch({ name: 'team' }),
        token: h.adminToken,
      });
      expect(into.status).toBe(409);
    });
  });
  describe('merge_members (decision 8)', () => {
    /** The two members the undo left behind: the ids a second merge must name. */
    let split: string[] = [];
    const idOf = async (name: string) =>
      (await h.json<MembersBody>(`/v1/members?query=${encodeURIComponent(name)}`)).members[0]
        ?.memberId as string;

    beforeAll(async () => {
      for (const [id, fullName, email] of [
        ['m-a', 'Mira Merge', 'mira@one.example'],
        ['m-b', 'Mira M', 'mira@two.example'],
        ['m-c', 'Otto Other', 'otto@three.example'],
        ['m-d', 'Otto O', 'otto@four.example'],
      ] as const) {
        await h.request(SOURCE, post({ id, fullName, email }));
      }
    });

    it('writes a pinned manual link over REST, and undoing it needs admin and a reason', async () => {
      const [a, b] = [await idOf('Mira Merge'), await idOf('Mira M')];
      const merged = await h.json<{
        memberId: string;
        linkId: string;
        method: string;
        pinned: boolean;
      }>(`/v1/members/${a}/merge`, post({ other_member_id: b }));
      expect(merged).toMatchObject({ method: 'manual', pinned: true });
      const links = await h.json<{ links: { linkId: string; method: string; pinned: boolean }[] }>(
        `/v1/links?member_id=${merged.memberId}`,
      );
      expect(links.links.find((l) => l.linkId === merged.linkId)).toMatchObject({
        method: 'manual',
        pinned: true,
      });

      const asWriter = await h.request(`/v1/links/${merged.linkId}?reason=wrong`, {
        method: 'DELETE',
      });
      expect(asWriter.status).toBe(409);
      const noReason = await h.request(`/v1/links/${merged.linkId}`, {
        method: 'DELETE',
        token: h.adminToken,
      });
      expect(noReason.status).toBe(400);
      const undone = await h.json<{ members: string[]; negativeGroupId?: string }>(
        `/v1/links/${merged.linkId}?reason=${encodeURIComponent('two people after all')}`,
        { method: 'DELETE', token: h.adminToken },
      );
      expect(undone.members).toHaveLength(2);
      expect(undone.negativeGroupId).toBeDefined();
      split = undone.members;
    });

    it('refuses across that "not the same" on MCP, and explicitly overrides it without a reason', async () => {
      const [a, b] = split;
      await expect(
        tool('merge_members', { member_id: a, other_member_id: b, reason: 'again' }),
      ).rejects.toThrow(/not the same person/);
      const over = await tool<{ assertionsRevoked: number; pinned: boolean }>('merge_members', {
        member_id: a,
        other_member_id: b,
        override_assertion: true,
      });
      expect(over.assertionsRevoked).toBeGreaterThan(0);
      expect(over.pinned).toBe(true);
    });

    it('answers CONFLICT over REST for a standing assertion', async () => {
      const [c, d] = [await idOf('Otto Other'), await idOf('Otto O')];
      const merged = await h.json<{ linkId: string }>(
        `/v1/members/${c}/merge`,
        post({ other_member_id: d, reason: 'looked alike' }),
      );
      const undone = await h.json<{ members: string[] }>(
        `/v1/links/${merged.linkId}?reason=${encodeURIComponent('different')}`,
        { method: 'DELETE', token: h.adminToken },
      );
      const [x, y] = undone.members;
      // The dry run reports the same refusal as data, over REST and MCP.
      const preview = await h.json<{
        dryRun: boolean;
        preview: {
          wouldMerge: boolean;
          refusal?: { reason: string; message: string };
          notSame: { reason?: string; byType: string }[];
        };
      }>(`/v1/members/${x}/merge`, post({ other_member_id: y, dry_run: true }));
      expect(preview).toMatchObject({
        dryRun: true,
        preview: {
          wouldMerge: false,
          refusal: { reason: 'not_same' },
          notSame: [{ reason: 'different' }],
        },
      });
      expect(
        await tool('merge_members', { member_id: x, other_member_id: y, dry_run: true }),
      ).toMatchObject({ preview: { refusal: { reason: 'not_same' } } });
      const refused = await h.request(
        `/v1/members/${x}/merge`,
        post({ other_member_id: y, reason: 'looked alike again' }),
      );
      expect(refused.status).toBe(409);
      const body = (await refused.json()) as ErrorBody & { error: { hint?: string } };
      expect(body.error.code).toBe('CONFLICT');
      expect(body.error.hint).toMatch(/override_assertion/);
    });
  });

  it('classifies Slack bots over REST and MCP, with a dry run, and the same counts', async () => {
    const dryRest = await h.request('/v1/non-person-accounts/classify', {
      ...post({ dry_run: true }),
      token: h.adminToken,
    });
    expect(dryRest.status, await dryRest.clone().text()).toBe(200);
    const counted = (await dryRest.json()) as { dryRun: boolean; excludedMembers: number };
    expect(counted.dryRun).toBe(true);
    expect(await tool('classify_non_person_accounts', { dry_run: true }, true)).toMatchObject({
      dryRun: true,
      excludedMembers: counted.excludedMembers,
    });
    // Needs admin: it changes how many people the community has.
    await expect(tool('classify_non_person_accounts', { dry_run: true })).rejects.toThrow();
    const refused = await h.request('/v1/non-person-accounts/classify', post({ dry_run: true }));
    expect(refused.status).toBe(403);
    const missing = await h.request(
      '/v1/members/00000000-0000-4000-8000-000000000000/clear-non-person',
      { ...post({ reason: 'No such member' }), token: h.adminToken },
    );
    expect(missing.status).toBe(404);
  });
});
