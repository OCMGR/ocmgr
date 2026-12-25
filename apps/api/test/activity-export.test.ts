import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import { directContext, TOOL_DEFINITIONS, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('activity export', () => {
  let h: ApiHarness;
  let member: string;
  const dir = mkdtempSync(join(tmpdir(), 'activity-export-'));
  beforeAll(async () => {
    h = await apiHarness({ inlineExportBytes: 1_000_000, exportDir: dir });
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connection = await seedConnection(tx);
      const identity = await seedIdentity(tx, connection, { activity: 205 });
      member = identity.memberId;
      await tx.insert(schema.activityEvents).values({
        connectionId: connection,
        identityId: identity.id,
        externalId: 'title',
        type: 'issue',
        occurredAt: new Date('2026-09-01'),
        ref: 'https://example.org/1',
        threadRef: 'github:one',
        payload: { title: '=1+1', body: 'PRIVATE WORDS' },
      });
      await tx.insert(schema.activityEvents).values({
        connectionId: connection,
        identityId: identity.id,
        externalId: 'reaction',
        threadRef: 'reaction-only',
        type: 'reaction',
        occurredAt: new Date(),
      });
    });
  });
  afterAll(async () => {
    await h?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  it('includes a passive-only thread through REST and MCP when explicitly requested', async () => {
    const ctx = directContext({ db: h.t.db, workspaceId: h.workspaceId });
    for (const [initiated, count] of [
      [true, 0],
      [false, 1],
    ] as const) {
      const rest = await h.json<{ threads: unknown[] }>(
        `/v1/activity/threads?type=reaction&initiated_by_member=${initiated}`,
      );
      const mcp = await TOOL_DEFINITIONS.list_busy_threads.handler(ctx, {
        filters: { type: 'reaction', initiated_by_member: initiated },
      });
      expect(rest.threads).toHaveLength(count);
      expect(mcp.threads).toEqual(rest.threads);
    }
  });
  it('requires admin over REST and MCP', async () => {
    expect((await h.request('/v1/export/activity')).status).toBe(403);
    const tool = TOOLS_BY_NAME.get('export_activity');
    if (!tool) throw new Error('missing tool');
    await expect(
      tool.handler(
        directContext({ db: h.t.db, workspaceId: h.workspaceId, writeEnabled: true }),
        {},
      ),
    ).rejects.toThrow(/admin/);
  });
  it('exports beyond one page and never exposes payload text', async () => {
    const result = await h.json<{ events: number; content: string }>(
      '/v1/export/activity?format=json',
      { token: h.adminToken },
    );
    expect(result.events).toBe(207);
    expect(result.content).not.toContain('PRIVATE WORDS');
    expect(JSON.parse(result.content).events).toHaveLength(207);
  });
  it('refuses feed-only options before exporting or ranking more activity than requested', async () => {
    for (const path of [
      '/v1/export/activity?limit=1',
      '/v1/export/activity?cursor=next',
      '/v1/activity/threads?sort=oldest',
    ]) {
      const response = await h.request(path, { token: h.adminToken });
      expect(response.status).toBe(400);
      expect(await response.text()).toContain('Unknown query parameter');
    }
  });
  it('refuses HEAD before exporting activity', async () => {
    const exportActivity = vi.spyOn(TOOL_DEFINITIONS.export_activity, 'handler');
    try {
      const response = await h.request('/v1/export/activity?download=1', {
        method: 'HEAD',
        token: h.adminToken,
      });
      expect(exportActivity).not.toHaveBeenCalled();
      expect(response.status).toBe(405);
      expect(response.headers.get('allow')).toBe('GET');
    } finally {
      exportActivity.mockRestore();
    }
  });
  it.each(['application/json, text/csv;q=0', 'text/csv; charset=utf-8; Q=0.00', 'text/csvx'])(
    'keeps the JSON envelope for Accept: %s',
    async (accept) => {
      const response = await h.request('/v1/export/activity', {
        token: h.adminToken,
        headers: { accept },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(response.headers.get('content-disposition')).toBeNull();
    },
  );
  it('matches every feed filter and neutralises formulas in downloads', async () => {
    const params = new URLSearchParams({
      member_id: member,
      source: 'github',
      type: 'issue',
      since: '2026-08-01T00:00:00Z',
      team: 'false',
      initiated_by_member: 'true',
      title: '=1+1',
      needs_reply: 'true',
    });
    const feed = await h.json<{ events: { id: string }[] }>(`/v1/activity?${params}`);
    const exported = await h.json<{ content: string }>(
      `/v1/export/activity?format=json&${params}`,
      { token: h.adminToken },
    );
    expect(JSON.parse(exported.content).events.map((e: { id: string }) => e.id)).toEqual(
      feed.events.map((e) => e.id),
    );
    expect(feed.events).toHaveLength(1);
    // Ask for the file each way independently: Accept must work without `download=1`.
    for (const [query, headers] of [
      ['download=1&', {}],
      ['', { accept: 'text/csv' }],
      ['', { accept: 'Text/CSV; charset=utf-8; q=0.5' }],
      ['', { accept: 'application/json;q=0.5, text/csv' }],
    ] as const) {
      const response = await h.request(`/v1/export/activity?${query}${params}`, {
        token: h.adminToken,
        headers,
      });
      expect(response.headers.get('content-type'), JSON.stringify(headers)).toContain('text/csv');
      expect(response.headers.get('content-disposition')).toContain('activity.csv');
      expect(await response.text()).toContain('"\'=1+1"');
    }
    const envelope = await h.request(`/v1/export/activity?${params}`, { token: h.adminToken });
    expect(envelope.headers.get('content-type')).toContain('application/json');
    expect(envelope.headers.get('content-disposition')).toBeNull();
    const empty = await h.json<{ events: number }>(
      '/v1/export/activity?organisation=domain%3Amissing.example',
      { token: h.adminToken },
    );
    expect(empty.events).toBe(0);
  });
  it('returns a server path beyond the inline cap', async () => {
    const tool = TOOLS_BY_NAME.get('export_activity');
    if (!tool) throw new Error('missing tool');
    const result = (await tool.handler(
      directContext({
        db: h.t.db,
        workspaceId: h.workspaceId,
        writeEnabled: true,
        adminEnabled: true,
        inlineExportBytes: 1,
        exportDir: dir,
      }),
      { format: 'csv' },
    )) as { path: string; truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(readFileSync(result.path, 'utf8')).toContain('actorName');
  });
});
