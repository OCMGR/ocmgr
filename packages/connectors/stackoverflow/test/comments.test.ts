import type { ConnectorContext } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import {
  COMMENT_FILTER,
  createStackoverflowConnector,
  StackoverflowConfig,
  StackoverflowCursor,
  StackoverflowPollState,
} from '../src/index.js';
import { pagingConnector } from './fake-stackoverflow.js';

const time = 1_792_886_400;
const context = (): ConnectorContext<StackoverflowConfig> => ({
  connectionId: 'conn',
  ingestRunId: 'run',
  credentials: {},
  now: () => new Date(time * 1000).toISOString(),
  config: StackoverflowConfig.parse({ tags: ['typescript'], pageSize: 1, enabled: true }),
});
const response = (items: unknown[], has_more = false) =>
  new Response(JSON.stringify({ items, has_more, quota_remaining: 999 }));
const scope = (ctx: ConnectorContext<StackoverflowConfig>) =>
  JSON.stringify([ctx.config.baseUrl, ctx.config.tags, ctx.config.fromdate, ctx.config.pageSize]);
const owner = { user_id: 7, display_name: 'Author' },
  target = { user_id: 8, display_name: 'Recipient' };

describe('Stack Overflow directed comments', () => {
  it('drains question and answer comments with explicit recipients and durable child checkpoints', async () => {
    const ctx = context();
    const calls: URL[] = [];
    const fetcher: typeof fetch = async (input) => {
      const u = new URL(String(input));
      calls.push(u);
      const path = u.pathname.replace('/2.3', '');
      if (path === '/questions') return response([{ question_id: 1, creation_date: 1000, owner }]);
      if (path === '/questions/1/answers')
        return response([{ question_id: 1, answer_id: 2, creation_date: 1001, owner }]);
      if (path.startsWith('/users/')) return response([owner]);
      if (path === '/posts/1/comments')
        return Number(u.searchParams.get('page')) === 1
          ? response(
              [{ comment_id: 3, post_id: 1, creation_date: 1002, owner, reply_to_user: target }],
              true,
            )
          : response([{ comment_id: 4, post_id: 1, creation_date: 1003, owner }]);
      if (path === '/posts/2/comments')
        return response([
          {
            comment_id: 5,
            post_id: 2,
            creation_date: 1004,
            owner,
            reply_to_user: { display_name: 'deleted' },
          },
        ]);
      throw new Error(path);
    };
    let cursor: StackoverflowCursor | null = null;
    const activities = [],
      fragments = [];
    let pages = 0;
    do {
      const page = await pagingConnector({ fetch: fetcher }).backfill(ctx, cursor);
      activities.push(...page.activities);
      fragments.push(...page.fragments);
      if (page.nextCursor) expect(page.pieceStore?.['stackoverflow:activity']).toBeUndefined();
      ctx.pieceStore = page.pieceStore ?? {};
      cursor = page.nextCursor
        ? StackoverflowCursor.parse(JSON.parse(JSON.stringify(page.nextCursor)))
        : null;
      expect(++pages).toBeLessThan(10);
    } while (cursor);
    expect(activities.map((a) => a.externalId)).toEqual([
      'question:1',
      'comment:3',
      'comment:4',
      'answer:2',
      'comment:5',
    ]);
    expect(activities.map((a) => a.payload.question_id)).toEqual([1, 1, 1, 1, 1]);
    expect(activities[1]?.context?.response).toEqual({
      kind: 'reply',
      targetIdentityExternalId: '8',
    });
    expect(activities[2]?.context?.response).toBeUndefined();
    expect(activities[4]?.context?.response).toBeUndefined();
    expect(fragments.some((f) => f.externalId === '8')).toBe(true);
    expect(
      calls
        .filter((u) => u.pathname.includes('/comments'))
        .every((u) => u.searchParams.get('filter') === COMMENT_FILTER),
    ).toBe(true);
    expect(
      StackoverflowPollState.parse(ctx.pieceStore?.['stackoverflow:activity'])
        .commentsCoveredThrough,
    ).toBe(time);
  });
  it('revisits inactive old questions daily because comments do not reliably move last_activity_date', async () => {
    const ctx = context();
    ctx.pieceStore = {
      'stackoverflow:activity': {
        scope: scope(ctx),
        activitySince: time - 600,
        commentsCoveredThrough: time - 86401,
      },
    };
    const calls: URL[] = [];
    const connector = pagingConnector({
      fetch: async (input) => {
        const u = new URL(String(input));
        calls.push(u);
        if (u.pathname.endsWith('/comments')) return response([]);
        return response([{ question_id: 1, creation_date: 1000 }]);
      },
    });
    const roots = await connector.backfill(ctx, null);
    expect(calls[0]?.searchParams.get('sort')).toBe('creation');
    expect(calls[0]?.searchParams.has('min')).toBe(false);
    expect(roots.nextCursor?.comments?.fromdate).toBe(time - 86401 - 300);
    await connector.backfill(ctx, roots.nextCursor);
    expect(calls[1]?.searchParams.get('fromdate')).toBe(String(time - 86401 - 300));
    // Between daily sweeps the smaller question-activity walk remains available.
    ctx.pieceStore = {
      'stackoverflow:activity': {
        scope: scope(ctx),
        activitySince: time - 600,
        commentsCoveredThrough: time - 3600,
      },
    };
    await connector.backfill(ctx, null);
    expect(calls[2]?.searchParams.get('sort')).toBe('activity');
    expect(calls[2]?.searchParams.get('min')).toBe(String(time - 600));
  });
  it.each([{}, { commentsSweptAt: time - 600 }])(
    'collects historical comments without proven coverage: %j',
    async (legacy) => {
      const ctx = context();
      ctx.config.fromdate = 1000;
      ctx.pieceStore = {
        'stackoverflow:activity': { scope: scope(ctx), activitySince: time - 600, ...legacy },
      };
      const connector = pagingConnector({
        fetch: async (input) => {
          const url = new URL(String(input));
          if (url.pathname.endsWith('/comments'))
            return response(
              Number(url.searchParams.get('fromdate')) <= 1001
                ? [{ comment_id: 3, post_id: 1, creation_date: 1001, owner }]
                : [],
            );
          return response([{ question_id: 1, creation_date: 1000 }]);
        },
      });
      const roots = await connector.backfill(ctx, null);
      const comments = await connector.backfill(ctx, roots.nextCursor);
      expect(comments.activities.map((activity) => activity.externalId)).toEqual(['comment:3']);
    },
  );

  it('drops the old tag population’s comment watermark when starting a posts-only scope', async () => {
    const ctx = context();
    ctx.pieceStore = {
      'stackoverflow:activity': {
        scope: scope(ctx),
        activitySince: time - 600,
        commentsCoveredThrough: time - 1000,
      },
    };
    ctx.config.tags = ['other'];
    ctx.config.comments = false;
    const connector = pagingConnector({ fetch: async () => response([]) });
    const roots = await connector.backfill(ctx, null);
    expect(roots.nextCursor).toBeNull();
    expect(roots.pieceStore?.['stackoverflow:activity']).toEqual({
      scope: scope(ctx),
      activitySince: time - 300,
      activityCatchupPending: true,
    });
  });

  it.each(['current', 'commentsCoveredThrough', 'commentsSweptAt'])(
    'catches up both tags after a multi-day comment sweep (%s checkpoint)',
    async (version) => {
      const ctx = context();
      ctx.config.tags = ['first', 'second'];
      ctx.config.fromdate = 1000;
      const floor = time - 1200;
      const expectedFloor = version === 'current' ? floor : ctx.config.fromdate;
      ctx.pieceStore = {
        'stackoverflow:activity': {
          scope: scope(ctx),
          activitySince: floor,
          ...(version === 'current'
            ? { activityCatchupPending: false, commentsCoveredThrough: time - 90000 }
            : { [version]: time - 90000 }),
        },
      };
      let clock = time;
      ctx.now = () => new Date(clock * 1000).toISOString();
      const queries: URLSearchParams[] = [];
      let fail = true;
      const connector = pagingConnector({
        fetch: async (input) => {
          const u = new URL(String(input));
          if (u.pathname.endsWith('/questions')) {
            queries.push(u.searchParams);
            // The first two requests are the daily sweep, one per tag.
            if (queries.length <= 2) {
              clock = time + 86401;
              return response([]);
            }
            if (u.searchParams.get('tagged') === 'second') {
              if (fail) {
                fail = false;
                throw new Error('temporary outage');
              }
              if (Number(u.searchParams.get('min')) <= time - 600)
                return response([{ question_id: 9, creation_date: 100 }]);
            }
          }
          if (u.pathname.endsWith('/answers'))
            return response([{ question_id: 9, answer_id: 10, creation_date: time - 600, owner }]);
          return response([]);
        },
      });
      let cursor: StackoverflowCursor | null = null;
      const nextPage = async () => {
        const page = await connector.backfill(ctx, cursor);
        cursor =
          page.nextCursor && StackoverflowCursor.parse(JSON.parse(JSON.stringify(page.nextCursor)));
        ctx.pieceStore = page.pieceStore ?? {};
        return page;
      };
      await nextPage();
      await nextPage();
      expect(cursor).toBeNull();
      expect(ctx.pieceStore['stackoverflow:activity']).toMatchObject({
        activitySince: expectedFloor,
        activityCatchupPending: true,
        commentsCoveredThrough: time,
      });
      await nextPage();
      await expect(nextPage()).rejects.toThrow();
      expect(ctx.pieceStore['stackoverflow:activity']).toMatchObject({
        activitySince: expectedFloor,
      });
      const ids: string[] = [];
      do {
        ids.push(...(await nextPage()).activities.map((row) => row.externalId));
      } while (cursor);
      expect(ids).toContain('answer:10');
      expect(queries.map((q) => [q.get('sort'), q.get('tagged')])).toEqual([
        ['activity', 'first'],
        ['activity', 'second'],
        ['activity', 'first'],
        ['activity', 'second'],
        ['activity', 'second'],
      ]);
      expect(queries.slice(0, 2).map((q) => q.get('min'))).toEqual(['1000', '1000']);
      expect(queries.slice(2).map((q) => q.get('min'))).toEqual(
        Array(3).fill(String(expectedFloor)),
      );
      expect(ctx.pieceStore['stackoverflow:activity']).toMatchObject({
        activitySince: clock - 300,
        activityCatchupPending: false,
        commentsCoveredThrough: time,
      });
    },
  );

  it.each([25, 26])(
    'rebases keyless comment page %i without skipping its boundary second',
    async (pageNumber) => {
      const ctx = context();
      const cursor = StackoverflowCursor.parse({
        scope: scope(ctx),
        cycleStartedAt: time,
        collectComments: true,
        comments: { postIds: [1], page: pageNumber, fromdate: 0, resume: null },
      });
      const connector = pagingConnector({
        fetch: async (input) => {
          expect(new URL(String(input)).searchParams.get('page')).toBe('25');
          return response(
            [{ comment_id: 1, post_id: 1, creation_date: 2000, owner, reply_to_user: target }],
            true,
          );
        },
      });
      const page = await connector.backfill(ctx, cursor);
      expect(page.nextCursor?.comments).toMatchObject({ page: 1, fromdate: 2000, resume: null });
      if (!cursor.comments) throw new Error('missing comment checkpoint');
      await expect(
        connector.backfill(ctx, { ...cursor, comments: { ...cursor.comments, fromdate: 2000 } }),
      ).rejects.toThrow('set STACKEXCHANGE_KEY');
    },
  );
  it('rejects comments for posts outside the requested batch', async () => {
    const ctx = context();
    const cursor = StackoverflowCursor.parse({
      scope: scope(ctx),
      comments: { postIds: [1], page: 1, fromdate: 0, resume: null },
    });
    const connector = pagingConnector({
      fetch: async () => response([{ comment_id: 3, post_id: 999, creation_date: 1, owner }]),
    });
    await expect(connector.backfill(ctx, cursor)).rejects.toThrow('unrequested post');
  });
});

