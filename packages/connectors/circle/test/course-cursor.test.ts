import type { ConnectorContext } from '@ocmgr/core';
import { ConnectorRateLimitError } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import {
  BUDGET_KEY,
  CircleConfig,
  CircleCursor,
  createCircleConnector,
  STATE_KEY,
  scope,
} from '../src/index.js';

const at = '2026-10-31T12:00:00Z';
function harness(count = 3) {
  let now = Date.parse(at);
  let failMember: string | undefined;
  let omitProfileDates = false;
  let memberOverride: Record<string, unknown> | undefined;
  let responseStatus: number | undefined;
  const paths: string[] = [];
  const config = CircleConfig.parse({
    communityId: '1',
    monthlyRequestBudget: 1000,
    headlessMemberId: '2',
    courseIds: ['10'],
    pageSize: 100,
  });
  const records = Array.from({ length: count }, (_, index) => ({
    id: index + 1000,
    quiz_id: 8,
    created_at: at,
    result: 'passed',
    grade: 99,
    answers: ['DO NOT PERSIST'],
    community_member: { id: index + 10, name: 'DO NOT PERSIST' },
  }));
  const ctx: ConnectorContext<CircleConfig> = {
    connectionId: 'connection',
    ingestRunId: 'run',
    config,
    credentials: { token: 'synthetic-admin', headlessAuthToken: 'synthetic-headless' },
    deferRateLimits: true,
    now: () => new Date(now).toISOString(),
  };
  const connector = () =>
    createCircleConnector({
      fetch: async (input) => {
        const path = new URL(String(input)).pathname;
        paths.push(path);
        now += 2000;
        if (responseStatus)
          return new Response('', { status: responseStatus, headers: { 'retry-after': '60' } });
        const member = path.match(/community_members\/(\d+)$/)?.[1];
        if (member && member === failMember) return new Response('', { status: 503 });
        if (member)
          return Response.json({
            id: Number(member),
            community_id: 1,
            user_id: Number(member) + 100,
            ...(omitProfileDates ? {} : { updated_at: at, created_at: at }),
            ...(member === '10' ? memberOverride : {}),
          });
        if (path.endsWith('/auth_token'))
          return Response.json({
            access_token: 'transient-member-token',
            refresh_token: 'DO NOT PERSIST',
            community_member_id: 2,
            community_id: 1,
            access_token_expires_at: '2026-10-31T18:00:00Z',
          });
        if (path.endsWith('/community_member'))
          return Response.json({ id: 2, user_id: 102, roles: { admin: true } });
        if (path.endsWith('/spaces/10'))
          return Response.json({ id: 10, community_id: 1, space_type: 'course' });
        if (path.endsWith('/quiz_attempts'))
          return Response.json({ page: 1, per_page: 100, has_next_page: false, records });
        throw new Error(`Unexpected fixture path: ${path}`);
      },
    });
  let cursor = CircleCursor.parse({ scope: scope(config), phase: 'course-quizzes', page: 1 });
  async function step() {
    // Recreate the connector each time, as separate queued jobs do.
    const result = await connector().backfill(ctx, cursor);
    if (result.pieceStore) ctx.pieceStore = result.pieceStore;
    if (result.nextCursor) cursor = CircleCursor.parse(result.nextCursor);
    expect(
      JSON.stringify({
        cursor: result.nextCursor,
        store: result.pieceStore,
        results: result.quizResults,
      }),
    ).not.toMatch(/DO NOT PERSIST|transient-member-token|grade|answers/);
    return result;
  }
  return {
    ctx,
    paths,
    step,
    records,
    get cursor() {
      return cursor;
    },
    fail: (id: string | undefined) => {
      failMember = id;
    },
    status: (value: number) => {
      responseStatus = value;
    },
    omitProfileDates: () => {
      omitProfileDates = true;
    },
    overrideMember: (record: Record<string, unknown>) => {
      memberOverride = record;
    },
  };
}

