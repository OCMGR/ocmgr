import type { ConnectorContext } from '@ocmgr/core';
import { ConnectorRateLimitError } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import {
  CircleConfig,
  CircleCursor,
  CircleState,
  createCircleConnector,
  STATE_KEY,
  scope,
} from '../src/index.js';

const uuid = '78491644-48b5-4c66-9248-fb4287e5dcf9';
const HEADLESS = /Headless access failed/;

/** Every path answers normally until `statuses` names it; matched on the path's ending. */
function harness(overrides: Record<string, unknown> = {}) {
  let now = Date.parse('2026-11-01T10:00:00Z');
  const statuses = new Map<string, number>();
  const bodies = new Map<string, unknown>();
  const paths: string[] = [];
  const config = CircleConfig.parse({
    communityId: '1',
    monthlyRequestBudget: 1000,
    headlessMemberId: '2',
    courseIds: ['10', '11'],
    pageSize: 100,
    ...overrides,
  });
  const ctx: ConnectorContext<CircleConfig> = {
    connectionId: 'connection',
    ingestRunId: 'run',
    config,
    credentials: { token: 'synthetic-admin', headlessAuthToken: 'synthetic-headless' },
    now: () => new Date(now).toISOString(),
  };
  const empty = { page: 1, per_page: 100, has_next_page: false, records: [] };
  const fetch = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    now += 2000;
    for (const [ending, status] of statuses)
      if (path.endsWith(ending)) return new Response('', { status });
    for (const [ending, body] of bodies) if (path.endsWith(ending)) return Response.json(body);
    if (path.endsWith('/headless/auth_token'))
      return Response.json({
        access_token: 'synthetic-member',
        access_token_expires_at: '2026-11-01T23:00:00Z',
        community_member_id: 2,
        community_id: 1,
      });
    if (path.endsWith('/community')) return Response.json({ id: 1 });
    if (path.endsWith('/community_members/2'))
      return Response.json({ id: 2, user_id: 30, community_id: 1 });
    if (path.endsWith('/community_member'))
      return Response.json({ id: 2, user_id: 30, roles: { admin: true } });
    const space = path.match(/\/spaces\/(\d+)$/)?.[1];
    if (space)
      return Response.json({
        id: Number(space),
        community_id: 1,
        space_type: space === '20' ? 'chat' : 'course',
      });
    if (path.endsWith('/quiz_attempts')) return Response.json(empty);
    if (path.endsWith(`/messages/${uuid}`))
      return Response.json({
        chat_room: {
          uuid,
          community_id: 1,
          is_embedded: true,
          parent_type: 'Space',
          parent_id: 20,
          chat_room_kind: 'group_chat',
        },
      });
    if (path.endsWith('/chat_room_messages'))
      return Response.json({ has_previous_page: false, records: [] });
    if (path.endsWith('/chat_threads/51'))
      return Response.json({
        id: 51,
        parent_message: {
          id: 61,
          chat_room_uuid: uuid,
          parent_message_id: null,
          chat_thread_id: 51,
          replies_count: 0,
        },
        replies: [],
        chat_room: { kind: 'group_chat', embedded_space: { id: 20 }, lesson: null },
      });
    if (path.startsWith('/api/admin/v2/')) return Response.json(empty);
    throw new Error(`Unexpected fixture path: ${path}`);
  }) as typeof globalThis.fetch;
  const step = async (cursor: CircleCursor | null) => {
    // A new connector each time, as separate queued jobs do.
    const result = await createCircleConnector({ fetch }).backfill(ctx, cursor);
    if (result.pieceStore) ctx.pieceStore = result.pieceStore;
    return result;
  };
  const cursor = (phase: CircleCursor['phase'], rest: Partial<CircleCursor> = {}) =>
    CircleCursor.parse({ scope: scope(config), phase, page: 1, ...rest });
  return { ctx, fetch, paths, statuses, bodies, step, cursor };
}
const chat = {
  courseIds: [],
  chatEnabled: true,
  chatAccessCheck: { spaceId: '20', roomUuid: uuid },
};
const threads = [
  { threadId: '50', rootId: '60' },
  { threadId: '51', rootId: '61' },
];