it.each(['questions', 'answers'] as const)(
  'uses current tags and parent IDs for %s comments',
  async (stream) => {
    const ctx = context();
    const calls: string[] = [];
    const connector = createStackoverflowConnector({
      fetch: async (input) => {
        const path = new URL(String(input)).pathname.replace('/2.3', '');
        calls.push(path);
        if (path === '/answers/1;2')
          return response([
            { answer_id: 1, question_id: 11 },
            { answer_id: 2, question_id: 12 },
          ]);
        if (path.startsWith('/questions/')) {
          const ids = stream === 'questions' ? [1, 2] : [11, 12];
          return response(
            ids.map((question_id, i) => ({
              question_id,
              title: 'Current',
              tags: [i ? 'typescript' : 'other'],
            })),
          );
        }
        if (path === '/posts/2/comments')
          return response([{ comment_id: 3, post_id: 2, owner, creation_date: 1 }]);
        throw new Error('Unexpected source request');
      },
    });
    const cursor = StackoverflowCursor.parse({
      scope: scope(ctx),
      stream,
      comments: {
        postIds: [1, 2],
        questionIds: { 1: 888, 2: 999 },
        page: 1,
        fromdate: 0,
        resume: null,
      },
    });
    const page = await connector.backfill(ctx, cursor);
    expect(calls.at(-1)).toBe('/posts/2/comments');
    expect(page.activities[0]?.payload.question_id).toBe(stream === 'questions' ? 2 : 12);
    calls.length = 0;
    const disabled = await connector.backfill(
      { ...ctx, config: { ...ctx.config, comments: false } },
      cursor,
    );
    expect(disabled.activities).toEqual([]);
    expect(calls).toEqual([]);
  },
);
it('skips a question whose current tags no longer match before requesting answers', async () => {
  const ctx = context();
  const requests: string[] = [];
  const connector = createStackoverflowConnector({
    fetch: async (input) => {
      requests.push(new URL(String(input)).pathname);
      return response([{ question_id: 1, title: 'Current', tags: ['other'] }]);
    },
  });
  const page = await connector.backfill(
    ctx,
    StackoverflowCursor.parse({
      scope: scope(ctx),
      stream: 'answers',
      questions: [{ id: 1, title: 'Old' }],
    }),
  );
  expect(requests).toEqual(['/2.3/questions/1']);
  expect(page).toMatchObject({ activities: [], fragments: [], nextCursor: null });
});

