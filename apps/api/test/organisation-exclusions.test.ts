import { schema } from '@ocmgr/db';
import { directContext, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('organisation exclusions REST/MCP parity', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.insert(schema.organisations).values([
        { key: 'domain:a.io', name: 'A', kind: 'email_domain' },
        { key: 'github:a', name: 'A GitHub', kind: 'github_org' },
      ]),
    );
  });
  afterAll(async () => {
    await h?.close();
  });
  it('requires admin on both writes, validates input, and exposes the same reads through REST and MCP', async () => {
    const ctx = directContext({
      db: h.t.db,
      workspaceId: h.workspaceId,
      writeEnabled: true,
      adminEnabled: true,
    });
    const reader = directContext({ db: h.t.db, workspaceId: h.workspaceId, writeEnabled: true });
    for (const path of ['/exclude', '/exclude/remove'])
      expect((await h.request(`/v1/organisations/domain:a.io${path}`, post({}))).status).toBe(403);
    expect(() =>
      TOOL_DEFINITIONS.exclude_organisation.handler(reader, { id: 'domain:a.io' }),
    ).toThrow('admin scope');
    expect(() =>
      TOOL_DEFINITIONS.restore_organisation.handler(reader, { id: 'domain:a.io' }),
    ).toThrow('admin scope');
    expect(
      (
        await h.request('/v1/organisations/domain:a.io/exclude', {
          ...post({ reason: 'x'.repeat(501) }),
          token: h.adminToken,
        })
      ).status,
    ).toBe(400);
    const excluded = await h.json('/v1/organisations/domain:a.io/exclude', {
      ...post({ reason: 'Personal domain' }),
      token: h.adminToken,
    });
    expect(excluded).toMatchObject({ key: 'domain:a.io', dissolved: true });
    expect(
      (
        await h.request('/v1/organisations/domain:a.io/exclude', {
          ...post({}),
          token: h.adminToken,
        })
      ).status,
    ).toBe(409);
    expect(await h.json('/v1/organisations/domain:a.io')).toEqual(
      await TOOL_DEFINITIONS.get_organisation.handler(ctx, { id: 'domain:a.io' }),
    );
    await TOOL_DEFINITIONS.exclude_organisation.handler(ctx, { id: 'github:a' });
    const page = await h.json<{ nextCursor: string }>('/v1/organisations/exclusions?limit=1', {
      token: h.readToken,
    });
    expect(page).toEqual(
      await TOOL_DEFINITIONS.list_organisation_exclusions.handler(ctx, { limit: 1 }),
    );
    expect(await h.json(`/v1/organisations/exclusions?limit=1&cursor=${page.nextCursor}`)).toEqual(
      await TOOL_DEFINITIONS.list_organisation_exclusions.handler(ctx, {
        limit: 1,
        cursor: page.nextCursor,
      }),
    );
    expect(
      await h.json('/v1/organisations/github:a/exclude/remove', {
        method: 'POST',
        token: h.adminToken,
      }),
    ).toMatchObject({ restored: true });
    expect(
      await TOOL_DEFINITIONS.restore_organisation.handler(ctx, { id: 'github:a' }),
    ).toMatchObject({ restored: false });
    expect(
      (
        await h.request('/v1/organisations/domain:missing.io/exclude', {
          ...post({}),
          token: h.adminToken,
        })
      ).status,
    ).toBe(404);
  });
});