describe('gone records in optional Circle phases', () => {
  it.each([404, 403, 410])('a course answering %s moves to the next course', async (status) => {
    const h = harness();
    h.statuses.set('/courses/10/quiz_attempts', status);
    const result = await h.step(h.cursor('course-quizzes', { page: 4, previousIds: ['9'] }));
    expect(result.nextCursor).toMatchObject({
      phase: 'course-quizzes',
      courseIndex: 1,
      page: 1,
      previousIds: [],
    });
    expect(result.warnings?.join(' ')).toMatch(/course 10 is gone.*partial coverage/);
    expect(result.optionalScopeFailure).toBeUndefined();
    expect(result.stats.optionalPhaseSkipped).toBe(1);
    const next = await h.step(CircleCursor.parse(result.nextCursor));
    expect(next.nextCursor).toBeNull();
    expect(next.warnings).toBeUndefined();
  });

  it('a course deleted before its space check moves on the same way', async () => {
    const h = harness();
    h.statuses.set('/spaces/10', 404);
    const result = await h.step(h.cursor('course-quizzes'));
    expect(result.nextCursor).toMatchObject({ phase: 'course-quizzes', courseIndex: 1 });
  });

  it('the last gone course finishes the walk, or hands over to chat', async () => {
    const h = harness({ courseIds: ['10'] });
    h.statuses.set('/courses/10/quiz_attempts', 404);
    const finished = await h.step(h.cursor('course-quizzes'));
    expect(finished.nextCursor).toBeNull();
    expect(CircleState.parse(h.ctx.pieceStore?.[STATE_KEY]).completedAt).toBeDefined();

    const both = harness({ ...chat, courseIds: ['10'] });
    both.statuses.set('/courses/10/quiz_attempts', 404);
    expect((await both.step(both.cursor('course-quizzes'))).nextCursor).toMatchObject({
      phase: 'chat-messages',
    });
  });

  it('a thread answering 404 advances to the next thread, then the older page', async () => {
    const h = harness(chat);
    h.statuses.set('/chat_threads/50', 404);
    const result = await h.step(
      h.cursor('chat-thread', { chatThreads: threads, chatNextReference: '59' }),
    );
    expect(result.nextCursor).toMatchObject({
      phase: 'chat-thread',
      chatThreads: [threads[1]],
      chatNextReference: '59',
    });
    expect(result.warnings?.join(' ')).toMatch(/thread is gone.*partial/);

    h.statuses.set('/chat_threads/51', 404);
    const last = await h.step(CircleCursor.parse(result.nextCursor));
    expect(last.nextCursor).toMatchObject({
      phase: 'chat-messages',
      chatReference: '59',
      chatThreads: [],
    });
  });

  it('the last gone thread on the last page finishes the walk', async () => {
    const h = harness(chat);
    h.statuses.set('/chat_threads/50', 404);
    const result = await h.step(h.cursor('chat-thread', { chatThreads: [threads[0] as never] }));
    expect(result.nextCursor).toBeNull();
    expect(result.warnings?.length).toBe(1);
  });

  it.each(['/spaces/20', `/messages/${uuid}`, '/chat_room_messages'])(
    'a gone selection (%s) ends chat at once rather than retrying each thread',
    async (ending) => {
      const h = harness(chat);
      h.statuses.set(ending, 404);
      const phase = ending === '/chat_room_messages' ? 'chat-messages' : 'chat-thread';
      const result = await h.step(
        h.cursor(phase, { chatThreads: threads, chatNextReference: '59' }),
      );
      expect(result.nextCursor).toBeNull();
      expect(result.warnings?.join(' ')).toMatch(/selected Circle chat space, room/);
      expect(result.optionalScopeFailure).toMatch(/selected Circle chat space, room/);
    },
  );
});