it.each(['answers', 'question comments', 'answer comments'] as const)(
  'restarts only the affected %s batch when a question loses its tag',
  async (kind) => {
    const ctx = context();
    ctx.config.fromdate = 1000;
    const answers = kind === 'answers';
    ctx.config.comments = !answers;
    const batch = kind === 'answer comments' ? [11, 12] : [1, 2];
    const requests: string[] = [];
    const connector = createStackoverflowConnector({
      fetch: async (input) => {
        const url = new URL(String(input));
        const path = url.pathname.replace('/2.3', '');
        if (path.startsWith('/answers/'))
          return response([1, 2].map((id) => ({ answer_id: id + 10, question_id: id })));
        if (path.endsWith('/answers') || path.endsWith('/comments')) {
          const page = Number(url.searchParams.get('page'));
          requests.push([path, page, url.searchParams.get('fromdate')].join(' '));
          const record = answers
            ? { answer_id: 20 + page, question_id: 2 }
            : { comment_id: 20 + page, post_id: batch[1] };
          return response([{ ...record, creation_date: 1100 + page, owner }], page === 1);
        }
        if (path.startsWith('/users/')) return response([owner]);
        return response(
          [1, 2].map((question_id) => ({
            question_id,
            title: 'Q',
            tags: [question_id === 2 ? 'typescript' : 'other'],
          })),
        );
      },
    });
    const cursor = StackoverflowCursor.parse({
      scope: scope(ctx),
      fromdate: 1000,
      cycleStartedAt: time,
      stream: kind === 'question comments' ? 'questions' : 'answers',
      questions: [1, 2].map((id) => ({ id, title: 'Q' })),
      ...(answers
        ? { answerPage: 2, answersFrom: 1100 }
        : {
            commentsSince: 1050,
            comments: { postIds: batch, page: 2, fromdate: 1100, resume: null },
          }),
    });
    const first = await connector.backfill(ctx, cursor);
    expect(first.activities[0]?.externalId).toBe(answers ? 'answer:21' : 'comment:21');
    const second = await connector.backfill(
      ctx,
      StackoverflowCursor.parse(JSON.parse(JSON.stringify(first.nextCursor))),
    );
    expect(second.nextCursor).toBeNull();
    const path = answers ? '/questions/2/answers' : `/posts/${batch[1]}/comments`;
    expect(requests).toEqual([1, 2].map((page) => `${path} ${page} ${answers ? 1000 : 1050}`));
  },
);

