import { schema } from '@ocmgr/db';
import { addToSegment, createSegment } from '@ocmgr/engine';
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { createApp } from '../src/app.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('scoped reads and reserved labels', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => h?.close());
  afterEach(() => vi.unstubAllEnvs());
  const context = (writeEnabled: boolean, adminEnabled = false) =>
    directContext({
      db: h.t.db,
      workspaceId: h.workspaceId,
      writeEnabled,
      adminEnabled,
      actor: { type: 'user', id: 'scoped-reader' },
    });
  const call = async (name: string, input: unknown, write = true, admin = false) => {
    const tool = TOOLS_BY_NAME.get(name);
    if (!tool) throw new Error(name);
    return tool.handler(context(write, admin), tool.input.parse(input));
  };

  it('requires write scope for recipient emails and coalesces their audit on REST and MCP', async () => {
    vi.stubEnv('OCMGR_LINKS', 'on');
    vi.stubEnv('OCMGR_LINK_POOL_HOSTS', 'goto.community');
    const { memberId, segment } = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const person = await seedIdentity(tx, await seedConnection(tx));
      await tx
        .insert(schema.memberProfiles)
        .values({ memberId: person.memberId, attrs: { email: ['person@example.test'] } });
      const segment = await createSegment(tx, { name: 'Recipients' });
      await addToSegment(tx, { segment: segment.id, memberIds: [person.memberId] });
      return { memberId: person.memberId, segment: segment.id };
    });
    const response = await h.request(
      '/v1/tracked-links',
      post({ target_url: 'https://example.com/meeting', channel: 'email' }),
    );
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    const input = { id, segment, include_emails: true };
    const route = `/v1/tracked-links/${id}/recipients`;
    expect(
      (await h.request(route, { ...post({ segment, include_emails: true }), token: h.readToken }))
        .status,
    ).toBe(403);
    await expect(call('mint_link_recipients', input, false)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    const rest = await h.json<{ csv: string }>(route, post({ segment, include_emails: true }));
    expect(rest.csv).toContain('person@example.test');
    const mcp = await call('mint_link_recipients', input);
    expect(mcp).toMatchObject({ csv: expect.stringContaining('person@example.test') });
    await call('mint_link_recipients', input);
    const audits = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.emails_revealed')),
    );
    expect(audits).toHaveLength(2);
    expect(audits.map((row) => row.after)).toEqual(
      expect.arrayContaining([{ surface: 'rest' }, { surface: 'mcp' }]),
    );
    for (const row of audits) expect(row.subjects).toEqual({ memberIds: [memberId] });
  });

  it('reserves team creation and assignments, including UUID and bulk forms, for admins', async () => {
    const memberId = await h.t.db.tenant(
      h.workspaceId,
      async (tx) => (await seedIdentity(tx, await seedConnection(tx))).memberId,
    );
    expect((await h.request('/v1/tags', post({ name: ' TeAm ' }))).status).toBe(403);
    await expect(call('create_tag', { name: 'team' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const team = await h.json<{ id: string }>('/v1/tags', {
      ...post({ name: 'team' }),
      token: h.adminToken,
    });
    for (const tag of ['team', team.id, ` ${team.id} `]) {
      for (const name of ['tag_member', 'untag_member'])
        await expect(call(name, { member_id: memberId, tag })).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
      await expect(call('tag_members', { member_ids: [memberId], tag })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      for (const suffix of ['', '/remove'])
        expect(
          (await h.request(`/v1/members/${memberId}/tags${suffix}`, post({ tag }))).status,
        ).toBe(403);
    }
    await expect(call('update_tag', { tag: team.id, description: 'Staff' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(call('update_tag', { tag: team.id, name: 'staff' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      call('update_tag', { tag: team.id, name: 'staff' }, true, true),
    ).rejects.toMatchObject({ name: 'ReservedTagError' });
    await expect(
      call('tag_member', { member_id: memberId, tag: team.id }, true, true),
    ).resolves.toMatchObject({ created: true });
    await expect(
      call('untag_member', { member_id: memberId, tag: team.id }, true, true),
    ).resolves.toMatchObject({ removed: true });
    await expect(
      call('tag_member', { member_id: memberId, tag: 'champion' }),
    ).resolves.toMatchObject({ created: true });
    expect((await h.request('/community/v1/tags', post({ name: 'team' }))).status).toBe(403);
  });

  it.each([false, true])(
    'withholds the instance workspace count with hosted=%s',
    async (hosted) => {
      vi.stubEnv('OCMGR_HOSTED', hosted ? '1' : '0');
      vi.stubEnv('OCMGR_MAX_WORKSPACES', '20');
      for (const [token, admin] of [
        [h.readToken, false],
        [h.token, false],
        [h.adminToken, true],
      ] as const) {
        const rest = await h.json<{ workspaceLimit: unknown }>('/v1/settings', { token });
        const mcp = (await call('get_workspace_settings', {}, true, admin)) as {
          workspaceLimit: unknown;
        };
        if (hosted || !admin) {
          expect(rest.workspaceLimit).toBeNull();
          expect(mcp.workspaceLimit).toBeNull();
        } else {
          expect(rest.workspaceLimit).toEqual({ used: 1, max: 20 });
          expect(mcp.workspaceLimit).toEqual(rest.workspaceLimit);
        }
      }
    },
  );

  it('withholds the instance limit when Polar billing identifies the hosted deployment', async () => {
    vi.stubEnv('OCMGR_MAX_WORKSPACES', '20');
    vi.stubEnv('OCMGR_HOSTED', '0');
    const tool = TOOLS_BY_NAME.get('get_workspace_settings');
    if (!tool) throw new Error('Missing settings tool');
    expect(await tool.handler({ ...context(true, true), billingMode: 'polar' }, {})).toMatchObject({
      workspaceLimit: null,
    });
  });

  it('withholds installation diagnostics on hosted REST while keeping workspace figures', async () => {
    vi.stubEnv('OCMGR_HOSTED', '1');
    const queueOps = vi.fn(async () => {
      throw new Error('Instance queue must not be queried');
    });
    const app = createApp({ db: h.t.db, queueOps });
    const response = await app.request('http://api.test/v1/ops', {
      headers: { Authorization: `Bearer ${h.adminToken}` },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      queue: null,
      backups: { known: false, last: null },
      events: { delivery: null },
      instanceJudgment: null,
      routing: { rules: 0 },
    });
    expect(queueOps).not.toHaveBeenCalled();
  });

  it('retains admin gates for sink audiences and segment routing destinations', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    for (const [path, body] of [
      [`/v1/sinks/${id}`, { filter: { segment_id: id } }],
      [`/v1/routing-rules/${id}`, { destination_channel_id: 'C_TEST' }],
    ] as const) {
      const response = await h.request(path, { ...post(body), method: 'PATCH' });
      expect(response.status).toBe(403);
    }
  });
});