describe('lost Headless access in optional Circle phases', () => {
  it.each([401, 403])(
    'a Headless token refused with %s warns and leaves every remaining course',
    async (status) => {
      const h = harness();
      h.statuses.set('/headless/auth_token', status);
      const result = await h.step(h.cursor('course-quizzes'));
      expect(result.nextCursor).toBeNull();
      expect(result.warnings?.join(' ')).toMatch(HEADLESS);
      expect(result.optionalScopeFailure).toMatch(HEADLESS);
      expect(result.stats.optionalPhaseSkipped).toBe(1);
      expect(h.paths.filter((path) => path.endsWith('/auth_token'))).toHaveLength(1);
    },
  );

  it('a refused token warns in chat too, and a removed admin reads the same', async () => {
    const h = harness(chat);
    h.statuses.set('/headless/auth_token', 401);
    const result = await h.step(
      h.cursor('chat-thread', { chatThreads: threads, chatNextReference: '59' }),
    );
    expect(result.nextCursor).toBeNull();
    expect(result.warnings?.join(' ')).toMatch(HEADLESS);

    const removed = harness();
    removed.statuses.set('/community_members/2', 404);
    const skipped = await removed.step(removed.cursor('course-quizzes'));
    expect(skipped.nextCursor).toBeNull();
    expect(skipped.warnings?.join(' ')).toMatch(HEADLESS);
  });

  it('a page token refused after minting is lost access, not one gone course', async () => {
    const h = harness();
    h.statuses.set('/courses/10/quiz_attempts', 401);
    const result = await h.step(h.cursor('course-quizzes'));
    expect(result.nextCursor).toBeNull();
    expect(result.warnings?.join(' ')).toMatch(HEADLESS);
  });

  it('does not pin the shared cursor: a whole walk ends and carries the warning', async () => {
    const h = harness({ ...chat, courseIds: ['10'] });
    h.statuses.set('/headless/auth_token', 401);
    const warnings: string[] = [];
    let cursor: CircleCursor | null = null;
    let finished = false;
    for (let n = 0; n < 12 && !finished; n++) {
      const page = await h.step(cursor);
      warnings.push(...(page.warnings ?? []));
      cursor = page.nextCursor;
      finished = cursor === null;
    }
    expect(finished).toBe(true);
    expect(warnings.join(' ')).toMatch(HEADLESS);
    expect(h.paths).toContain('/api/admin/v2/community_members');
    expect(h.paths).toContain('/api/admin/v2/events');
  });
});