it('keeps the previous coverage date when comments are switched off for one child page', async () => {
  const ctx = context();
  const previous = time - 90000;
  ctx.pieceStore = {
    'stackoverflow:activity': {
      scope: scope(ctx),
      activitySince: time - 600,
      commentsCoveredThrough: previous,
    },
  };
  const connector = pagingConnector({
    fetch: async (input) =>
      new URL(String(input)).pathname.endsWith('/questions')
        ? response([{ question_id: 1, creation_date: 1000 }])
        : response([]),
  });
  const root = await connector.backfill(ctx, null);
  expect(root.nextCursor?.comments).toBeDefined();
  ctx.config.comments = false;
  const skipped = await connector.backfill(ctx, root.nextCursor);
  ctx.config.comments = true;
  const end = await connector.backfill(ctx, skipped.nextCursor);
  expect(end.nextCursor).toBeNull();
  expect(end.pieceStore?.['stackoverflow:activity']).toMatchObject({
    commentsCoveredThrough: previous,
  });
});

it('finishes an older creation-ordered sweep without claiming coverage of older parents', async () => {
  const ctx = context();
  ctx.config.fromdate = 1000;
  const previous = time - 90000;
  ctx.pieceStore = {
    'stackoverflow:activity': {
      scope: scope(ctx),
      activitySince: time - 600,
      activityCatchupPending: false,
      commentsCoveredThrough: previous,
    },
  };
  const cursor = StackoverflowCursor.parse({
    scope: scope(ctx),
    page: 2,
    fromdate: 1000,
    cycleStartedAt: time,
    commentSweep: true,
    collectComments: true,
    commentsSince: previous - 300,
  });
  const calls: URL[] = [];
  const connector = pagingConnector({
    fetch: async (input) => {
      calls.push(new URL(String(input)));
      return response([]);
    },
  });
  const end = await connector.backfill(ctx, cursor);
  expect(end.nextCursor).toBeNull();
  expect(calls[0]?.searchParams.get('sort')).toBe('creation');
  expect(end.pieceStore?.['stackoverflow:activity']).toMatchObject({
    commentsCoveredThrough: previous,
    activityCatchupPending: true,
  });
});

