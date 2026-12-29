import type { ConnectorContext } from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import { CircleClient } from '../src/client.js';
import { CircleConfig } from '../src/config.js';
import { CircleCourses, quizResult } from '../src/courses.js';
import { member, memberMapping, memberPresence } from '../src/parse.js';

const at = '2026-10-31T12:00:00.000Z';
function fixture() {
  let now = Date.parse(at);
  const ctx: ConnectorContext<CircleConfig> = {
    connectionId: '00000000-0000-4000-8000-000000000001',
    ingestRunId: '00000000-0000-4000-8000-000000000002',
    config: CircleConfig.parse({
      communityId: '1',
      monthlyRequestBudget: 100,
      headlessMemberId: '2',
      courseIds: ['10'],
      pageSize: 2,
      presenceEnabled: true,
    }),
    credentials: { token: 'synthetic-admin', headlessAuthToken: 'synthetic-headless' },
    now: () => new Date(now).toISOString(),
  };
  const replies: unknown[] = [
    { id: 2, user_id: 30, community_id: 1 },
    {
      access_token: 'synthetic-member',
      refresh_token: 'never-persist',
      access_token_expires_at: '2026-10-31T13:00:00Z',
      community_member_id: 2,
      community_id: 1,
    },
    { id: 2, user_id: 30, roles: { admin: true } },
    { id: 10, community_id: 1, space_type: 'course' },
    { page: 1, per_page: 2, has_next_page: false, records: [] },
  ];
  const requests: { url: URL; init: RequestInit | undefined }[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: new URL(String(input)), init });
    now += 1000;
    return Response.json(replies.shift());
  }) as unknown as typeof globalThis.fetch;
  const api = new CircleClient(ctx, { fetch });
  return { ctx, api, courses: new CircleCourses(ctx, api), replies, requests };
}

describe('Circle optional course access', () => {
  it('uses only one pinned actor, verifies community/admin/course and performs bounded reads', async () => {
    const f = fixture();
    expect(await f.courses.page('10', 1)).toMatchObject({ records: [], has_next_page: false });
    expect(f.requests.map((request) => request.url.pathname)).toEqual([
      '/api/admin/v2/community_members/2',
      '/api/v1/headless/auth_token',
      '/api/headless/v1/community_member',
      '/api/headless/v1/spaces/10',
      '/api/headless/v1/courses/10/quiz_attempts',
    ]);
    expect(f.requests[1]?.init).toMatchObject({
      method: 'POST',
      body: '{"community_member_id":2}',
    });
    expect(f.requests[4]?.url.searchParams.get('per_page')).toBe('2');
    expect(f.requests.every((request) => request.init?.redirect === 'error')).toBe(true);
    expect(f.ctx.pieceStore).toBeUndefined();
    await expect(f.api.headlessAuth('3')).rejects.toThrow('configured admin');
    await expect(f.api.headlessGet('messages', 'synthetic-member')).rejects.toThrow(
      'not supported',
    );
    await expect(f.courses.page('11', 1)).rejects.toThrow('not selected');
    expect(f.requests).toHaveLength(5);
  });

  it.each([
    [0, { id: 3, user_id: 30, community_id: 1 }],
    [0, { id: 2, user_id: 30, community_id: 9 }],
    [
      1,
      {
        access_token: 'never-return',
        access_token_expires_at: '2026-10-31T13:00:00Z',
        community_member_id: 3,
        community_id: 1,
      },
    ],
    [
      1,
      {
        access_token: 'never-return',
        access_token_expires_at: '2026-10-31T13:00:00Z',
        community_member_id: 2,
        community_id: 9,
      },
    ],
    [
      1,
      {
        access_token: 'never-return',
        access_token_expires_at: '2026-10-31T11:00:00Z',
        community_member_id: 2,
        community_id: 1,
      },
    ],
    [2, { id: 2, user_id: 30, roles: { admin: false } }],
    [2, { id: 3, user_id: 30, roles: { admin: true } }],
    [2, { id: 2, user_id: 31, roles: { admin: true } }],
    [3, { id: 10, community_id: 9, space_type: 'course' }],
    [3, { id: 10, community_id: 1, space_type: 'chat' }],
  ] as const)('rejects changed pins or authority at response %s', async (index, response) => {
    const f = fixture();
    f.replies[index] = response;
    await expect(f.courses.page('10', 1)).rejects.toThrow();
    expect(f.requests.some((request) => request.url.pathname.endsWith('/quiz_attempts'))).toBe(
      false,
    );
  });

  it('rejects inconsistent or empty continuation pages', async () => {
    const f = fixture();
    f.replies[4] = { page: 1, per_page: 2, has_next_page: true, records: [] };
    await expect(f.courses.page('10', 1)).rejects.toThrow('pagination');
  });

  it('omits only the integration actor from last-seen presence', () => {
    const f = fixture();
    expect(
      memberPresence(f.ctx, { id: 2, user_id: 30, community_id: 1, last_seen_at: at }),
    ).toBeNull();
    expect(
      memberPresence(f.ctx, { id: 3, user_id: 31, community_id: 1, last_seen_at: at }),
    ).toMatchObject({ externalId: '1:user:31' });
  });
});

it('retains latest outcomes as snapshots without grades, answers, text or inferred completion time', () => {
  const f = fixture();
  const input = {
    id: 100,
    quiz_id: 20,
    community_member: { id: 3, name: 'Discard me' },
    created_at: at,
    result: 'passed',
    grade: 90,
    questions: ['discard'],
    lesson_name: 'Discard me',
  };
  const identity = { memberId: '3', userId: '31' };
  expect(quizResult(f.ctx, input, '10', identity)).toEqual({
    externalId: '1:user:31',
    courseId: '10',
    quizId: '20',
    attemptId: '100',
    attemptCreatedAt: at,
    observedAt: at,
    result: 'passed',
  });
  expect(
    quizResult(f.ctx, { ...input, created_at: '2026-10-31T12:59:59.999876+01:00' }, '10', identity)
      ?.attemptCreatedAt,
  ).toBe('2026-10-31T11:59:59.999876Z');
  expect(
    quizResult(f.ctx, { ...input, created_at: '2026-10-31T12:00:00.000001Z' }, '10', identity),
  ).toBeNull();
  expect(quizResult(f.ctx, { ...input, result: 'pending' }, '10', identity)?.result).toBeNull();
  expect(quizResult(f.ctx, { ...input, created_at: 'bad' }, '10', identity)).toBeNull();
  expect(() => quizResult(f.ctx, input, '10', { memberId: '2', userId: '30' })).toThrow(
    'another member',
  );
});

it('namespace resolution does not relax profile timestamp requirements', () => {
  const f = fixture();
  const metadata = { id: 2, user_id: 30, community_id: 1 };
  expect(memberMapping(f.ctx, metadata)).toEqual({ memberId: '2', userId: '30' });
  expect(member(f.ctx, metadata)).toBeNull();
});
