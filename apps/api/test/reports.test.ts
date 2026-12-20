import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('report REST exports', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => h?.close());
  it('restores missing defaults with write scope and supports a non-writing preview', async () => {
    const denied = await h.request('/v1/reports/restore-defaults', {
      method: 'POST',
      token: h.readToken,
      body: '{}',
    });
    expect(denied.status).toBe(403);
    const dry = await h.request('/v1/reports/restore-defaults', {
      method: 'POST',
      body: JSON.stringify({ dry_run: true }),
    });
    expect(dry.status).toBe(200);
    expect(await dry.json()).toMatchObject({
      dryRun: true,
      message: expect.stringContaining('Would add'),
      reports: expect.any(Object),
      added: expect.any(Array),
      unpinned: [],
      kept: [],
      removed: [],
    });
    expect(await (await h.request('/v1/reports')).json()).toEqual({ reports: [] });
    const real = await h.request('/v1/reports/restore-defaults', { method: 'POST', body: '{}' });
    expect(real.status).toBe(200);
    expect(((await real.json()) as { added: string[] }).added).toHaveLength(6);
    const repeated = await h.request('/v1/reports/restore-defaults', {
      method: 'POST',
      body: '{}',
    });
    expect(await repeated.json()).toMatchObject({
      dryRun: false,
      message: 'Nothing was missing.',
      kept: expect.any(Array),
    });
  });
  it('saves and filters shared report tags and scopes stars by credential', async () => {
    const report = await h.json<{ id: string }>('/v1/reports', {
      method: 'POST',
      body: JSON.stringify({ name: 'Tagged', sql: 'select 1', tags: ['Weekly'] }),
    });
    await h.json(`/v1/reports/${report.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ starred: true, add_tags: ['Review'] }),
    });
    const path = '/v1/reports?starred=true&tag=review';
    expect(await h.json(path)).toMatchObject({
      reports: [{ id: report.id, starred: true, tags: ['Weekly', 'Review'] }],
    });
    expect(await (await h.request(path, { token: h.readToken })).json()).toEqual({ reports: [] });
    expect(await h.json('/v1/reports?untagged=true&query=Tagged')).toEqual({ reports: [] });
  });
  it('explains the per-report limit when an addition would exceed 20 tags', async () => {
    const tags = Array.from({ length: 20 }, (_, i) => String(i));
    const report = await h.json<{ id: string }>('/v1/reports', {
      method: 'POST',
      body: JSON.stringify({ name: 'Full', sql: 'select 1', tags }),
    });
    const path = `/v1/reports/${report.id}`;
    const response = await h.request(path, {
      method: 'PATCH',
      body: JSON.stringify({ add_tags: ['Weekly'] }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: {
        code: 'USAGE',
        message: expect.stringContaining('A report can have up to 20 tags.'),
        details: [{ code: 'too_big', path: ['tags'], maximum: 20 }],
      },
    });
    expect(await h.json(path)).toMatchObject({ tags });
  });
  it('normalizes blank date overrides and returns ISO timestamp columns', async () => {
    const report = await h.json<{ id: string }>('/v1/reports', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Date normalization',
        sql: "select coalesce($1::timestamptz, '2026-11-08T10:00:00Z'::timestamptz) as at, $2::text as label",
        params: { 1: '', 2: '' },
      }),
    });
    const result = await h.json(`/v1/reports/${report.id}/run`, {
      method: 'POST',
      body: JSON.stringify({ params: { 1: '', 2: '' } }),
    });
    expect(result).toMatchObject({ rows: [{ at: '2026-11-08T10:00:00.000Z', label: '' }] });
  });
  it('returns validated spec and bounded rows together with read scope', async () => {
    const chart = {
      data: { name: 'rows' },
      mark: 'bar',
      encoding: { y: { field: 'n', type: 'quantitative' } },
    };
    const saved = await h.json<{ id: string }>('/v1/reports', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Chart data',
        sql: 'select $1::int as n',
        params: { 1: 2 },
        chart,
      }),
    });
    const result = await h.json(`/v1/reports/${saved.id}/run`, {
      method: 'POST',
      token: h.readToken,
      body: JSON.stringify({ format: 'vega', params: { 1: 4 } }),
    });
    expect(result).toMatchObject({
      format: 'vega',
      spec: chart,
      rows: [{ n: 4 }],
      truncated: false,
    });
  });
  it('describes and queries analytics with the SQL guide’s read-only API key', async () => {
    const guide = readFileSync(
      new URL('../../../test/fixtures/site/analytics-sql.md', import.meta.url),
      'utf8',
    );
    expect(guide).toContain('curl "$OCMGR_URL/v1/analytics"');
    expect(guide).toContain('curl -X POST "$OCMGR_URL/v1/analytics/query"');
    const body = guide.match(/-d '(\{"sql":.+\})'/)?.[1];
    if (!body) throw new Error('Missing REST query in the SQL guide');
    const token = h.readToken;
    expect(await h.json('/v1/analytics', { token })).toMatchObject({
      views: expect.arrayContaining([expect.objectContaining({ name: 'analytics.members' })]),
      limits: { rows: 10000, result_bytes: 4_000_000, timeout_ms: 5000, estimated_cost: 100000 },
    });
    expect(await h.json('/v1/analytics/query', { method: 'POST', token, body })).toMatchObject({
      sql: JSON.parse(body).sql,
      columns: [{ name: 'people', type: 'integer' }],
      rows: [{ people: 0 }],
      truncated: false,
    });
  });
  it('exposes tested metrics and rejects unsupported grain with USAGE', async () => {
    const result = await h.request('/v1/analytics/metric', {
      method: 'POST',
      token: h.readToken,
      body: JSON.stringify({
        name: 'active_members',
        period: { start: '2026-08-01', end: '2026-09-01' },
      }),
    });
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      rows: [{ members: 0 }],
      team: false,
      columns: [{ name: 'members', unit: 'people' }],
    });
    const invalid = await h.request('/v1/analytics/metric', {
      method: 'POST',
      body: JSON.stringify({
        name: 'reactivation',
        period: { start: '2026-08-01', end: '2026-09-01' },
        grain: 'day',
      }),
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).toContain('supports grain');
  });
  it('fills metric calendars and exposes the retention cohort range through the shared schema', async () => {
    const period = { start: '2026-08-15', end: '2026-10-01' };
    const weekly = await h.json('/v1/analytics/metric', {
      method: 'POST',
      token: h.readToken,
      body: JSON.stringify({ name: 'active_members', period, grain: 'week' }),
    });
    expect(weekly).toMatchObject({ rows: Array.from({ length: 8 }, () => ({ members: 0 })) });
    for (const cohort_range of ['window', 'all']) {
      const result = await h.request('/v1/analytics/metric', {
        method: 'POST',
        token: h.readToken,
        body: JSON.stringify({ name: 'retention', period, cohort_range }),
      });
      expect(result.status).toBe(200);
    }
    const invalid = await h.request('/v1/analytics/metric', {
      method: 'POST',
      token: h.readToken,
      body: JSON.stringify({ name: 'active_members', period, cohort_range: 'all' }),
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).toContain('retention only');
  });
  it('does not route nested paths as report image IDs', async () => {
    for (const extension of ['png', 'svg']) {
      expect((await h.request(`/v1/reports/a/b.${extension}`)).status).toBe(404);
      expect((await h.request(`/v1/reports/not-a-uuid.${extension}`)).status).toBe(400);
    }
  });
  it('validates the pinned filter instead of treating invalid text as false', async () => {
    for (const value of ['yes', '1', 'TRUE'])
      expect((await h.request(`/v1/reports?pinned=${value}`)).status).toBe(400);
    for (const value of ['true', 'false', ''])
      expect((await h.request(`/v1/reports?pinned=${value}`)).status).toBe(200);
    expect((await h.request('/v1/reports')).status).toBe(200);
  });
  it('serves authenticated .png and .svg aliases with bound params and read scope', async () => {
    const saved = await h.request('/v1/reports', {
      method: 'POST',
      body: JSON.stringify({
        name: 'A report',
        sql: 'select $1::int as n',
        params: { 1: 2 },
        chart: {
          data: { name: 'rows' },
          mark: 'bar',
          encoding: { y: { field: 'n', type: 'quantitative' } },
        },
      }),
    });
    expect(saved.status).toBe(201);
    const report = (await saved.json()) as { id: string };
    for (const extension of ['png', 'svg']) {
      const res = await h.request(
        `/v1/reports/${report.id}.${extension}?params=${encodeURIComponent(JSON.stringify({ 1: 4 }))}`,
        { token: h.readToken },
      );
      expect(res.status, await res.clone().text()).toBe(200);
      expect(res.headers.get('Content-Type')).toBe(
        extension === 'png' ? 'image/png' : 'image/svg+xml',
      );
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    }
    const denied = await h.request('/v1/reports', {
      method: 'POST',
      token: h.readToken,
      body: JSON.stringify({ name: 'denied', sql: 'select 1' }),
    });
    expect(denied.status).toBe(403);
  });
});