describe('Circle course checkpointing', () => {
  it('queues stripped IDs, resolves Admin-only pages and refetches only once across restarts', async () => {
    const h = harness();
    const pending = await h.step();
    expect(pending.nextCursor).toMatchObject({
      phase: 'course-member',
      coursePendingMemberIds: ['10', '11', '12'],
      courseLookups: 3,
    });
    expect(pending.quizResults).toBeUndefined();
    for (let i = 0; i < 3; i++) {
      const page = await h.step();
      expect(page.fragments).toEqual([]);
      expect(page.quizResults).toBeUndefined();
    }
    const complete = await h.step();
    expect(complete.nextCursor).toBeNull();
    expect(complete.quizResults).toHaveLength(3);
    expect(h.paths.filter((path) => path.endsWith('/auth_token'))).toHaveLength(2);
    expect(h.paths.filter((path) => path.endsWith('/quiz_attempts'))).toHaveLength(2);
    expect(h.paths.slice(5, 8)).toEqual([
      '/api/admin/v2/community_members/10',
      '/api/admin/v2/community_members/11',
      '/api/admin/v2/community_members/12',
    ]);
  });

  it('resolves namespace-only member metadata without importing profile fragments', async () => {
    const h = harness(1);
    h.omitProfileDates();
    await h.step();
    const hydrated = await h.step();
    expect(hydrated.fragments).toEqual([]);
    const complete = await h.step();
    expect(complete.quizResults).toHaveLength(1);
    expect(complete.quizResults?.[0]?.externalId).toBe('1:user:110');
  });

  it.each([{ id: 11 }, { community_id: 2 }])(
    'rejects a namespace lookup outside its requested member/community: %s',
    async (override) => {
      const h = harness(1);
      await h.step();
      h.overrideMember(override);
      await expect(h.step()).rejects.toThrow();
      expect(h.cursor.coursePendingMemberIds).toEqual(['10']);
    },
  );

  it('does not create an account or quiz snapshot when namespace user ID is absent', async () => {
    const h = harness(1);
    await h.step();
    h.overrideMember({ user_id: null });
    const hydrated = await h.step();
    expect(hydrated.fragments).toEqual([]);
    const complete = await h.step();
    expect(complete.quizResults).toEqual([]);
  });

  it('retains the lookup checkpoint on transient failure, then resumes without reminting', async () => {
    const h = harness();
    await h.step();
    h.fail('10');
    await expect(h.step()).rejects.toThrow();
    expect(h.cursor.coursePendingMemberIds).toEqual(['10', '11', '12']);
    h.fail(undefined);
    await h.step();
    expect(h.cursor.coursePendingMemberIds).toEqual(['11', '12']);
    expect(h.paths.filter((path) => path.endsWith('/auth_token'))).toHaveLength(1);
  });

  it('caps additional member lookups at 25 with explicit partial coverage', async () => {
    const h = harness(27);
    await h.step();
    for (let i = 0; i < 25; i++) await h.step();
    const complete = await h.step();
    expect(complete.quizResults).toHaveLength(25);
    expect(complete.warnings?.join(' ')).toContain('partial coverage');
    expect(h.paths.filter((path) => path.endsWith('/quiz_attempts'))).toHaveLength(2);
  });

  it('defers a provider 429 immediately and leaves the page incomplete', async () => {
    const h = harness();
    h.status(429);
    await expect(h.step()).rejects.toBeInstanceOf(ConnectorRateLimitError);
    expect(h.paths).toHaveLength(1);
    expect(h.cursor.phase).toBe('course-quizzes');
  });

  it('reserves the fixed batch budget before minting a token', async () => {
    const h = harness();
    h.ctx.pieceStore = { [BUDGET_KEY]: { window: '2026-10', attempts: 898, nextRequestAt: 0 } };
    await expect(h.step()).rejects.toBeInstanceOf(ConnectorRateLimitError);
    expect(h.paths).toHaveLength(0);
  });

  it('does not create provider membership state when a page is aborted', async () => {
    const h = harness();
    const signal = new AbortController();
    signal.abort();
    h.ctx.signal = signal.signal;
    await expect(h.step()).rejects.toThrow();
    expect(h.ctx.pieceStore?.[STATE_KEY]).toBeUndefined();
    expect(h.paths).toHaveLength(0);
  });
});
