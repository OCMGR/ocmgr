import type { ConnectorContext } from '@ocmgr/core';
import { ConnectorRateLimitError, providerUnavailable } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import {
  BUDGET_KEY,
  CircleConfig,
  CircleCursor,
  createCircleConnector,
  STATE_KEY,
  scope,
} from '../src/index.js';
import { comments, content, rsvp } from '../src/parse.js';

const T = '2026-09-13T12:00:00.000Z';
const member = {
  id: 2,
  user_id: 30,
  community_id: 1,
  name: 'Quiet Member',
  email: 'quiet@example.com',
  headline: 'Engineer',
  created_at: T,
  updated_at: T,
  member_since: T,
  profile_url: 'https://example.circle.so/u/quiet',
  avatar_url: null,
  active: true,
  posts_count: 0,
  comments_count: 0,
};
const post = {
  id: 5,
  user_id: 30,
  community_id: 1,
  user_name: 'Quiet Member',
  user_email: 'quiet@example.com',
  space_id: 4,
  status: 'published',
  published_at: T,
  created_at: T,
  url: 'https://example.circle.so/c/general/post',
  body: { body: 'SECRET BODY' },
  tiptap_body: { body: { content: ['SECRET TEXT'] } },
  custom_html: 'SECRET HTML',
  likes_count: 4,
};
const comment = {
  id: 7,
  community_id: 1,
  user: { id: 30, name: 'Quiet Member' },
  post: { id: 5 },
  space: { id: 4 },
  created_at: T,
  url: 'https://example.circle.so/c/general/post#comment_wrapper_7',
  body: { body: 'SECRET COMMENT' },
  author_type: 'CommunityMember',
};
const event = {
  id: 8,
  user_id: 30,
  community_member_id: 2,
  space: { id: 4, community_id: 1 },
  member_name: 'Quiet Member',
  created_at: T,
  starts_at: T,
  ends_at: '2026-09-13T13:00:00Z',
  url: 'https://example.circle.so/c/events/event',
  body: 'SECRET EVENT',
};
const attendee = {
  id: 9,
  event_id: 8,
  community_member_id: 2,
  contact_id: 2,
  contact_type: 'CommunityMember',
  rsvp_status: 'yes',
  rsvp_date: T,
  member_name: 'Quiet Member',
  member_email: 'quiet@example.com',
};
function harness(config: Partial<CircleConfig> = {}, responses: unknown[] = []) {
  let now = Date.parse(T);
  const calls: { url: URL; init: RequestInit | undefined }[] = [];
  const connector = createCircleConnector({
    fetch: async (input, init) => {
      calls.push({ url: new URL(String(input)), init });
      const value = responses.shift();
      if (value instanceof Error) throw value;
      return value instanceof Response ? value : Response.json(value);
    },
  });
  const ctx: ConnectorContext<CircleConfig> = {
    connectionId: 'connection',
    deferRateLimits: true,
    ingestRunId: 'run',
    credentials: { token: 'sensitive-token' },
    config: CircleConfig.parse({ communityId: '1', monthlyRequestBudget: 100, ...config }),
    now: () => new Date(now).toISOString(),
  };
  function page(records: unknown[], has_next_page = false, page = 1) {
    return { page, per_page: ctx.config.pageSize, has_next_page, records };
  }
  async function step(cursor: CircleCursor | null) {
    const result = await connector.backfill(ctx, cursor);
    assertTransientPrivacy(result);
    ctx.pieceStore = result.pieceStore ?? {};
    now += 2000;
    return result;
  }
  return {
    connector,
    ctx,
    calls,
    responses,
    page,
    step,
    advance: (ms: number) => {
      now += ms;
    },
  };
}
function cursor(
  ctx: ConnectorContext<CircleConfig>,
  phase: CircleCursor['phase'],
  extra: Partial<CircleCursor> = {},
) {
  return CircleCursor.parse({ scope: scope(ctx.config), phase, page: 1, ...extra });
}

