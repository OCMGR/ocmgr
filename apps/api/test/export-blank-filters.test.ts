/**
 * An export with a blank filter used to hand over every row: the readers treat
 * a blank as "no filter", so `segment=$SEGMENT` with the variable unset
 * exported the whole community. The CLI already refused blanks.
 */
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('blank filters on exports', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
    for (const id of ['ada', 'grace']) {
      const response = await h.request(
        '/community/v1/source/9301/user',
        post({ id, fullName: id, email: `${id}@example.com` }),
      );
      expect(response.status, await response.text()).toBe(202);
    }
  });
  afterAll(async () => {
    await h?.close();
  });

  const tool = async (name: string, input: unknown) => {
    const definition = TOOLS_BY_NAME.get(name);
    if (definition === undefined) throw new Error(`no tool ${name}`);
    const ctx = directContext({
      db: h.t.db,
      workspaceId: h.workspaceId,
      writeEnabled: true,
      adminEnabled: true,
      actor: { type: 'api', id: 'mcp-test' },
    });
    return definition.handler(ctx, definition.input.parse(input));
  };

  it.each([
    ['/v1/export?segment=', 'segment'],
    ['/v1/export?query=%20', 'query'],
    ['/v1/export?tags=,', 'tags'],
    ['/v1/export?filter=&download=1', 'filter'],
    // The first value is the one a single filter reads.
    ['/v1/export?segment=&segment=Engineers', 'segment'],
    ['/v1/export/organisations?tag=', 'tag'],
    ['/v1/export/activity?organisation=', 'organisation'],
    ['/v1/export/event-attendance?member_id=', 'member_id'],
    ['/v1/presence/export?from=2026-01-01&to=2026-01-02&connectionId=', 'connectionId'],
  ])('refuses %s', async (path, name) => {
    const response = await h.request(path, { token: h.adminToken });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: 'USAGE', message: `No value was given for: ${name}. Nothing was exported.` },
    });
  });

  it('never silently chooses one of two conflicting export filters', async () => {
    const response = await h.request('/v1/export?format=json&query=ada&query=grace');
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: 'USAGE', message: expect.stringContaining('query') },
    });
    expect(await h.json('/v1/export?format=json&query=ada&query=ada')).toMatchObject({
      members: 1,
    });
  });

  it('still exports without the filter, and leaves the list endpoints alone', async () => {
    expect(await h.json('/v1/export?format=json')).toMatchObject({ members: 2 });
    expect(await h.json('/v1/export?format=json&query=ada')).toMatchObject({ members: 1 });
    expect(await h.json('/v1/members?query=&segment=')).toMatchObject({ total: 2 });
  });

  it.each([
    ['export_members', { filter: { query: ' ' } }],
    ['export_members', { filter: { tags: [] } }],
    ['export_members', { filter: { segment: ' ' } }],
    ['export_organisations', { filter: { query: '' } }],
    ['export_organisations', { filter: { filters: { tags: [''] } } }],
    ['export_activity', { filters: { organisation: '' } }],
    ['export_activity', { filters: { tone: [] } }],
  ])('refuses the same over MCP: %s %j', async (name, input) => {
    await expect(tool(name, input)).rejects.toThrow('leave the filter out');
  });

  it('exports over MCP with a value, no filter, or a segment tree', async () => {
    const tree = { all: [{ field: 'contact.name', op: 'contains', value: 'ada' }] };
    expect(await tool('export_members', {})).toMatchObject({ members: 2 });
    expect(await tool('export_members', { filter: { query: 'ada' } })).toMatchObject({
      members: 1,
    });
    expect(await tool('export_members', { filter: { filter: tree } })).toMatchObject({
      members: 1,
    });
  });
});