describe('refused optional reads leave the phase instead of pinning the cursor', () => {
  const admin = { id: 2, user_id: 30 };
  it.each([
    ['demoted', { ...admin, roles: { admin: false } }],
    ['without roles', admin],
    ['another account', { id: 3, user_id: 30, roles: { admin: true } }],
    ['another user', { id: 2, user_id: 31, roles: { admin: true } }],
  ])('a %s Headless admin ends courses and is a scope failure', async (_name, body) => {
    const h = harness();
    h.bodies.set('/community_member', body);
    const result = await h.step(h.cursor('course-quizzes'));
    expect(result.nextCursor).toBeNull();
    expect(result.optionalScopeFailure).toMatch(HEADLESS);
    expect(result.warnings?.join(' ')).toMatch(HEADLESS);
    expect(result.quizResults).toBeUndefined();
    expect(h.paths.some((path) => path.endsWith('/quiz_attempts'))).toBe(false);
  });

  it('a missing Headless token ends courses and chat without calling Circle for it', async () => {
    const h = harness({ ...chat, courseIds: ['10'] });
    h.ctx.credentials = { token: 'synthetic-admin' };
    const courses = await h.step(h.cursor('course-quizzes'));
    expect(courses.optionalScopeFailure).toMatch(HEADLESS);
    expect(courses.nextCursor).toMatchObject({
      phase: 'chat-messages',
      scopeFailure: 'headless-access',
    });
    const chats = await h.step(CircleCursor.parse(courses.nextCursor));
    expect(chats.nextCursor).toBeNull();
    expect(chats.optionalScopeFailure).toMatch(HEADLESS);
    expect(h.paths.some((path) => path.endsWith('/auth_token'))).toBe(false);
  });

  it.each([
    ['room in another space', `/messages/${uuid}`, { chat_room: { uuid, parent_id: 21 } }],
    ['space of another kind', '/spaces/20', { id: 20, community_id: 1, space_type: 'course' }],
    ['space in another community', '/spaces/20', { id: 20, community_id: 9, space_type: 'chat' }],
  ])('a %s ends chat and reads no messages', async (_name, ending, body) => {
    const h = harness(chat);
    h.bodies.set(ending, body);
    const result = await h.step(
      h.cursor('chat-thread', { chatThreads: threads, chatNextReference: '59' }),
    );
    expect(result.nextCursor).toBeNull();
    expect(result.optionalScopeFailure).toMatch(/no longer matches its binding/);
    expect(h.paths.some((path) => path.includes('/chat_threads/'))).toBe(false);
    expect(result.activities).toEqual([]);
  });

  it('messages from another room are refused whole, with nothing imported', async () => {
    const h = harness(chat);
    h.bodies.set('/chat_room_messages', {
      has_previous_page: false,
      records: [
        {
          id: 60,
          chat_room_uuid: 'another-room',
          parent_message_id: null,
          sent_at: '2026-11-01T09:00:00.000Z',
          sender: { community_member_id: 2 },
        },
      ],
    });
    const result = await h.step(h.cursor('chat-messages'));
    expect(result.nextCursor).toBeNull();
    expect(result.optionalScopeFailure).toMatch(/no longer matches its binding/);
    expect(result.activities).toEqual([]);
  });

  it('a thread outside the selection is refused whole, with nothing imported', async () => {
    const h = harness(chat);
    h.bodies.set('/chat_threads/50', {
      id: 50,
      parent_message: {
        id: 60,
        chat_room_uuid: uuid,
        parent_message_id: null,
        chat_thread_id: 50,
        replies_count: 0,
      },
      replies: [],
      chat_room: { kind: 'group_chat', embedded_space: { id: 21 }, lesson: null },
    });
    const result = await h.step(h.cursor('chat-thread', { chatThreads: threads }));
    expect(result.nextCursor).toBeNull();
    expect(result.optionalScopeFailure).toMatch(/no longer matches its binding/);
    expect(result.activities).toEqual([]);
  });

  it('one mis-selected course moves on, and later success is not read as recovery', async () => {
    const h = harness({ ...chat, courseIds: ['10', '11'] });
    h.bodies.set('/spaces/10', { id: 10, community_id: 1, space_type: 'chat' });
    const first = await h.step(h.cursor('course-quizzes'));
    expect(first.nextCursor).toMatchObject({
      phase: 'course-quizzes',
      courseIndex: 1,
      scopeFailure: 'course-selection',
    });
    expect(first.optionalScopeFailure).toMatch(/selected Circle course/);
    expect(first.warnings?.join(' ')).toMatch(/selected Circle course/);
    const second = await h.step(CircleCursor.parse(first.nextCursor));
    expect(second.optionalScopeFailure).toMatch(/selected Circle course/);
    expect(second.warnings).toBeUndefined();
    const last = await h.step(CircleCursor.parse(second.nextCursor));
    expect(last.nextCursor).toBeNull();
    expect(last.optionalScopeFailure).toMatch(/selected Circle course/);
  });

  it('a course from another community is a scope failure too', async () => {
    const h = harness();
    h.bodies.set('/spaces/10', { id: 10, community_id: 9, space_type: 'course' });
    const result = await h.step(h.cursor('course-quizzes'));
    expect(result.optionalScopeFailure).toMatch(/selected Circle course/);
    expect(result.nextCursor).toMatchObject({ courseIndex: 1 });
  });
});