describe('Circle documented Admin API v2 reconciliation', () => {
  it('requires explicit budget, keeps secrets out of config and defaults recurring sync off', () => {
    expect(() => CircleConfig.parse({ communityId: '1' })).toThrow();
    expect(() =>
      CircleConfig.parse({ communityId: '1', monthlyRequestBudget: 100, token: 'secret' }),
    ).toThrow();
    const h = harness();
    expect(h.connector.polling).toEqual({
      intervalMinutes: 1440,
      defaultEnabled: false,
      walk: 'reconciliation',
    });
    expect(h.connector.identityScopeKeys).toEqual(['communityId']);
    expect(h.connector.durableState).toBe(true);
    expect(h.connector.setup.inputs.filter((input) => input.kind === 'secret')).toMatchObject([
      { name: 'token', label: 'Admin API v2 token', kind: 'secret', required: true },
      { name: 'secret', label: 'Attendance webhook secret', kind: 'secret', required: false },
      { name: 'headlessAuthToken', label: 'Headless Auth token', kind: 'secret', required: false },
    ]);
    expect(h.connector.handleWebhook).toBeTypeOf('function');
    expect(
      CircleConfig.parse({ communityId: '1', monthlyRequestBudget: 100 }).attendanceEvents,
    ).toEqual([]);
  });
  it('checks community scope before ingestion and does not follow token-bearing redirects', async () => {
    const h = harness({}, [new Response('\uFEFF{"id":2,"name":"Wrong"}')]);
    await expect(h.step(null)).rejects.toThrow('different community');
    expect(h.calls[0]?.url.href).toBe('https://app.circle.so/api/admin/v2/community');
    expect(h.calls[0]?.init?.headers).toEqual({
      Authorization: 'Token sensitive-token',
      Accept: 'application/json',
    });
    expect(h.calls[0]?.init?.redirect).toBe('error');
    expect(h.calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
    expect(h.ctx.pieceStore).toBeUndefined();
  });
  it('walks quiet members, posts, comments, events and RSVPs with common scoped user IDs and no bodies', async () => {
    const h = harness();
    h.responses.push(
      { id: 1 },
      h.page([member]),
      h.page([post]),
      h.page([comment]),
      h.page([event]),
      h.page([attendee]),
    );
    let next: CircleCursor | null = null;
    const results = [];
    do {
      const r = await h.step(next);
      results.push(r);
      next = r.nextCursor;
    } while (next);
    const fragments = results.flatMap((r) => r.fragments),
      activities = results.flatMap((r) => r.activities);
    expect(new Set(fragments.map((f) => f.externalId))).toEqual(new Set(['1:user:30']));
    expect(fragments.filter((f) => f.field === 'email').every((f) => f.verified === false)).toBe(
      true,
    );
    expect(activities.map((a) => a.type)).toEqual([
      'post_created',
      'comment_created',
      'event_created',
      'event_rsvp',
    ]);
    expect(activities.every((a) => a.identityExternalId === '1:user:30')).toBe(true);
    expect(activities.at(-1)?.payload).toEqual({ eventId: '8', rsvpStatus: 'yes' });
    assertTransientPrivacy(results);
    expect(JSON.stringify(h.ctx.pieceStore)).not.toContain('quiet@example.com');
    expect(h.calls[1]?.url.searchParams.get('status')).toBe('all');
    expect(h.calls[2]?.url.searchParams.get('status')).toBe('published');
    expect(h.calls[5]?.url.searchParams.get('event_id')).toBe('8');
    expect(h.ctx.pieceStore?.[STATE_KEY]).toMatchObject({
      communityId: '1',
      memberUsers: { '2': '30' },
      completedAt: expect.any(String),
    });
    const second = harness({}, [h.page([post])]);
    const again = await second.step(cursor(second.ctx, 'posts'));
    expect(again.activities[0]?.externalId).toBe(activities[0]?.externalId);
  });
  it('retains bounded event pages while walking each RSVP page before the next events page', async () => {
    const h = harness();
    h.ctx.pieceStore = { [STATE_KEY]: { communityId: '1', memberUsers: { '2': '30' } } };
    h.responses.push(
      h.page([event, { ...event, id: 10 }], true),
      h.page([attendee], true),
      h.page([], false, 2),
      h.page([{ ...attendee, event_id: 10 }]),
      h.page([], false, 2),
    );
    let r = await h.step(cursor(h.ctx, 'events'));
    expect(r.nextCursor).toMatchObject({
      phase: 'attendees',
      eventIds: ['8', '10'],
      eventsNextPage: 2,
    });
    r = await h.step(r.nextCursor);
    expect(r.nextCursor).toMatchObject({ phase: 'attendees', page: 2 });
    r = await h.step(r.nextCursor);
    expect(r.nextCursor).toMatchObject({ phase: 'attendees', page: 1, eventIds: ['10'] });
    r = await h.step(r.nextCursor);
    expect(r.nextCursor).toMatchObject({ phase: 'events', page: 2 });
    r = await h.step(r.nextCursor);
    expect(r.nextCursor).toBeNull();
  });
  it('resolves a newly joined RSVP member through the documented member endpoint without guessing IDs', async () => {
    const h = harness();
    h.responses.push(h.page([attendee]), member, h.page([attendee]));
    let r = await h.step(cursor(h.ctx, 'attendees', { eventIds: ['8'] }));
    expect(r.activities).toHaveLength(0);
    expect(r.nextCursor).toMatchObject({ phase: 'member', pendingMemberId: '2' });
    r = await h.step(r.nextCursor);
    expect(h.calls[1]?.url.pathname).toBe('/api/admin/v2/community_members/2');
    expect(r.nextCursor).toMatchObject({ phase: 'attendees' });
    r = await h.step(r.nextCursor);
    expect(r.activities[0]?.identityExternalId).toBe('1:user:30');
  });
  it('reports non-member RSVP contacts without treating contacts as community members', async () => {
    const h = harness();
    h.responses.push(
      h.page([{ ...attendee, contact_type: 'CommunityLead', community_member_id: null }]),
    );
    const r = await h.step(cursor(h.ctx, 'attendees', { eventIds: ['8'] }));
    expect(r.activities).toHaveLength(0);
    expect(r.warnings?.[0]).toContain('omitted');
  });
  it('does not publish completion before the final page and preserves prior durable state on failures', async () => {
    const h = harness({ posts: false, comments: false, events: false });
    h.responses.push(h.page([member], true), new Error('network unavailable'));
    const r = await h.step(cursor(h.ctx, 'members'));
    expect(h.ctx.pieceStore?.[STATE_KEY]).not.toHaveProperty('completedAt');
    const before = structuredClone(h.ctx.pieceStore);
    await expect(h.step(r.nextCursor)).rejects.toThrow('Circle request failed');
    expect(h.ctx.pieceStore).toEqual(before);
  });
  it('rejects page-size and feature changes during a cycle but lets disabled polling reconcile manually', async () => {
    const h = harness({ enabled: false, posts: false, comments: false, events: false });
    const previous = cursor(h.ctx, 'members');
    h.ctx.config.pageSize = 10;
    await expect(h.step(previous)).rejects.toThrow('configuration changed');
    h.ctx.config.pageSize = 100;
    h.responses.push(h.page([member]));
    expect((await h.step(previous)).fragments.length).toBeGreaterThan(0);
  });
  it('rejects foreign checkpoints and conflicting stable identity mappings', async () => {
    const h = harness();
    h.ctx.pieceStore = { [STATE_KEY]: { communityId: '2', memberUsers: {} } };
    await expect(h.step(null)).rejects.toThrow('another community');
    h.ctx.pieceStore = { [STATE_KEY]: { communityId: '1', memberUsers: { '2': '99' } } };
    h.responses.push(h.page([member]));
    await expect(h.step(cursor(h.ctx, 'members'))).rejects.toThrow('identity mapping');
  });
  it.each(['page', 'empty', 'oversized'])(
    'rejects invalid %s pagination without advancing',
    async (kind) => {
      const h = harness();
      h.responses.push(
        kind === 'page'
          ? h.page([], false, 2)
          : kind === 'empty'
            ? h.page([], true)
            : h.page(Array(101).fill(member)),
      );
      await expect(h.step(cursor(h.ctx, 'members'))).rejects.toThrow();
      expect(h.ctx.pieceStore).toBeUndefined();
    },
  );
  it('skips invalid timestamps and explicitly identified AI comment authors', () => {
    const h = harness();
    // Throwing on an unusable time would strand this page and every page after it.
    expect(content(h.ctx, { ...post, published_at: 'yesterday' }, 'posts')).toBeNull();
    expect(content(h.ctx, { ...comment, author_type: 'CommunityAiAgent' }, 'comments')).toEqual({
      fragments: [],
      activities: [],
    });
  });
  it('verifies without secrets in errors and makes discovery truncation explicit', async () => {
    const h = harness({}, [new Response('sensitive-token', { status: 401 })]);
    const verify = await h.connector.verify(h.ctx);
    expect(verify.ok).toBe(false);
    expect(verify.message).toContain('401');
    expect(verify.message).not.toContain('sensitive-token');
    h.advance(2000);
    h.responses.push(
      h.page(
        [{ id: 4, name: 'General', space_type: 'basic', community_id: 1, is_private: true }],
        true,
      ),
    );
    expect(await h.connector.discover(h.ctx)).toEqual({
      spaces: [{ id: '4', name: 'General', type: 'basic', private: true }],
      hasMore: true,
      nextPage: 2,
    });
  });
  it('walks space discovery from the page it was asked for', async () => {
    const h = harness();
    h.responses.push(
      h.page([{ id: 5, name: 'Later', space_type: 'basic', community_id: 1 }], true, 3),
    );
    expect(await h.connector.discover(h.ctx, { page: 3 })).toMatchObject({
      spaces: [{ id: '5' }],
      nextPage: 4,
    });
    expect(h.calls.map((call) => call.url.searchParams.get('page'))).toEqual(['3']);
  });
});
describe('Circle conservative monthly budget and deferrals', () => {
  it('persists successful call accounting and reserves 10 percent without losing the next cursor', async () => {
    const h = harness({ monthlyRequestBudget: 10 }, [{ id: 1 }]);
    h.ctx.pieceStore = { [BUDGET_KEY]: { window: '2026-09', attempts: 8 } };
    const r = await h.step(null);
    expect(r.nextCursor?.phase).toBe('members');
    expect(h.ctx.pieceStore?.[BUDGET_KEY]).toMatchObject({ attempts: 9 });
    await expect(h.step(r.nextCursor)).rejects.toBeInstanceOf(ConnectorRateLimitError);
    expect(h.calls).toHaveLength(1);
    h.advance(32 * 86400000);
    h.responses.push(h.page([member]));
    expect((await h.step(r.nextCursor)).fragments.length).toBeGreaterThan(0);
  });
  it('counts unsuccessful and uncommitted attempts in the same process', async () => {
    const h = harness({ monthlyRequestBudget: 2 }, [new Response('failure', { status: 500 })]);
    await expect(h.step(null)).rejects.toThrow('500');
    h.advance(2000);
    await expect(h.step(null)).rejects.toBeInstanceOf(ConnectorRateLimitError);
    expect(h.calls).toHaveLength(1);
    expect(h.ctx.pieceStore).toBeUndefined();
  });
  it('counts verify calls in the process ledger before an ingestion page commits', async () => {
    const h = harness({ monthlyRequestBudget: 2 }, [{ id: 1 }]);
    expect((await h.connector.verify(h.ctx)).ok).toBe(true);
    h.advance(2000);
    await expect(h.step(null)).rejects.toBeInstanceOf(ConnectorRateLimitError);
    expect(h.calls).toHaveLength(1);
  });
  it('honors Retry-After and never retries within a page', async () => {
    const h = harness({}, [
      new Response('rate limited', { status: 429, headers: { 'retry-after': '45' } }),
    ]);
    await expect(h.step(null)).rejects.toMatchObject({ retryAfterSeconds: 45 });
    h.advance(10000);
    await expect(h.step(null)).rejects.toMatchObject({ retryAfterSeconds: 35 });
    expect(h.calls).toHaveLength(1);
  });
  it('preserves request pacing across new page clients and connector instances from committed state', async () => {
    const h = harness({}, [{ id: 1 }]);
    await h.step(null);
    const restored = harness();
    restored.ctx.pieceStore = h.ctx.pieceStore ?? {};
    await expect(restored.step(null)).rejects.toMatchObject({ retryAfterSeconds: 1 });
    expect(restored.calls).toHaveLength(0);
  });
  it('rejects malformed saved budgets and oversized raw responses', async () => {
    const h = harness();
    h.ctx.pieceStore = { [BUDGET_KEY]: { window: '2026-09', attempts: -1 } };
    await expect(h.step(null)).rejects.toThrow();
    expect(h.calls).toHaveLength(0);
    h.ctx.pieceStore = {};
    h.responses.push(new Response('x'.repeat(8 * 1024 * 1024 + 1)));
    await expect(h.step(null)).rejects.toThrow('8 MiB');
  });
});

it('retains the parent from nesting or another copy of the same reply in either order', () => {
  const h = harness();
  const sparse = { ...comment, id: 11 };
  const linked = { ...sparse, parent_comment_id: comment.id };
  const nested = { ...comment, replies: [sparse] };
  for (const rows of [[nested], [sparse, nested], [sparse, linked], [linked, sparse]]) {
    const replies = comments(h.ctx, rows).activities.filter(
      (a) => a.externalId === '1:comment_created:11',
    );
    expect(replies).toHaveLength(1);
    expect(replies[0]?.payload.parentCommentId).toBe('7');
  }
  expect(sparse).not.toHaveProperty('parent_comment_id');
});

it('keeps the parent a reply names when it is listed under an earlier comment', () => {
  const h = harness();
  const first = { ...comment, id: 11, parent_comment_id: comment.id };
  const second = { ...comment, id: 12, parent_comment_id: 11 };
  const thread = { ...comment, replies: [first, second] };
  for (const rows of [[thread], [second, thread], [thread, second]]) {
    const parents = comments(h.ctx, rows).activities.map((a) => [
      a.externalId.split(':').pop(),
      a.payload.parentCommentId,
    ]);
    expect(Object.fromEntries(parents)).toEqual({ 7: undefined, 11: '7', 12: '11' });
  }
});

it('keeps conflicting parent links for moderation without guessing a recipient', () => {
  const h = harness();
  const a = { ...comment, id: 11, parent_comment_id: 7 };
  const b = { ...a, parent_comment_id: 8 };
  for (const pair of [
    [a, b],
    [b, a],
  ]) {
    const result = comments(h.ctx, pair);
    expect(result.activities).toHaveLength(1);
    expect(result.activities[0]?.payload).not.toHaveProperty('parentCommentId');
    for (const id of [7, 8]) {
      expect(
        comments(h.ctx, [...pair, { ...comment, id, flagged_for_approval_at: T }]).activities,
      ).toEqual([]);
    }
  }
});

it('imports documented nested replies once and bounds deeply nested comment trees', () => {
  const h = harness();
  const reply = { ...comment, id: 11, parent_comment_id: 7 };
  expect(
    comments(h.ctx, [{ ...comment, replies: [reply] }, reply]).activities.map((a) => a.externalId),
  ).toEqual(['1:comment_created:7', '1:comment_created:11']);
  expect(() =>
    comments(h.ctx, [
      { ...comment, replies: Array.from({ length: 1001 }, (_, i) => ({ ...comment, id: i + 20 })) },
    ]),
  ).toThrow('1000 nodes');
});

describe('Circle moderation and recovery regression coverage', () => {
  it('omits flagged posts/comments and known hidden-parent descendants regardless of page order', () => {
    const h = harness();
    const flagged = { ...comment, flagged_for_approval_at: T };
    expect(content(h.ctx, { ...post, flagged_for_approval_at: T }, 'posts')?.activities).toEqual(
      [],
    );
    expect(content(h.ctx, flagged, 'comments')?.fragments).toEqual([]);
    const reply = { ...comment, id: 11, parent_comment_id: 7 };
    const grandchild = { ...comment, id: 12, parent_comment_id: 11 };
    expect(
      comments(h.ctx, [reply, grandchild, { ...flagged, replies: [reply] }, comment]).activities,
    ).toEqual([]);
    const approved = comments(h.ctx, [
      {
        ...comment,
        flagged_for_approval_at: null,
        unresolved_flagged_reports_count: 2,
        replies: [reply],
      },
    ]);
    expect(approved.activities.map((a) => a.externalId)).toEqual([
      '1:comment_created:7',
      '1:comment_created:11',
    ]);
    expect(() => content(h.ctx, { ...flagged, community_id: 2 }, 'comments')).toThrow(
      'different community',
    );
  });
  it('refuses conflicting member linkage during a resumed individual lookup', async () => {
    const h = harness({}, [member]);
    h.ctx.pieceStore = { [STATE_KEY]: { communityId: '1', memberUsers: { '2': '99' } } };
    const before = structuredClone(h.ctx.pieceStore);
    await expect(
      h.step(cursor(h.ctx, 'member', { eventIds: ['8'], pendingMemberId: '2' })),
    ).rejects.toThrow('identity mapping');
    expect(h.ctx.pieceStore).toEqual(before);
  });
  it.each([
    ['9'.repeat(400), 300],
    ['999999999999999', 86400],
    ['Tue, 01 Jan 2100 00:00:00 GMT', 86400],
    ['malformed', 300],
  ])('sanitizes provider Retry-After %s and permits recovery', async (header, seconds) => {
    const h = harness({}, [
      new Response('', { status: 429, headers: { 'retry-after': String(header) } }),
    ]);
    await expect(h.step(null)).rejects.toMatchObject({ retryAfterSeconds: seconds });
    h.advance(Number(seconds) * 1000 + 1000);
    h.responses.push({ id: 1 });
    expect((await h.step(null)).nextCursor?.phase).toBe('members');
    expect(
      Number.isFinite(
        Number(
          (h.ctx.pieceStore?.[BUDGET_KEY] as { nextRequestAt: number } | undefined)?.nextRequestAt,
        ),
      ),
    ).toBe(true);
  });
});

it('rejects duplicate and overlapping pages before checkpointing', async () => {
  const h = harness();
  h.responses.push(h.page([member], true), h.page([member], false, 2));
  const first = await h.step(cursor(h.ctx, 'members'));
  const saved = structuredClone(h.ctx.pieceStore);
  await expect(h.step(first.nextCursor)).rejects.toThrow('overlapping');
  expect(h.ctx.pieceStore).toEqual(saved);
  const duplicate = harness();
  duplicate.responses.push(duplicate.page([member, member]));
  await expect(duplicate.step(cursor(duplicate.ctx, 'members'))).rejects.toThrow('duplicate');
});
it('walks past a newest-first members page shifted by a member who joined mid-walk', async () => {
  // Admin API v2 takes no `sort` for members, comments or RSVPs and lists them
  // newest first; one join between two page requests pushes page 1's last row
  // onto page 2. Refusing that overlap would fail every retry of page 2.
  const h = harness();
  const older = { ...member, id: 1, user_id: 29, email: 'older@example.com' };
  const oldest = { ...member, id: 3, user_id: 28, email: 'oldest@example.com' };
  h.responses.push(h.page([member, older], true), h.page([older, oldest], false, 2));
  const first = await h.step(cursor(h.ctx, 'members'));
  const second = await h.step(first.nextCursor);
  const emails = second.fragments.filter((f) => f.field === 'email').map((f) => f.value);
  expect(emails).toEqual(['oldest@example.com']);
  expect(second.warnings?.join(' ')).toContain('not read twice');
  expect(second.nextCursor?.phase).toBe('posts');
  // The last page's only member left and one joined: page 2 is nothing but
  // page 1's shifted last row, shorter than page 1. Still a live change.
  const tail = harness();
  tail.responses.push(tail.page([member, older], true), tail.page([older], false, 2));
  const tailFirst = await tail.step(cursor(tail.ctx, 'members'));
  const tailSecond = await tail.step(tailFirst.nextCursor);
  expect(tailSecond.fragments.filter((f) => f.field === 'email')).toEqual([]);
  expect(tailSecond.nextCursor?.phase).toBe('posts');
  // Posts are sorted oldest-first, so an overlap there is still a fault.
  const posts = harness();
  posts.responses.push(
    posts.page([post, { ...post, id: 6 }], true),
    posts.page(
      [
        { ...post, id: 6 },
        { ...post, id: 10 },
      ],
      false,
      2,
    ),
  );
  const p1 = await posts.step(cursor(posts.ctx, 'posts'));
  await expect(posts.step(p1.nextCursor)).rejects.toThrow('overlapping');
});
it('retains the event-page overlap guard across nested RSVP traversal', async () => {
  const h = harness();
  h.ctx.pieceStore = { [STATE_KEY]: { communityId: '1', memberUsers: { '2': '30' } } };
  h.responses.push(h.page([event], true), h.page([attendee]), h.page([event], false, 2));
  const events = await h.step(cursor(h.ctx, 'events'));
  const attendees = await h.step(events.nextCursor);
  await expect(h.step(attendees.nextCursor)).rejects.toThrow('overlapping');
});
it('omits unpublished posts even if a provider returns one in the published filter', () => {
  const h = harness();
  expect(content(h.ctx, { ...post, status: 'draft' }, 'posts')).toEqual({
    fragments: [],
    activities: [],
  });
});
it('keeps the member identity cache bounded and hydrates an evicted older member safely', async () => {
  const h = harness();
  const memberUsers = Object.fromEntries(
    Array.from({ length: 10000 }, (_, i) => [
      String(Number.MAX_SAFE_INTEGER - i),
      String(Number.MAX_SAFE_INTEGER - i),
    ]),
  );
  h.ctx.pieceStore = { [STATE_KEY]: { communityId: '1', memberUsers } };
  h.responses.push(
    h.page([{ ...member, id: 20000, user_id: 20010 }]),
    h.page([attendee]),
    member,
    h.page([attendee]),
  );
  await h.step(cursor(h.ctx, 'members'));
  let state = h.ctx.pieceStore?.[STATE_KEY] as {
    memberUsers: Record<string, string>;
    memberOrder: string[];
  };
  expect(Object.keys(state.memberUsers)).toHaveLength(10000);
  expect(state.memberUsers[String(Number.MAX_SAFE_INTEGER)]).toBeUndefined();
  const pending = await h.step(cursor(h.ctx, 'attendees', { eventIds: ['8'] }));
  const resolved = await h.step(pending.nextCursor);
  const result = await h.step(resolved.nextCursor);
  expect(result.activities[0]?.identityExternalId).toBe('1:user:30');
  state = h.ctx.pieceStore?.[STATE_KEY] as typeof state;
  expect(Object.keys(state.memberUsers)).toHaveLength(10000);
  expect(state.memberOrder).toHaveLength(10000);
  expect(Buffer.byteLength(JSON.stringify(h.ctx.pieceStore))).toBeLessThan(600 * 1024);
});

it('sanitizes credential-bearing transport errors before returning verify failures', async () => {
  const h = harness({}, [new Error('Invalid Authorization header Token sensitive-token')]);
  const verified = await h.connector.verify(h.ctx);
  expect(verified).toMatchObject({
    ok: false,
    message: expect.stringContaining('network access'),
  });
  expect(JSON.stringify(verified)).not.toContain('sensitive-token');
});

/**
 * One unusable record must cost that record, not the page it arrived on and
 * every page behind it. The cursor only advances on a page that *returns*, so
 * a throw from inside a per-row loop would pin the checkpoint and replay the
 * same row on every retry.
 */
describe('Circle stranded records are skipped and counted, never fatal', () => {
  const member = {
    id: 2,
    user_id: 30,
    community_id: 1,
    name: 'Quiet Member',
    updated_at: T,
    created_at: T,
  };

  it('keeps a members page when an invited account has no user yet', async () => {
    // `status=all` is what the connector asks for, so this row is expected,
    // not exotic: an invitation nobody has accepted has no `user_id`.
    const invited = { ...member, id: 3, user_id: null };
    const h = harness({ posts: false, comments: false, events: false }, [
      { page: 1, per_page: 100, has_next_page: false, records: [member, invited] },
    ]);
    const result = await h.step(cursor(h.ctx, 'members'));
    expect(result.stats.records).toBe(2);
    expect(result.stats.skipped).toBe(1);
    expect(result.warnings?.[0]).toContain('skipped');
    expect(result.fragments.some((f) => f.externalId === '1:user:30')).toBe(true);
    expect(result.nextCursor).toBeNull();
  });

  it('keeps a posts page when the author deleted their account', async () => {
    const orphan = { ...post, id: 6, user_id: null };
    const h = harness({ comments: false, events: false }, [
      { page: 1, per_page: 100, has_next_page: false, records: [post, orphan] },
    ]);
    const result = await h.step(cursor(h.ctx, 'posts'));
    expect(result.stats.skipped).toBe(1);
    expect(result.activities.map((a) => a.type)).toEqual(['post_created']);
    expect(result.nextCursor).toBeNull();
  });

  it('omits an RSVP whose member 404s instead of deadlocking on the lookup', async () => {
    // Retrying a permanent 404 would pin the cursor on `pendingMemberId`;
    // even `--cursor null` would walk straight back to it.
    const h = harness({}, [new Response('gone', { status: 404 })]);
    const looked = await h.step(cursor(h.ctx, 'member', { pendingMemberId: '2', eventIds: ['8'] }));
    expect(looked.stats.skipped).toBe(1);
    expect(looked.nextCursor?.phase).toBe('attendees');
    expect(looked.nextCursor?.pendingMemberId).toBeUndefined();
    const state = looked.pieceStore?.[STATE_KEY] as { unresolvedMembers: string[] };
    expect(state.unresolvedMembers).toEqual(['2']);

    // The attendees page then omits that member's RSVP rather than queueing the
    // same lookup again.
    h.responses.push({ page: 1, per_page: 100, has_next_page: false, records: [attendee] });
    const attendees = await h.step(looked.nextCursor);
    expect(attendees.nextCursor?.phase).not.toBe('member');
    expect(attendees.activities).toEqual([]);
    expect(attendees.stats.skipped).toBe(1);
  });

  it('looks a member up again once the members stream has seen them', async () => {
    // A member who 404'd during an RSVP lookup (an invitee who had not yet
    // accepted, say) and was later imported by the members stream is not gone.
    // In a community over the 10,000-entry mapping cache their mapping can be
    // evicted, and a stale `unresolvedMembers` entry would then drop their
    // RSVPs, chat replies and quiz results for good.
    const h = harness({}, [{ page: 1, per_page: 100, has_next_page: false, records: [member] }]);
    h.ctx.pieceStore = {
      [STATE_KEY]: { communityId: '1', memberUsers: {}, memberOrder: [], unresolvedMembers: ['2'] },
    };
    const seen = await h.step(cursor(h.ctx, 'members'));
    const state = seen.pieceStore?.[STATE_KEY] as {
      unresolvedMembers: string[];
      memberUsers: Record<string, string>;
      memberOrder: string[];
    };
    expect(state.unresolvedMembers).toEqual([]);
    expect(state.memberUsers).toEqual({ '2': '30' });

    // Evicted from the cache: the next attendee page asks Circle again.
    h.ctx.pieceStore = {
      [STATE_KEY]: { ...state, memberUsers: {}, memberOrder: [] },
    };
    h.responses.push({ page: 1, per_page: 100, has_next_page: false, records: [attendee] });
    const attendees = await h.step(cursor(h.ctx, 'attendees', { eventIds: ['8'] }));
    expect(attendees.nextCursor).toMatchObject({ phase: 'member', pendingMemberId: '2' });
  });

  it('retries rather than giving up when the member lookup fails transiently', async () => {
    // A 500 must keep the checkpoint where it is: a bad afternoon at the vendor
    // must not permanently erase a member's RSVPs.
    const h = harness({}, [new Response('boom', { status: 500 })]);
    await expect(
      h.step(cursor(h.ctx, 'member', { pendingMemberId: '2', eventIds: ['8'] })),
    ).rejects.toThrow();
  });

  it('omits an RSVP that carries no status or date', async () => {
    const unanswered = { ...attendee, id: 10, rsvp_status: null, rsvp_date: null };
    const h = harness({}, [
      { page: 1, per_page: 100, has_next_page: false, records: [attendee, unanswered] },
    ]);
    h.ctx.pieceStore = {
      [STATE_KEY]: {
        communityId: '1',
        memberUsers: { '2': '30' },
        memberOrder: ['2'],
        unresolvedMembers: [],
      },
    };
    const result = await h.step(cursor(h.ctx, 'attendees', { eventIds: ['8'] }));
    expect(result.activities.map((a) => a.type)).toEqual(['event_rsvp']);
    expect(result.stats.skipped).toBe(1);
  });

  it('stamps a denormalised snapshot with the record time, not the wall clock', () => {
    // Survivorship breaks a same-source tie on `observedAt`. Stamping a 2024
    // post snapshot with now() would let a stale display name outrank the
    // members page — and re-win on every reconciliation.
    const h = harness();
    const old = '2024-01-01T00:00:00.000Z';
    const parsed = content(h.ctx, { ...post, published_at: old, created_at: old }, 'posts');
    expect(parsed?.fragments.every((f) => f.observedAt === old)).toBe(true);
  });

  it('does not write an event-scoped headline into an attendee identity', () => {
    // Every other attendee attribute on an `event_attendees` row is
    // `member_`-prefixed. A bare `headline` there is the *event's*, and writing
    // an organiser's title into 200 attendees' `title` is content text becoming
    // an identity attribute (ADR 0007).
    const h = harness();
    const parsed = rsvp(
      h.ctx,
      { ...attendee, headline: 'Emergency all-hands: restructuring' },
      '30',
      '8',
    );
    expect(parsed?.fragments.some((f) => f.field === 'title')).toBe(false);
    const own = rsvp(h.ctx, { ...attendee, member_headline: 'Staff Engineer' }, '30', '8');
    expect(own?.fragments.find((f) => f.field === 'title')?.value).toBe('Staff Engineer');
  });
});

it('prefers Circle plain text and extracts nested HTML bodies transiently', () => {
  const h = harness();
  for (const body of [
    { html: '<p>ok &amp; fine</p>' },
    { body: '<p>ok &amp; fine</p>' },
    '<p>ok &amp; fine</p>',
  ]) {
    expect(content(h.ctx, { ...post, body }, 'posts')?.activities[0]?.body).toBe('ok & fine');
    expect(
      content(h.ctx, { ...post, body, body_plain_text: 'use <angle> literally' }, 'posts')
        ?.activities[0]?.body,
    ).toBe('use <angle> literally');
  }
});

it('keeps a plain-text description literal and parses only one that is markup', () => {
  const h = harness();
  const { body: _body, ...bare } = post;
  // A plain description's `<word>` is text, not an element.
  expect(
    content(h.ctx, { ...bare, description: 'Bring your <laptop> and questions' }, 'posts')
      ?.activities[0]?.body,
  ).toBe('Bring your <laptop> and questions');
  expect(
    content(h.ctx, { ...bare, description: '<p>Bring a <b>laptop</b></p>' }, 'posts')?.activities[0]
      ?.body,
  ).toBe('Bring a laptop');
});

it('continues event pagination past a page whose IDs are all unusable', async () => {
  const h = harness();
  h.responses.push(h.page([{ ...event, id: null }], true), h.page([event], false, 2), h.page([]));
  const skipped = await h.step(cursor(h.ctx, 'events'));
  expect(skipped.nextCursor).toMatchObject({ phase: 'events', page: 2 });
  expect(skipped.stats.skipped).toBe(1);
  const valid = await h.step(skipped.nextCursor);
  expect(valid.nextCursor).toMatchObject({ phase: 'attendees', eventIds: ['8'] });
  expect(valid.activities).toHaveLength(1);
  expect((await h.step(valid.nextCursor)).nextCursor).toBeNull();
  expect(h.calls[1]?.url.searchParams.get('page')).toBe('2');
});

it.each([
  { phase: 'members' as const, valid: member, malformed: { ...member, id: 101, user_id: null } },
  { phase: 'posts' as const, valid: post, malformed: { ...post, id: 101, user_id: null } },
  {
    phase: 'comments' as const,
    valid: comment,
    malformed: { ...comment, id: 101, created_at: null },
  },
  { phase: 'events' as const, valid: event, malformed: { ...event, id: 101, created_at: null } },
  {
    phase: 'attendees' as const,
    valid: attendee,
    malformed: { ...attendee, id: 101, rsvp_status: null },
  },
])(
  'counts missing IDs and malformed $phase records once each',
  async ({ phase, valid, malformed }) => {
    const h = harness();
    h.responses.push(h.page([valid, { ...valid, id: null }, malformed], true));
    h.ctx.pieceStore = {
      [STATE_KEY]: {
        communityId: '1',
        memberUsers: { '2': '30' },
        memberOrder: ['2'],
        unresolvedMembers: [],
      },
    };
    const result = await h.step(
      cursor(h.ctx, phase, phase === 'attendees' ? { eventIds: ['8'] } : {}),
    );
    expect(result.stats.records).toBe(3);
    expect(result.stats.skipped).toBe(2);
    expect(result.warnings).toContain(
      'Circle returned 2 record(s) with no usable identity, timestamp or status; they were skipped.',
    );
    if (phase === 'members') {
      expect(result.fragments.length).toBeGreaterThan(0);
      expect(result.fragments.every((fragment) => fragment.externalId === '1:user:30')).toBe(true);
    } else expect(result.activities).toHaveLength(1);
    expect(result.nextCursor).toMatchObject(
      phase === 'events'
        ? { phase: 'attendees', eventIds: ['8', '101'], eventsNextPage: 2 }
        : { phase, page: 2 },
    );
  },
);

it('counts omitted RSVP contact types once whether or not they have an ID', async () => {
  const h = harness();
  h.responses.push(
    h.page([
      { ...attendee, contact_type: 'Contact' },
      { ...attendee, id: null, contact_type: 'Contact' },
    ]),
  );
  const result = await h.step(cursor(h.ctx, 'attendees', { eventIds: ['8'] }));
  expect(result.stats.records).toBe(2);
  expect(result.stats.skipped).toBe(2);
  expect(result.activities).toHaveLength(0);
  expect(result.nextCursor).toBeNull();
});

describe('a complete RSVP roster', () => {
  const second = { ...attendee, id: 10, community_member_id: 3, member_email: 'b@example.com' };
  const known = (h: ReturnType<typeof harness>) => {
    h.ctx.pieceStore = {
      ...h.ctx.pieceStore,
      [STATE_KEY]: {
        communityId: '1',
        memberUsers: { '2': '30', '3': '31' },
        memberOrder: ['2', '3'],
        unresolvedMembers: [],
      },
    };
  };
  const start = (h: ReturnType<typeof harness>, eventIds = ['8']) =>
    CircleCursor.parse({
      scope: scope(h.ctx.config),
      phase: 'attendees',
      page: 1,
      eventIds,
      eventPageIds: eventIds,
    });

  it('reports who a finished event roster lists, across pages, once', async () => {
    const h = harness();
    known(h);
    h.responses.push(
      { ...h.page([attendee], true), count: 2 },
      { ...h.page([second], false, 2), count: 2 },
    );
    const first = await h.step(start(h));
    expect(first.eventRosters).toBeUndefined();
    expect(JSON.stringify(first.nextCursor)).not.toMatch(/quiet|Quiet/);
    const last = await h.step(CircleCursor.parse(first.nextCursor));
    expect(last.eventRosters).toEqual([
      {
        threadRef: 'circle:event:8',
        readAt: expect.any(String),
        listed: [
          { externalId: '1:user:30', status: 'yes' },
          { externalId: '1:user:31', status: 'yes' },
        ],
      },
    ]);
    expect(last.nextCursor).toBeNull();
  });

  it.each([
    ['2026-09-13T13:00:00.000536+01:00', false, 'no'],
    ['2026-09-13T13:00:00.000536+01:00', true, 'no'],
    ['2026-09-13T13:00:00.0002780+01:00', true, 'yes'],
  ] as const)(
    'settles same-page responses by instant (%s, reverse %s)',
    async (date, reverse, status) => {
      const h = harness();
      known(h);
      const rows = [
        { ...attendee, rsvp_date: '2026-09-13T12:00:00.000278Z' },
        { ...attendee, id: 10, rsvp_status: 'no', rsvp_date: date },
      ];
      h.responses.push(h.page(reverse ? rows.reverse() : rows));
      const result = await h.step(start(h));
      expect(result.eventRosters?.[0]?.listed).toEqual([{ externalId: '1:user:30', status }]);
      expect(result.activities.find((a) => a.externalId === `1:rsvp:9:${T}:yes`)?.occurredAt).toBe(
        '2026-09-13T12:00:00.000278Z',
      );
    },
  );

  it('keeps the later page’s known answer even with an older RSVP date, and checks counts before grouping', async () => {
    const h = harness();
    known(h);
    h.responses.push(
      { ...h.page([attendee], true), count: 2 },
      {
        ...h.page(
          [{ ...attendee, id: 10, rsvp_status: 'no', rsvp_date: '2026-01-01T00:00:00Z' }],
          false,
          2,
        ),
        count: 2,
      },
    );
    const first = await h.step(start(h));
    const last = await h.step(CircleCursor.parse(first.nextCursor));
    expect(last.eventRosters?.[0]?.listed).toEqual([{ externalId: '1:user:30', status: 'no' }]);
    expect(last.activities).toHaveLength(1);
  });

  it.each([true, false])('checks RSVP IDs across nonadjacent pages (repeat %s)', async (repeat) => {
    const h = harness();
    known(h);
    h.responses.push(
      { ...h.page([attendee], true), count: 3 },
      { ...h.page([second], true, 2), count: 3 },
      { ...h.page([repeat ? attendee : { ...attendee, id: 11 }], false, 3), count: 3 },
    );
    const first = await h.step(start(h));
    const middle = await h.step(CircleCursor.parse(first.nextCursor));
    const last = await h.step(CircleCursor.parse(JSON.parse(JSON.stringify(middle.nextCursor))));
    expect(last.activities).toHaveLength(1);
    if (repeat) expect(last.eventRosters).toBeUndefined();
    else expect(last.eventRosters?.[0]?.listed).toHaveLength(2);
  });

  it('keeps activity but cannot prove absence from a legacy cursor missing earlier IDs', async () => {
    const h = harness();
    known(h);
    const cursor = CircleCursor.parse({
      ...start(h),
      page: 3,
      previousIds: ['10'],
      roster: {
        listed: [
          ['1:user:30', 'yes'],
          ['1:user:31', 'yes'],
        ],
        rows: 2,
        total: 3,
        partial: false,
      },
    });
    h.responses.push({ ...h.page([attendee], false, 3), count: 3 });
    const last = await h.step(cursor);
    expect(last.activities).toHaveLength(1);
    expect(last.eventRosters).toBeUndefined();
  });

  it('resumes legacy conflicting undated answers as listed with unknown status', async () => {
    const h = harness();
    known(h);
    const cursor = CircleCursor.parse({
      ...start(h),
      page: 2,
      previousIds: ['8', '9'],
      roster: {
        listed: [
          ['1:user:30', 'yes'],
          ['1:user:30', 'no'],
        ],
        rows: 2,
        total: 3,
        partial: false,
      },
    });
    h.responses.push({ ...h.page([second], false, 2), count: 3 });
    const last = await h.step(cursor);
    expect(last.eventRosters?.[0]?.listed).toEqual([
      { externalId: '1:user:30', status: null },
      { externalId: '1:user:31', status: 'yes' },
    ]);
  });

  it('settles simultaneous answers as yes, retaining both distinct activities', async () => {
    const h = harness();
    known(h);
    h.responses.push(h.page([attendee, { ...attendee, id: 10, rsvp_status: 'no' }]));
    const result = await h.step(start(h));
    expect(result.activities).toHaveLength(2);
    expect(result.eventRosters?.[0]?.listed).toEqual([{ externalId: '1:user:30', status: 'yes' }]);
  });

  it('does not trust a roster over several pages with no total to check it against', async () => {
    const h = harness();
    known(h);
    // A row deleted between the pages moves another past the page already read.
    h.responses.push(h.page([attendee], true), h.page([second], false, 2));
    const first = await h.step(start(h));
    const last = await h.step(CircleCursor.parse(first.nextCursor));
    expect(last.nextCursor).toBeNull();
    expect(last.eventRosters).toBeUndefined();
    // Their RSVPs are still imported: only the withdrawal evidence is withheld.
    expect(last.activities.map((a) => a.identityExternalId)).toEqual(['1:user:31']);
  });

  it('trusts one page with no total, as long as the read started on it', async () => {
    const h = harness();
    known(h);
    h.responses.push(h.page([attendee]));
    expect((await h.step(start(h))).eventRosters?.[0]?.listed).toEqual([
      { externalId: '1:user:30', status: 'yes' },
    ]);
  });

  it('does not trust a walk resumed mid-roster from a checkpoint with no roster in it', async () => {
    const h = harness();
    known(h);
    const midWalk = CircleCursor.parse({ ...start(h), page: 2 });
    h.responses.push({ ...h.page([second], false, 2), count: 1 });
    const last = await h.step(midWalk);
    expect(last.eventRosters).toBeUndefined();
  });

  it('reports an empty roster when Circle lists nobody', async () => {
    const h = harness();
    known(h);
    h.responses.push(h.page([]));
    const last = await h.step(start(h));
    expect(last.eventRosters).toEqual([
      { threadRef: 'circle:event:8', readAt: expect.any(String), listed: [] },
    ]);
  });

  it('reports nothing when the read fails part way, and does not carry it into a later walk', async () => {
    const h = harness();
    known(h);
    h.responses.push(h.page([attendee], true), new Response('nope', { status: 500 }));
    const first = await h.step(start(h));
    await expect(h.step(CircleCursor.parse(first.nextCursor))).rejects.toThrow();
    h.advance(3_600_000);
    h.responses.push(h.page([second]));
    const fresh = await h.step(start(h));
    expect(fresh.eventRosters?.[0]?.listed).toEqual([{ externalId: '1:user:31', status: 'yes' }]);
  });

  it('keeps each event roster to its own event', async () => {
    const h = harness();
    known(h);
    h.responses.push(h.page([attendee]), h.page([{ ...second, event_id: 11 }]));
    const first = await h.step(start(h, ['8', '11']));
    expect(first.eventRosters?.[0]).toMatchObject({
      threadRef: 'circle:event:8',
      listed: [{ externalId: '1:user:30', status: 'yes' }],
    });
    const next = await h.step(CircleCursor.parse(first.nextCursor));
    expect(next.eventRosters?.[0]).toMatchObject({
      threadRef: 'circle:event:11',
      listed: [{ externalId: '1:user:31', status: 'yes' }],
    });
  });

  it('counts a listed row with no answer as listed, since it is not an absence', async () => {
    const h = harness();
    known(h);
    const { rsvp_status: _status, rsvp_date: _date, ...invited } = attendee;
    h.responses.push(h.page([invited]));
    const last = await h.step(start(h));
    expect(last.eventRosters?.[0]?.listed).toEqual([{ externalId: '1:user:30', status: null }]);
  });

  it.each([
    [
      'a row moved between pages during the read',
      (h: ReturnType<typeof harness>) => [
        h.page([attendee], true),
        h.page([attendee, second], false, 2),
      ],
    ],
    [
      'a listed member who cannot be resolved',
      (h: ReturnType<typeof harness>) => [
        h.page([attendee], true),
        h.page([{ ...second, community_member_id: 99 }], false, 2),
        new Response('gone', { status: 404 }),
        h.page([{ ...second, community_member_id: 99 }], false, 2),
      ],
    ],
    [
      'a total that changed during the read',
      (h: ReturnType<typeof harness>) => [
        { ...h.page([attendee], true), count: 3 },
        { ...h.page([second], false, 2), count: 2 },
      ],
    ],
    [
      'a total that does not match the rows read',
      (h: ReturnType<typeof harness>) => [
        { ...h.page([attendee], true), count: 3 },
        { ...h.page([second], false, 2), count: 3 },
      ],
    ],
  ])('reports nothing after %s', async (_name, responses) => {
    const h = harness();
    known(h);
    h.responses.push(...responses(h));
    let result = await h.step(start(h));
    for (let i = 0; i < 5 && result.nextCursor; i++)
      result = await h.step(CircleCursor.parse(result.nextCursor));
    expect(result.nextCursor).toBeNull();
    expect(result.eventRosters).toBeUndefined();
  });

  it('reports nothing for a roster too large to hold in the checkpoint', async () => {
    const h = harness();
    known(h);
    const cursor = CircleCursor.parse({
      ...start(h),
      page: 2,
      roster: {
        listed: Array.from({ length: 5000 }, (_, i) => [`1:user:${i + 1}`, 'yes']),
        rows: 5000,
        total: null,
        partial: false,
      },
    });
    h.responses.push(h.page([attendee], true, 2), h.page([second], false, 3));
    const middle = await h.step(cursor);
    expect(JSON.stringify(middle.nextCursor).length).toBeLessThan(2000);
    const last = await h.step(CircleCursor.parse(middle.nextCursor));
    expect(last.eventRosters).toBeUndefined();
  });
});

it.each([
  'posts',
  'comments',
  'events',
  'attendees',
  'member',
  'chat-member',
  'course-member',
] as const)('honors disabled stream settings before reading a %s checkpoint', async (phase) => {
  const h = harness({ posts: false, comments: false, events: false });
  await expect(h.step(cursor(h.ctx, phase))).rejects.toThrow('disabled stream');
  expect(h.calls).toEqual([]);
});

it.each([new DOMException('slow', 'TimeoutError'), new TypeError('fetch failed')])(
  'a request that Circle does not answer is an outage, without its text: %s',
  async (cause) => {
    const h = harness({}, [cause]);
    const error = await h.connector.backfill(h.ctx, null).catch((e: unknown) => e);
    expect(providerUnavailable(error)).toBe(true);
    expect(String(error)).not.toContain(cause.message);
  },
);