it('finds a later comment on a recent answer to a question older than the history start', async () => {
  const ctx = context();
  ctx.config.fromdate = 1000;
  ctx.pieceStore = {
    'stackoverflow:activity': {
      scope: scope(ctx),
      activitySince: time - 600,
      activityCatchupPending: false,
      commentsCoveredThrough: time - 90000,
    },
  };
  const requests: URL[] = [];
  const connector = pagingConnector({
    fetch: async (input) => {
      const url = new URL(String(input));
      requests.push(url);
      if (url.pathname.endsWith('/questions')) {
        const query = url.searchParams;
        return response(
          Number(query.get('fromdate')) <= 500 && Number(query.get('min')) <= time - 100000
            ? [{ question_id: 1, creation_date: 500, last_activity_date: time - 100000, owner }]
            : [],
        );
      }
      if (url.pathname.endsWith('/answers'))
        return response([{ question_id: 1, answer_id: 2, creation_date: time - 100000, owner }]);
      if (url.pathname.endsWith('/posts/2/comments'))
        return response([{ post_id: 2, comment_id: 3, creation_date: time - 500, owner }]);
      return response([]);
    },
  });
  const ids: string[] = [];
  let cursor: StackoverflowCursor | null = null;
  do {
    const page = await connector.backfill(ctx, cursor);
    ids.push(...page.activities.map((a) => a.externalId));
    ctx.pieceStore = page.pieceStore ?? {};
    cursor =
      page.nextCursor && StackoverflowCursor.parse(JSON.parse(JSON.stringify(page.nextCursor)));
  } while (cursor);
  expect(ids).toContain('comment:3');
  expect(ids).not.toContain('question:1');
  expect(requests.filter((u) => u.pathname.endsWith('/questions'))).toHaveLength(1);
  expect(requests.find((u) => u.pathname.endsWith('/answers'))?.searchParams.get('fromdate')).toBe(
    '1000',
  );
  expect(
    requests.find((u) => u.pathname.endsWith('/posts/2/comments'))?.searchParams.get('fromdate'),
  ).toBe(String(time - 90300));
  expect(ctx.pieceStore['stackoverflow:activity']).toMatchObject({
    activitySince: time - 600,
    activityCatchupPending: true,
    commentsCoveredThrough: time,
  });
});

