import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { directContext, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, createReadStream: vi.fn(actual.createReadStream) };
});

describe.skipIf(databaseUrl() === null)('presence REST authorization', () => {
  let h: ApiHarness, connectionId: string;
  beforeAll(async () => {
    h = await apiHarness();
    connectionId = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const id = await seedConnection(tx, 'generic');
      await seedIdentity(tx, id, { externalId: 'known' });
      return id;
    });
  });
  afterAll(async () => {
    await h?.close();
  });
  it('classifies caller errors instead of returning internal failures', async () => {
    expect((await h.request('/v1/presence?cursor=broken', { token: h.readToken })).status).toBe(
      400,
    );
    expect(
      (
        await h.request('/v1/presence/sources', {
          method: 'POST',
          token: h.adminToken,
          body: JSON.stringify({ connectionId: randomUUID(), enabled: true }),
        })
      ).status,
    ).toBe(404);
  });
  it('requires admin configuration, write collection, and reads daily presence with no ordinary activity', async () => {
    const configure = { method: 'POST', body: JSON.stringify({ connectionId, enabled: true }) };
    expect(
      (await h.request('/v1/presence/sources', { ...configure, token: h.readToken })).status,
    ).toBe(403);
    expect(
      (await h.request('/v1/presence/sources', { ...configure, token: h.adminToken })).status,
    ).toBe(200);
    const body = JSON.stringify({
      connectionId,
      records: [{ externalId: 'known', day: '2026-09-01', basis: 'daily_active' }],
    });
    expect(
      (await h.request('/v1/presence', { method: 'POST', body, token: h.readToken })).status,
    ).toBe(403);
    expect(
      (await h.request('/v1/presence', { method: 'POST', body, token: h.adminToken })).status,
    ).toBe(200);
    expect(
      await h.json('/v1/presence?from=2026-09-01&to=2026-09-02', { token: h.readToken }),
    ).toMatchObject({ days: [{ day: '2026-09-01', contributions: 0 }] });
  });

  /*
   * `perDay` is the shape of the window rather than of the page: people per
   * UTC day over everything the filters select, which is what the Activity
   * screen's presence chart draws and what a `--json` caller would otherwise
   * have had to page the whole window to work out. A day nobody was seen on is
   * absent rather than zero — an unobserved day is unknown (ADR 0030).
   */
  it('counts people per day over the window, not over the page', async () => {
    await h.request('/v1/presence', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({
        connectionId,
        records: [{ externalId: 'known', day: '2026-09-03', basis: 'daily_active' }],
      }),
    });
    const body = (await h.json('/v1/presence?from=2026-09-01&to=2026-09-05&limit=1', {
      token: h.readToken,
    })) as { days: unknown[]; perDay: { day: string; members: number }[] };
    expect(body.days).toHaveLength(1);
    expect(body.perDay).toEqual([
      { day: '2026-09-01', members: 1 },
      { day: '2026-09-03', members: 1 },
    ]);
  });
  it('serves summaries and person sorting to readers, but exports CSV only to admins', async () => {
    const query = 'from=2026-09-01&to=2026-09-05';
    expect(await h.json(`/v1/presence/summary?${query}`, { token: h.readToken })).toMatchObject({
      people: 1,
      averageDay: 1,
      stickiness: 1,
    });
    expect(
      await h.json(`/v1/presence?${query}&by=person&sort=days`, { token: h.readToken }),
    ).toMatchObject({
      days: [],
      people: [{ days: ['2026-09-01', '2026-09-03'], daysVisited: 2 }],
    });
    for (const token of [h.readToken, h.token])
      expect((await h.request(`/v1/presence/export?${query}`, { token })).status).toBe(403);
    const response = await h.request(`/v1/presence/export?${query}`, { token: h.adminToken });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/csv');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('content-disposition')).toContain('presence.csv');
    const csv = await response.text();
    expect(csv.split('\n')[0]).toBe(
      'member_id,name,community,days_visited,contributions,first_day,last_day',
    );
    expect(csv).toContain(',2,0,2026-09-01,2026-09-03');
    expect(
      (await h.request(`/v1/presence?by=person&sort=unknown`, { token: h.readToken })).status,
    ).toBe(400);
    expect(
      (
        await h.request(`/v1/presence/summary?from=2026-09-05&to=2026-09-01`, {
          token: h.readToken,
        })
      ).status,
    ).toBe(400);
  });
  it('applies the same summary and admin gate to direct MCP calls', async () => {
    const ctx = directContext({ db: h.t.db, workspaceId: h.workspaceId });
    const input = { from: '2026-09-01', to: '2026-09-05', includeTeam: false };
    expect(await TOOL_DEFINITIONS.get_presence_summary.handler(ctx, input)).toMatchObject({
      people: 1,
    });
    await expect(async () => TOOL_DEFINITIONS.export_presence.handler(ctx, input)).rejects.toThrow(
      'admin scope',
    );
    const result = await TOOL_DEFINITIONS.export_presence.handler(
      directContext({ db: h.t.db, workspaceId: h.workspaceId, adminEnabled: true }),
      input,
    );
    try {
      expect(result.rows).toBe(1);
      expect(await readFile(result.path, 'utf8')).toContain(',2,0,2026-09-01,2026-09-03');
    } finally {
      await unlink(result.path);
    }
  });
  it('refuses repeated HEAD export probes without generating CSV or opening file streams', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-presence-head-'));
    const path = join(dir, 'presence.csv');
    await writeFile(path, 'x'.repeat(1024 * 1024));
    const exportCsv = vi
      .spyOn(TOOL_DEFINITIONS.export_presence, 'handler')
      .mockResolvedValue({ path, rows: 1 });
    const openStream = vi.spyOn(fs, 'createReadStream').mockClear();
    try {
      const responses = [];
      for (let n = 0; n < 5; n++) {
        responses.push(
          await h.request('/v1/presence/export', { method: 'HEAD', token: h.adminToken }),
        );
      }
      expect(exportCsv).not.toHaveBeenCalled();
      expect(openStream).not.toHaveBeenCalled();
      for (const response of responses) {
        expect(response.status).toBe(405);
        expect(response.headers.get('allow')).toBe('GET');
        expect(response.headers.get('cache-control')).toBe('private, no-store');
        expect(await response.text()).toBe('');
      }
      // The method refusal must not bypass the route's admin gate.
      expect(
        (await h.request('/v1/presence/export', { method: 'HEAD', token: h.readToken })).status,
      ).toBe(403);
    } finally {
      for (const result of openStream.mock.results) {
        if (result.type === 'return') result.value.destroy();
      }
      openStream.mockRestore();
      exportCsv.mockRestore();
      await rm(dir, { recursive: true });
    }
  });
});