describe('verify checks every selected course', () => {
  const verify = (h: ReturnType<typeof harness>) =>
    createCircleConnector({ fetch: h.fetch }).verify(h.ctx);

  it('reads each one as the import would, and reads no quiz results', async () => {
    const h = harness();
    await expect(verify(h)).resolves.toMatchObject({
      ok: true,
      details: { headless: 'verified', selectedCourses: 2 },
    });
    expect(h.paths.filter((path) => path.includes('/spaces/'))).toEqual([
      '/api/headless/v1/spaces/10',
      '/api/headless/v1/spaces/11',
    ]);
    expect(h.paths.some((path) => path.endsWith('/quiz_attempts'))).toBe(false);
    // The actor is proved once, not once per course.
    expect(h.paths.filter((path) => path.endsWith('/headless/auth_token'))).toHaveLength(1);
  });

  it.each([
    ['a chat space', { id: 10, community_id: 1, space_type: 'chat' }],
    ['another community’s course', { id: 10, community_id: 9, space_type: 'course' }],
    ['another space entirely', { id: 12, community_id: 1, space_type: 'course' }],
  ])('fails on %s, and still checks the rest', async (_name, body) => {
    const h = harness();
    h.bodies.set('/spaces/10', body);
    const result = await verify(h);
    expect(result).toMatchObject({ ok: false, details: { unusableCourses: ['10'] } });
    expect(result.message).toMatch(/Selected Circle course 10 is gone/);
    expect(h.paths).toContain('/api/headless/v1/spaces/11');
  });

  it('fails on a course that is gone, naming each one', async () => {
    const h = harness();
    h.statuses.set('/spaces/10', 404);
    h.statuses.set('/spaces/11', 403);
    const result = await verify(h);
    expect(result).toMatchObject({ ok: false, details: { unusableCourses: ['10', '11'] } });
    expect(result.message).toMatch(/course 10, 11 is gone/);
  });

  it('reports a failure of the check itself rather than the selection', async () => {
    const h = harness();
    h.statuses.set('/spaces/10', 503);
    const result = await verify(h);
    expect(result.ok).toBe(false);
    expect(result.details).toEqual({});

    const revoked = harness();
    revoked.statuses.set('/spaces/10', 401);
    const refused = await verify(revoked);
    expect(refused.ok).toBe(false);
    expect(refused.details).toEqual({});
  });

  it('checks them alongside a chat check, and says what the chat check found first', async () => {
    const both = harness({ ...chat, courseIds: ['10'] });
    both.bodies.set('/spaces/10', { id: 10, community_id: 1, space_type: 'chat' });
    const result = await verify(both);
    expect(result).toMatchObject({ ok: false, details: { unusableCourses: ['10'] } });
    expect(result.message).toMatch(/Selected Circle course 10/);
  });
});

describe('failures that must keep the checkpoint', () => {
  it.each([
    ['/courses/10/quiz_attempts', 500],
    ['/spaces/10', 503],
    ['/headless/auth_token', 500],
  ])('a retryable %s %s rejects the course page', async (ending, status) => {
    const h = harness();
    h.statuses.set(ending, status);
    await expect(h.step(h.cursor('course-quizzes'))).rejects.toMatchObject({
      name: 'CircleHttpError',
      status,
    });
  });

  it('a retryable thread or room failure rejects the chat page', async () => {
    const h = harness(chat);
    h.statuses.set('/chat_threads/50', 502);
    await expect(h.step(h.cursor('chat-thread', { chatThreads: threads }))).rejects.toMatchObject({
      status: 502,
    });
  });

  it('an Admin lookup naming another member still stops: required phases share that mapping', async () => {
    const h = harness();
    h.ctx.pieceStore = {
      [STATE_KEY]: { communityId: '1', memberUsers: {}, memberOrder: [], unresolvedMembers: [] },
    };
    h.bodies.set('/community_members/7', { id: 8, user_id: 80, community_id: 1 });
    await expect(
      h.step(h.cursor('course-member', { coursePendingMemberIds: ['7'] })),
    ).rejects.toThrow('returned another member');
  });

  it('a rate limit still defers', async () => {
    const h = harness();
    h.statuses.set('/courses/10/quiz_attempts', 429);
    await expect(h.step(h.cursor('course-quizzes'))).rejects.toBeInstanceOf(
      ConnectorRateLimitError,
    );
  });

  it('a revoked Admin token is the connection failing, not an optional skip', async () => {
    const h = harness();
    h.statuses.set('/community_members/2', 401);
    await expect(h.step(h.cursor('course-quizzes'))).rejects.toMatchObject({
      name: 'CircleHttpError',
      status: 401,
      service: 'Admin API',
    });
  });
});
