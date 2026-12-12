import { schema } from '@ocmgr/db';
import { rebuildOrganisations } from '@ocmgr/engine';
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity, seedIngestRun } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('organisation alias REST/MCP parity', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.insert(schema.organisations).values([
        { key: 'domain:a.io', name: 'A', kind: 'email_domain' },
        { key: 'github:a', name: 'A', kind: 'github_org' },
      ]),
    );
  });
  afterAll(async () => {
    await h?.close();
  });
  it('requires admin, lists before the id route, and resolves aliases on detail reads', async () => {
    const input = { canonical: 'domain:a.io', alias: 'github:a' };
    expect((await h.request('/v1/organisations/aliases', post(input))).status).toBe(403);
    expect(
      (await h.request('/v1/organisations/aliases', { ...post(input), token: h.adminToken }))
        .status,
    ).toBe(200);
    const ctx = directContext({
      db: h.t.db,
      workspaceId: h.workspaceId,
      writeEnabled: true,
      adminEnabled: true,
    });
    const tool = TOOLS_BY_NAME.get('list_organisation_aliases');
    if (!tool) throw new Error('missing tool');
    expect(await h.json('/v1/organisations/aliases')).toEqual(await tool.handler(ctx, {}));
    expect(await h.json('/v1/organisations/github:a')).toMatchObject({
      key: 'domain:a.io',
      aliases: ['github:a'],
    });
    const unlink = TOOLS_BY_NAME.get('unalias_organisation');
    if (!unlink) throw new Error('missing tool');
    await unlink.handler(ctx, input);
    expect(await h.json('/v1/organisations/aliases')).toEqual({ aliases: [] });
  });
  it('resolves linked keys and retained UUIDs in v2 membership pages and counts, and reverses on unlink', async () => {
    const canonical = 'domain:new.example';
    const alias = 'domain:old.example';
    const { current, old, aliasId } = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connection = await seedConnection(tx);
      const run = await seedIngestRun(tx, connection);
      const current = await seedIdentity(tx, connection, { activity: 1 });
      const old = await seedIdentity(tx, connection, { activity: 1 });
      for (const [identity, email] of [
        [current, 'c@new.example'],
        [old, 'a@old.example'],
      ] as const) {
        await tx.insert(schema.observations).values({
          identityId: identity.id,
          ingestRunId: run,
          field: 'email',
          value: email,
          valueNorm: email,
          verified: true,
          observedAt: new Date(),
        });
      }
      await rebuildOrganisations(tx);
      const organisations = await tx.select().from(schema.organisations);
      const aliasId = organisations.find((o) => o.key === alias)?.id;
      if (!aliasId) throw Error('missing alias source organisation');
      return { current, old, aliasId };
    });
    const change = (unlink = false) =>
      h.request(`/v1/organisations/aliases${unlink ? '/remove' : ''}`, {
        ...post({ canonical, alias }),
        token: h.adminToken,
      });
    async function expectPeople(reference: string, members: string[]) {
      for (const endpoint of ['contacts', 'activities']) {
        const query = new URLSearchParams({
          cols: 'recordCount,contactId',
          organizationId: reference,
          limit: '1',
        });
        const people = [];
        for (let i = 0; i < members.length; i++) {
          const page = await h.json<{
            data: { id: string; contactId?: string }[];
            meta: { recordCount: number; nextCursor: string | null };
          }>(`/api/v2/${endpoint}?${query}`);
          expect(page.meta.recordCount).toBe(members.length);
          expect(page.data).toHaveLength(1);
          people.push(endpoint === 'contacts' ? page.data[0]?.id : page.data[0]?.contactId);
          if (i === members.length - 1) expect(page.meta.nextCursor).toBeNull();
          else {
            expect(page.meta.nextCursor).toEqual(expect.any(String));
            query.set('cursor', page.meta.nextCursor as string);
          }
        }
        expect(people.sort()).toEqual(members.map((id) => `c_${id}`).sort());
      }
    }
    expect((await change()).status).toBe(200);
    for (const ref of [canonical, alias.toUpperCase(), `o_${aliasId.toUpperCase()}`])
      await expectPeople(ref, [current.memberId, old.memberId]);
    expect((await change(true)).status).toBe(200);
    for (const ref of [alias, aliasId]) await expectPeople(ref, [old.memberId]);
  });
});
