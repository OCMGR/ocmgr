/**
 * A filter saved on a community too large to walk inline (`INLINE_MEMBER_LIMIT`)
 * is only marked; the walk is `segment.refresh`. Launch QA (2026-12-13) found
 * the served paths marked it and never asked for the job, so the segment sat
 * at 0 members, "Refreshing…", until the hourly sweep. These assert that REST
 * and hosted MCP ask the serving process for the walk once the save has
 * committed — a job sent from inside the transaction could start before the
 * segment it walks is visible.
 */

import { createTag, deferredSegments, INLINE_MEMBER_LIMIT } from '@ocmgr/engine';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('deferred segment walks are queued', () => {
  let h: ApiHarness;
  /** What another transaction could see when the serving process was asked. */
  const seen: string[][] = [];
  const enqueueSegmentRefresh = vi.fn(async (workspaceId: string, segmentId?: string) => {
    seen.push(await h.t.db.tenant(workspaceId, (tx) => deferredSegments(tx, segmentId)));
  });

  beforeAll(async () => {
    h = await apiHarness({ enqueueSegmentRefresh });
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      await tx.execute(
        sql`insert into members (workspace_id) select ${h.workspaceId}::uuid from generate_series(1, ${INLINE_MEMBER_LIMIT + 1})`,
      );
      for (const name of ['champion', 'speaker', 'maintainer', 'organiser'])
        await createTag(tx, { name });
    });
  });
  afterAll(async () => h?.close());
  beforeEach(() => {
    enqueueSegmentRefresh.mockClear();
    seen.length = 0;
  });

  const filter = (tag: string) => ({ field: 'contact.tags', op: 'any_of', value: [tag] });

  it('walks a segment that refers to the edited one through contact.segments', async () => {
    const base = await h.json<{ id: string }>('/v1/segments', {
      method: 'POST',
      body: JSON.stringify({ name: 'Referenced', filter: filter('champion') }),
    });
    const referrer = await h.json<{ id: string }>('/v1/segments', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Refers to it',
        filter: { field: 'contact.segments', op: 'any_of', value: [base.id] },
      }),
    });
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.execute(sql`update segments set evaluated_at = now(), refresh_queued_at = null`),
    );
    enqueueSegmentRefresh.mockClear();
    seen.length = 0;
    const updated = await h.request(`/v1/segments/${base.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ filter: filter('speaker') }),
    });
    expect(updated.status).toBe(200);
    expect(enqueueSegmentRefresh).toHaveBeenCalledWith(h.workspaceId);
    expect(seen.at(-1)).toEqual(expect.arrayContaining([base.id, referrer.id]));
  });

  it('asks for the walk after create_segment and update_segment over REST', async () => {
    const created = await h.request('/v1/segments', {
      method: 'POST',
      body: JSON.stringify({ name: 'Large community', filter: filter('champion') }),
    });
    expect(created.status).toBeLessThan(300);
    const segment = (await created.json()) as { id: string; evaluatedAt?: string };
    // Deferred rather than walked inline: no completed evaluation yet.
    expect(segment.evaluatedAt).toBeUndefined();
    expect(enqueueSegmentRefresh).toHaveBeenCalledWith(h.workspaceId);
    expect(seen.at(-1)).toContain(segment.id);

    enqueueSegmentRefresh.mockClear();
    const updated = await h.request(`/v1/segments/${segment.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ filter: filter('speaker') }),
    });
    expect(updated.status).toBe(200);
    expect(enqueueSegmentRefresh).toHaveBeenCalledWith(h.workspaceId);
    expect(seen.at(-1)).toContain(segment.id);
  });

  it.each([
    ['team domains', { team_domains: ['staff.example'] }],
    ['reply window', { reply_sla_hours: 8 }],
  ] as const)(
    'asks for the walk after changing %s marks every filter segment',
    async (name, patch) => {
      const created = await h.json<{ id: string }>('/v1/segments', {
        method: 'POST',
        body: JSON.stringify({ name: `Uses ${name}`, filter: filter('maintainer') }),
      });
      // Settle it, so the only thing that can defer it again is the settings save.
      await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.execute(sql`update segments set evaluated_at = now(), refresh_queued_at = null`),
      );
      enqueueSegmentRefresh.mockClear();
      seen.length = 0;
      const response = await h.request('/v1/settings', {
        method: 'PATCH',
        token: h.adminToken,
        body: JSON.stringify(patch),
      });
      expect(response.status).toBe(200);
      expect(enqueueSegmentRefresh).toHaveBeenCalledWith(h.workspaceId);
      expect(seen.at(-1)).toContain(created.id);
    },
  );

  it('asks for the walk after create_segment over hosted MCP', async () => {
    const response = await h.request(`/mcp/${h.workspaceId}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'create_segment',
          arguments: { name: 'Over MCP', filter: filter('organiser') },
        },
      }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      result: { structuredContent: { id: string }; isError?: boolean };
    };
    expect(body.result.isError).not.toBe(true);
    // Unscoped: segments that refer to this one, or were deferred by a
    // repair, are walked in the same pass.
    expect(enqueueSegmentRefresh).toHaveBeenCalledWith(h.workspaceId);
    expect(seen.at(-1)).toContain(body.result.structuredContent.id);
  });
});