it.each(['key', undefined])(
  'reads earlier comments on a question that becomes active during a daily sweep (key: %s)',
  async (key) => {
    const ctx = context();
    if (key) ctx.credentials = { key };
    ctx.config.fromdate = 1000;
    ctx.config.pageSize = 2;
    ctx.pieceStore = {
      'stackoverflow:activity': {
        scope: scope(ctx),
        activitySince: time - 600,
        activityCatchupPending: false,
        commentsCoveredThrough: time - 90000,
      },
    };
    // Six questions, 50 hours to 45 hours since their last activity. Every
    // one has a comment from 10 hours ago, which did not change that date.
    const active = new Map([1, 2, 3, 4, 5, 6].map((id) => [id, time - (51 - id) * 3600]));
    const sweeps: string[] = [];
    let bumped = false;
    const connector = pagingConnector({
      fetch: async (input) => {
        const url = new URL(String(input));
        const query = url.searchParams;
        const page = Number(query.get('page'));
        if (url.pathname.endsWith('/questions')) {
          const ascending = query.get('order') === 'asc';
          const rows = [...active]
            .filter(([, at]) => at >= Number(query.get('min')))
            .sort(([a, x], [b, y]) => (ascending ? x - y || a - b : y - x || b - a));
          sweeps.push(`${query.get('sort')} ${query.get('order')} ${page}`);
          const listed = rows.slice((page - 1) * 2, page * 2);
          // After the first page, one question from each end gets an answer.
          if (!bumped) {
            bumped = true;
            active.set(1, time + 60);
            active.set(6, time + 70);
            active.set(3, time + 80);
          }
          return response(
            listed.map(([question_id, last_activity_date]) => ({
              question_id,
              creation_date: 2000,
              last_activity_date,
              owner,
            })),
            rows.length > page * 2,
          );
        }
        const posts = /\/posts\/([\d;]+)\/comments$/.exec(url.pathname)?.[1];
        if (posts && page === 1)
          return response(
            posts
              .split(';')
              .map(Number)
              .filter(() => time - 36000 >= Number(query.get('fromdate')))
              .map((post_id) => ({
                comment_id: post_id + 100,
                post_id,
                creation_date: time - 36000,
                owner,
              })),
          );
        return response([]);
      },
    });
    const ids = new Set<string>();
    // The sweep, then the poll that follows it.
    for (let cycle = 0; cycle < 2; cycle++) {
      let cursor: StackoverflowCursor | null = null;
      let pages = 0;
      do {
        const page = await connector.backfill(ctx, cursor);
        for (const row of page.activities) ids.add(row.externalId);
        ctx.pieceStore = page.pieceStore ?? {};
        cursor =
          page.nextCursor && StackoverflowCursor.parse(JSON.parse(JSON.stringify(page.nextCursor)));
        expect(++pages).toBeLessThan(60);
      } while (cursor);
      if (cycle === 0) expect(new Set(sweeps)).toEqual(new Set(['activity asc 1']));
    }
    expect([...ids].filter((id) => id.startsWith('comment:')).sort()).toEqual(
      [101, 102, 103, 104, 105, 106].map((id) => `comment:${id}`),
    );
    expect(ctx.pieceStore['stackoverflow:activity']).toMatchObject({
      commentsCoveredThrough: time,
      activityCatchupPending: false,
    });
  },
);

it('pages through questions last active in the same second, and stops at page 25 without a key', async () => {
  const ctx = context();
  ctx.config.fromdate = 1000;
  ctx.config.comments = true;
  const cursor = StackoverflowCursor.parse({
    scope: scope(ctx),
    cycleStartedAt: time,
    commentSweep: true,
    collectComments: false,
    activitySince: 4999,
    fromdate: 1000,
    stream: 'answers',
    questions: [{ id: 1, title: 'Q' }],
    moreQuestions: true,
    boundary: 5000,
    page: 3,
  });
  const connector = pagingConnector({ fetch: async () => response([]) });
  expect((await connector.backfill(ctx, cursor)).nextCursor).toMatchObject({
    page: 4,
    activitySince: 4999,
  });
  expect((await connector.backfill(ctx, { ...cursor, boundary: 6000 })).nextCursor).toMatchObject({
    page: 1,
    activitySince: 5999,
  });
  await expect(connector.backfill(ctx, { ...cursor, page: 25 })).rejects.toThrow(
    'set STACKEXCHANGE_KEY',
  );
  ctx.config.tags = ['typescript', 'second'];
  const nextTag = { ...cursor, scope: scope(ctx), moreQuestions: false, activitySince: 5999 };
  expect((await connector.backfill(ctx, nextTag)).nextCursor).toMatchObject({
    tag: 1,
    page: 1,
    activitySince: 1000,
  });
});
